import { randomInt, randomUUID } from "node:crypto";
import { expect, test as base, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { readLocalSettings } from "../../scripts/dev.mjs";
import { expectUsable } from "../smoke/usable";
import { lockedPdf, picturePdf, textPdf } from "./files";

const PASSWORD = "correct horse battery";
type Account = { email: string; workspaceId: string };

const test = base.extend<object, { compiled: void; db: pg.Pool; newOwner: () => Promise<Account> }>({
  // A visitor address per test, so the hourly guest limit does not add up across tests and runs.
  extraHTTPHeaders: async ({}, provide) => {
    await provide({ "x-forwarded-for": `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}` });
  },
  // The development server compiles a screen on its first visit, which can outlast an assertion.
  compiled: [
    async ({}, provide, worker) => {
      const paths = ["/", "/sign-in", "/overview", "/knowledge", "/api/documents", "/api/documents/none", "/api/documents/none/retry", "/api/session/guest"];
      for (const path of paths) await fetch(new URL(path, worker.project.use.baseURL));
      await provide();
    },
    { scope: "worker", auto: true, timeout: 120_000 },
  ],
  db: [
    async ({}, provide) => {
      const db = new pg.Pool({ connectionString: readLocalSettings()!.DATABASE_URL, max: 2 });
      await provide(db);
      await db.end();
    },
    { scope: "worker" },
  ],
  newOwner: [
    async ({ db }, provide) => {
      const settings = readLocalSettings()!;
      const { auth, storage } = createClient(settings.NEXT_PUBLIC_SUPABASE_URL!, settings.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
      const accounts: { id: string; workspaceId: string }[] = [];
      await provide(async () => {
        const email = `owner-${randomUUID()}@opspilot.test`;
        const { data, error } = await auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
        if (error) throw error;
        const { rows: [workspace] } = await db.query("select id from private.create_workspace($1, 'owner')", [data.user.id]);
        accounts.push({ id: data.user.id, workspaceId: workspace.id });
        return { email, workspaceId: workspace.id };
      });
      for (const { id, workspaceId } of accounts) {
        const { rows } = await db.query("select workspace_id || '/' || id as path from public.documents where workspace_id = $1", [workspaceId]);
        if (rows.length > 0) await storage.from("documents").remove(rows.map(({ path }) => path));
        await db.query("delete from public.workspaces where id = $1", [workspaceId]);
        await auth.admin.deleteUser(id);
      }
    },
    { scope: "worker" },
  ],
});
test.describe.configure({ mode: "default", timeout: 90_000 });

async function openKnowledge(page: Page, { email }: Account) {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("navigation").getByRole("link", { name: "Knowledge" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Knowledge" })).toBeVisible();
}

const own = (page: Page) => page.getByRole("region", { name: "Your documents" });
const item = (page: Page, name: string) => own(page).getByRole("listitem", { name, exact: true });
const news = (page: Page) => own(page).getByRole("status");
const file = (page: Page) => own(page).getByLabel("Markdown file or PDF with text");
const upload = async (page: Page, name: string, buffer: Buffer | string) => {
  await file(page).setInputFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(buffer as string) });
  await own(page).getByRole("button", { name: "Upload" }).click();
};
const shot = (page: Page, project: string, name: string) => page.screenshot({ path: `.tmp-worker/shots/${name}-${project}.png`, fullPage: true });

test("the owner adds a Markdown file and a PDF, and finds both", async ({ page, newOwner }, info) => {
  await openKnowledge(page, await newOwner());
  await expect(own(page)).toContainText("The text of the file is sent to Google");
  await expect(own(page)).toContainText("Google may use what it receives to improve its products, and people may read it.");
  await expect(own(page)).toContainText("You have not added a document yet.");
  await expectUsable(page);
  await shot(page, info.project.name, "1-empty");

  // Held for a moment, to see the document while it is processed.
  let hold = true;
  await page.route("**/api/documents", async (route) => {
    if (route.request().method() !== "GET" || !hold) return route.continue();
    const reply = await route.fetch();
    const { items } = await reply.json();
    const change = (one: { library: boolean }) => (one.library ? one : { ...one, status: "processing", title: "zebra" });
    return route.fulfill({ response: reply, json: { items: items.map(change) } });
  });
  await upload(page, "zebra.md", "# Zebra runbook\n\n## Restart the zebrafish\n\nRun `zebractl restart` <b>now</b>.");
  await expect(news(page)).toHaveText("zebra was uploaded and is being processed.");
  await expect(item(page, "zebra")).toContainText("Processing");
  await expect(file(page)).toHaveValue("");
  await expectUsable(page);
  await shot(page, info.project.name, "2-processing");
  hold = false;
  await expect(item(page, "Zebra runbook")).toContainText("Searchable");
  await expect(news(page)).toHaveText("Zebra runbook can be searched now.");

  await upload(page, "Giraffe guide.pdf", textPdf(["Feed the giraffe"], ["Measure the giraffeneck"]));
  await expect(item(page, "Giraffe guide")).toContainText("Searchable");
  await expectUsable(page);
  await shot(page, info.project.name, "3-ready");

  const results = page.getByRole("list", { name: "Matching passages" }).getByRole("listitem");
  const search = page.getByRole("searchbox", { name: "Search runbooks and past incidents" });
  await search.fill("zebractl");
  await search.press("Enter");
  await expect(results).toHaveCount(1);
  await expect(results).toContainText("Restart the zebrafish · Your document");
  // Shown as text, not as HTML.
  await expect(results).toContainText("Run `zebractl restart` <b>now</b>.");
  await search.fill("giraffeneck");
  await search.press("Enter");
  await expect(results).toContainText("Page 2 · Your document");
  await expectUsable(page);
});

test("a file that cannot be used says why, and can be deleted by keyboard", async ({ page, newOwner, db }, info) => {
  const me = await newOwner();
  await openKnowledge(page, me);
  const alert = own(page).getByRole("form", { name: "Add a document" }).getByRole("alert");
  await own(page).getByRole("button", { name: "Upload" }).click();
  await expect(alert).toHaveText("Choose a file first.");
  await upload(page, "large.md", Buffer.alloc(Math.ceil(4.1 * 1024 * 1024), "a"));
  await expect(alert).toHaveText("This file is larger than 4 MB.");
  await upload(page, "runbook.md", Buffer.from("MZ\x90\0\x03\0", "latin1"));
  await expect(alert).toHaveText("Only PDF files and Markdown files with UTF-8 text are supported.");
  await expect(own(page)).toContainText("You have not added a document yet.");

  await upload(page, "scan.pdf", picturePdf());
  await expect(item(page, "scan")).toContainText("A scanned PDF holds pictures of text");
  await upload(page, "locked.pdf", lockedPdf());
  await expect(item(page, "locked")).toContainText("protected with a password");
  // Trying again cannot help here.
  await expect(own(page).getByRole("button", { name: /^Try again/ })).toHaveCount(0);

  // An upload whose processing stopped.
  await upload(page, "stopped.md", "## Resume\n\npangolin");
  await expect(item(page, "stopped")).toContainText("Searchable");
  await db.query("delete from public.passages where workspace_id = $1", [me.workspaceId]);
  await db.query("update public.documents set status = 'processing', progress_at = now() - interval '11 minutes' where workspace_id = $1 and title = 'stopped'", [me.workspaceId]);
  await page.reload();
  await expect(item(page, "stopped")).toContainText("Processing stopped before it was finished.");
  await expectUsable(page);
  await shot(page, info.project.name, "4-failed");
  await own(page).getByRole("button", { name: "Try again: stopped" }).focus();
  await page.keyboard.press("Enter");
  await expect(own(page).getByRole("heading", { name: "Your documents" })).toBeFocused();
  await expect(item(page, "stopped")).toContainText("Searchable");
  await expect(news(page)).toHaveText("stopped can be searched now.");

  await item(page, "scan").locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(item(page, "scan")).toContainText("Evidence that an investigation has saved stays.");
  await expectUsable(page);
  await shot(page, info.project.name, "5-delete");
  await page.keyboard.press("Tab");
  await expect(item(page, "scan").getByRole("button", { name: "Delete document" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(item(page, "scan")).toHaveCount(0);
  await expect(news(page)).toHaveText("scan was deleted.");
  await expect(own(page).getByRole("heading", { name: "Your documents" })).toBeFocused();
});

test("a guest sees the library without anything to upload, and is refused by the API", async ({ page, baseURL }, info) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await page.getByRole("navigation").getByRole("link", { name: "Knowledge" }).click();
  await expect(page.getByRole("list", { name: "Library documents" }).getByRole("listitem").first()).toBeVisible();
  await expect(page.getByText("Your documents")).toHaveCount(0);
  await expect(page.locator("input[type=file]")).toHaveCount(0);
  await expectUsable(page);
  await shot(page, info.project.name, "6-guest");
  const reply = await page.request.post("/api/documents?name=a.md", { data: "# Hi", headers: { origin: baseURL! } });
  expect(reply.status()).toBe(403);
});
