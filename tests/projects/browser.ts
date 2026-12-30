import { randomInt, randomUUID } from "node:crypto";
import { expect, test as base, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { readLocalSettings } from "../../scripts/dev.mjs";

const PASSWORD = "correct horse battery";
type Account = { email: string; workspaceId: string };

export const test = base.extend<object, { compiled: void; db: pg.Pool; newOwner: () => Promise<Account> }>({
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

export async function openIntegrations(page: Page, { email }: Account) {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("navigation").getByRole("link", { name: "Integrations" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Integrations" })).toBeVisible();
}

export const main = (page: Page) => page.getByRole("main");
export const card = (page: Page, name: string) => main(page).getByRole("region", { name, exact: true });
export const incidents = (page: Page) => main(page).getByRole("list", { name: "Incidents", exact: true }).getByRole("listitem");
export const connectForm = (page: Page) => main(page).getByRole("form", { name: "Connect an app" });

/** Fills in the form and returns the key that is shown. */
export async function connect(page: Page, name: string, days = "14"): Promise<string> {
  await connectForm(page).getByLabel("Name of the app").fill(name);
  await connectForm(page).getByLabel("Days to keep its logs").fill(days);
  await connectForm(page).getByRole("button", { name: "Create project and key" }).click();
  await expect(main(page).getByRole("heading", { name: `Key for ${name}` })).toBeFocused();
  return shownKey(page);
}
export async function shownKey(page: Page): Promise<string> {
  const text = await main(page).getByRole("region", { name: "Settings for your app" }).textContent();
  expect(text).toContain(`OPSPILOT_URL=${new URL(page.url()).origin}\n`);
  return /OPSPILOT_KEY=(op_live_[\w-]{43})$/.exec(text!)![1]!;
}
export const shot = (page: Page, project: string, name: string) => page.screenshot({ path: `.tmp-worker/shots/${name}-${project}.png`, fullPage: true });
