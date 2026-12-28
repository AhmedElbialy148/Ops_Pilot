import { randomInt, randomUUID } from "node:crypto";
import { expect, test as base, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { createLogSender, sendChange } from "../../examples/send-logs/opspilot.mjs";
import { readLocalSettings } from "../../scripts/dev.mjs";
import { expectUsable } from "../smoke/usable";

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
      const paths = ["/", "/sign-in", "/overview", "/integrations", "/incidents", "/incidents/none", "/api/projects", "/api/session/guest"];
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
      const { auth } = createClient(settings.NEXT_PUBLIC_SUPABASE_URL!, settings.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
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
        await db.query("delete from public.workspaces where id = $1", [workspaceId]);
        await auth.admin.deleteUser(id);
      }
    },
    { scope: "worker" },
  ],
});

// Whole journeys, one after another, as in the other browser tests.
test.describe.configure({ mode: "default", timeout: 90_000 });

async function openIntegrations(page: Page, { email }: Account) {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("navigation").getByRole("link", { name: "Integrations" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Integrations" })).toBeVisible();
}

const main = (page: Page) => page.getByRole("main");
const card = (page: Page, name: string) => main(page).getByRole("region", { name, exact: true });
const incidents = (page: Page) => main(page).getByRole("list", { name: "Incidents", exact: true }).getByRole("listitem");
const connectForm = (page: Page) => main(page).getByRole("form", { name: "Connect an app" });

/** Fills in the form and returns the key that is shown. */
async function connect(page: Page, name: string, days = "14"): Promise<string> {
  await connectForm(page).getByLabel("Name of the app").fill(name);
  await connectForm(page).getByLabel("Days to keep its logs").fill(days);
  await connectForm(page).getByRole("button", { name: "Create project and key" }).click();
  await expect(main(page).getByRole("heading", { name: `Key for ${name}` })).toBeFocused();
  return shownKey(page);
}
async function shownKey(page: Page): Promise<string> {
  const text = await main(page).getByRole("region", { name: "Settings for your app" }).textContent();
  expect(text).toContain(`OPSPILOT_URL=${new URL(page.url()).origin}\n`);
  return /OPSPILOT_KEY=(op_live_[\w-]{43})$/.exec(text!)![1]!;
}
const shot = (page: Page, project: string, name: string) => page.screenshot({ path: `.tmp-worker/shots/${name}-${project}.png`, fullPage: true });

test("the owner connects an app, and its errors open one incident under its name", async ({ page, newOwner, baseURL }, info) => {
  const me = await newOwner();
  await openIntegrations(page, me);
  await expect(main(page)).toContainText("An app that sends nothing looks healthy.");
  await expect(main(page)).toContainText("Incidents show only here in OpsPilot.");
  await expect(main(page)).toContainText("Names, email addresses and other personal data are not");
  await expect(main(page)).toContainText("No app is connected yet.");
  await expectUsable(page);
  await shot(page, info.project.name, "1-empty");

  // Without a choice of days nothing is created.
  await connectForm(page).getByLabel("Name of the app").fill("My shop");
  await expect(connectForm(page).getByLabel("Days to keep its logs")).toHaveValue("");
  await connectForm(page).getByRole("button", { name: "Create project and key" }).click();
  await expect(connectForm(page).getByLabel("Days to keep its logs")).toBeFocused();
  // OpsPilot's own answer, with what was typed still there.
  await connectForm(page).getByLabel("Name of the app").fill("Demo shop");
  await connectForm(page).getByLabel("Days to keep its logs").fill("14");
  await connectForm(page).getByRole("button", { name: "Create project and key" }).click();
  await expect(connectForm(page).getByRole("alert")).toHaveText("Another project already has this name.");
  await expect(connectForm(page).getByLabel("Name of the app")).toHaveValue("Demo shop");

  const key = await connect(page, "My shop");
  await main(page).getByText("Send a first log").click();
  await expectUsable(page);
  await shot(page, info.project.name, "2-key");
  // The key survives the refresh that adds the card.
  await expect(card(page, "My shop")).toBeVisible();
  expect(await shownKey(page)).toBe(key);
  await main(page).getByRole("button", { name: "I have copied the key" }).click();
  await expect(card(page, "My shop").getByRole("heading", { name: "My shop" })).toBeFocused();
  expect(await page.content()).not.toContain(key);
  await expect(card(page, "My shop")).toContainText("Nothing received yet");
  await expect(card(page, "My shop")).toContainText(`${key.slice(0, 12)}…`);
  await expect(card(page, "My shop")).toContainText("AI investigations of connected apps are not available yet.");
  await expectUsable(page);
  await shot(page, info.project.name, "3-waiting");

  // The real client from examples/send-logs, against the running app.
  const problems: string[] = [];
  const settings = { url: baseURL!, key, onProblem: (problem: string) => problems.push(problem) };
  expect(await sendChange({ ...settings, service: "web", kind: "deploy", reference: "1.4.2", summary: "Lower the pool size" })).toBe(true);
  const logs = createLogSender({ service: "web", ...settings });
  for (let n = 1; n <= 10; n++) logs.error(`Payment ${n} failed`, { orderId: n });
  expect(await logs.close(10_000)).toBe(true);
  expect(problems).toEqual([]);

  await card(page, "My shop").getByRole("button", { name: "Check again" }).click();
  await expect(card(page, "My shop")).toContainText(/Last log received\s*\d+ \w{3} \d{4}, \d\d:\d\d UTC/);
  await expect(card(page, "My shop")).toContainText("10 logs, 10 errors, 1 change");
  await expect(card(page, "My shop")).toContainText("1 active");
  await expect(card(page, "My shop").getByText("Connected", { exact: true })).toBeVisible();
  await expectUsable(page);
  await shot(page, info.project.name, "4-receiving");

  await card(page, "My shop").getByRole("link", { name: "Show incidents of My shop" }).click();
  await expect(incidents(page)).toHaveCount(1);
  await expect(incidents(page)).toContainText(/Repeated errors in web.*#1 · My shop · web/s);
  await expect(page.getByLabel("App")).toHaveValue(/^[0-9a-f-]{36}$/);
  await expectUsable(page);
  await shot(page, info.project.name, "5-queue");
  await page.getByLabel("App").selectOption("Demo shop");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(main(page).getByRole("status")).toHaveText("No incidents match.");
  await page.getByRole("link", { name: "Reset filters" }).click();
  await incidents(page).getByRole("link").click();
  await expect(main(page).getByText("My shop · web")).toBeVisible();
  await expect(main(page).getByRole("region", { name: "Log lines" })).toContainText("Payment 10 failed");
  await expect(main(page).getByRole("region", { name: "Recent changes" })).toContainText("Lower the pool size");
  // Refused, with a reason that is true today and nothing to turn on.
  await expect(main(page).getByRole("region", { name: "Investigation" })).toContainText("AI investigations of connected apps are not available yet");
  await expect(main(page).getByRole("button", { name: "Start investigation" })).toHaveCount(0);
  await expectUsable(page);

  await page.goto("/overview");
  await expect(main(page).getByRole("list", { name: "Incidents needing attention" })).toContainText("My shop");
  await expect(main(page).getByRole("region", { name: "Recent activity" })).toContainText("My shop · web");
  await expectUsable(page);
});

test("by keyboard: settings, a new key, no key, and deletion", async ({ page, newOwner, baseURL }, info) => {
  await openIntegrations(page, await newOwner());
  const first = await connect(page, "My shop", "14");
  await page.keyboard.press("Tab");
  await main(page).getByRole("button", { name: "I have copied the key" }).press("Enter");
  const app = card(page, "My shop");
  const send = async (key: string) => (await fetch(`${baseURL}/api/ingest/v1/logs`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ batchId: randomUUID(), logs: [{ timestamp: new Date().toISOString(), level: "info", service: "web", message: "Hello" }] }),
  })).status;
  expect(await send(first)).toBe(202);

  await app.getByText("Change settings").focus();
  await page.keyboard.press("Enter");
  const settings = app.getByRole("form", { name: "Settings of My shop" });
  await settings.getByLabel("Days to keep its logs").fill("3");
  await expect(settings).toContainText("Logs and changes older than 3 days will be deleted within about an hour. This cannot be undone.");
  await settings.getByLabel("Errors of one service").fill("1");
  await expectUsable(page);
  await shot(page, info.project.name, "6-settings");
  await settings.getByRole("button", { name: "Save and delete older logs" }).focus();
  await page.keyboard.press("Enter");
  await expect(settings.getByText("Saved.")).toBeVisible();
  await expect(app).toContainText(/Opens an incident at\s*1 error in 5 minutes/);
  await expect(app).toContainText(/Logs are kept for\s*3 days/);

  await app.getByText("Replace or revoke the key").focus();
  await page.keyboard.press("Enter");
  await expect(app).toContainText("The current key stops working at once either way.");
  await app.getByRole("button", { name: "Replace the key" }).focus();
  await page.keyboard.press("Enter");
  await expect(app.getByRole("heading", { name: "Key for My shop" })).toBeFocused();
  const second = await shownKey(page);
  expect(second).not.toBe(first);
  expect([await send(first), await send(second)]).toEqual([401, 202]);
  await expectUsable(page);
  await shot(page, info.project.name, "7-replaced");
  await app.getByRole("button", { name: "I have copied the key" }).press("Enter");
  await app.getByRole("button", { name: "Revoke without a new one" }).press("Enter");
  await expect(app.getByText("The key was revoked. It no longer works.")).toBeVisible();
  await expect(app.getByText("No key", { exact: true })).toBeVisible();
  expect(await send(second)).toBe(401);

  await app.getByText("Delete", { exact: true }).focus();
  await page.keyboard.press("Enter");
  await app.getByLabel("Type My shop to confirm").fill("my shop");
  await app.getByRole("button", { name: "Delete project" }).press("Enter");
  await expect(app.getByRole("alert").filter({ hasText: "This is not the project's name." })).toBeVisible();
  await expectUsable(page);
  await shot(page, info.project.name, "8-delete");
  await app.getByLabel("Type My shop to confirm").fill("My shop");
  await page.keyboard.press("Enter");
  await expect(app).toHaveCount(0);
  await expect(main(page).getByRole("heading", { name: "Connected apps" })).toBeFocused();
  await expect(main(page)).toContainText("No app is connected yet.");
});

test("limits are visible, and a very long name fits", async ({ page, newOwner, db }, info) => {
  const me = await newOwner();
  const name = `${"W".repeat(60)} <b>&amp;</b> ${"\u6F22".repeat(20)}`;
  const { rows: [{ id }] } = await db.query(
    `insert into public.projects (workspace_id, name, kind, log_retention_days, last_log_at) values ($1, $2, 'real', 7, now()) returning id`, [me.workspaceId, name]);
  await db.query("insert into public.intake_days (workspace_id, project_id, day, logs, bytes) values ($1, $2, (now() at time zone 'utc')::date, 45000, 190000000)", [me.workspaceId, id]);
  await openIntegrations(page, me);
  await expect(card(page, name)).toContainText("45,000 of 50,000 logs received today.");
  await expect(card(page, name)).toContainText("use about 181 MB of 200 MB");
  await db.query("insert into public.intake_minutes (workspace_id, project_id, started_at, requests, refused_at, refusal) values ($1, $2, now(), 61, now(), 'minute')", [me.workspaceId, id]);
  await page.reload();
  await expect(card(page, name)).toContainText("more than 60 requests in a minute, and some were refused");
  await expectUsable(page);
  await shot(page, info.project.name, "9-limits");
});

test("a lost connection keeps what was typed", async ({ page, newOwner }) => {
  await openIntegrations(page, await newOwner());
  await page.route("**/api/projects", (route) => route.abort());
  await connectForm(page).getByLabel("Name of the app").fill("My shop");
  await connectForm(page).getByLabel("Days to keep its logs").fill("9");
  await connectForm(page).getByRole("button", { name: "Create project and key" }).click();
  await expect(connectForm(page).getByRole("alert")).toContainText("OpsPilot did not answer");
  await expect(connectForm(page).getByLabel("Days to keep its logs")).toHaveValue("9");
  await expectUsable(page);
});

test("a guest gets an explanation, and no filter with a single choice", async ({ page }, info) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
  await page.goto("/integrations");
  await expect(main(page)).toContainText("Only the owner can connect real apps");
  await expect(main(page).getByRole("form")).toHaveCount(0);
  await expectUsable(page);
  await shot(page, info.project.name, "10-guest");
  await page.goto("/incidents");
  await expect(incidents(page)).toContainText("Demo shop");
  await expect(page.getByLabel("App")).toHaveCount(0);
});

test("a visitor without a workspace is sent to the start", async ({ page }) => {
  await page.goto("/integrations");
  await expect(page).toHaveURL("/");
});
