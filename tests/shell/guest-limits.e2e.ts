import { randomInt } from "node:crypto";
import { expect, test as base, type Page } from "@playwright/test";
import pg from "pg";
import { readLocalSettings } from "../../scripts/dev.mjs";
import { expectUsable } from "../smoke/usable";

const test = base.extend<object, { db: pg.Pool }>({
  // A visitor address per test, so that the hourly guest limit does not add up.
  extraHTTPHeaders: async ({}, provide) => {
    await provide({ "x-forwarded-for": `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}` });
  },
  db: [
    async ({}, provide) => {
      const db = new pg.Pool({ connectionString: readLocalSettings()!.DATABASE_URL, max: 2 });
      await provide(db);
      await db.end();
    },
    { scope: "worker" },
  ],
});
test.describe.configure({ timeout: 60_000 });

/** The part of the header with the limits. */
const header = (page: Page) => page.locator("div", { has: page.getByRole("button", { name: "Leave demo" }) }).last();
const timeLeft = (page: Page) => header(page).locator("time");

/** Enters the demo and opens the page of a new incident. */
async function openIncident(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
  const reply = await page.request.post("/api/demo-shop/scenarios/payment-service", { headers: { origin: new URL(page.url()).origin } });
  const { id } = (await reply.json()).incident;
  await page.goto(`/incidents/${id}`);
  return id;
}
const endsIn = (db: pg.Pool, incidentId: string, time: string) =>
  db.query("update public.workspaces set expires_at = clock_timestamp() + $2::interval where id = (select workspace_id from public.incidents where id = $1)", [incidentId, time]);

test("the header shows the runs and the time left, and a new run counts at once", async ({ page }, { project }) => {
  await openIncident(page);
  await expect(header(page)).toContainText("3 runs left");
  await expect(timeLeft(page)).toHaveText(/^23 h 5\d min$/);
  await expectUsable(page);
  await page.screenshot({ path: `.tmp-worker/shots/header-${project.name}.png` });

  // Lost if the page were loaded again.
  await page.evaluate(() => Object.assign(window, { stayed: true }));
  await page.getByRole("button", { name: "Start investigation" }).click();
  await expect(header(page)).toContainText("2 runs left");
  // A question uses a run as well.
  await page.getByLabel("Your question").fill("When did the errors start?", { timeout: 30_000 });
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(header(page)).toContainText(/\b1 run left/);
  expect(await page.evaluate(() => "stayed" in window)).toBe(true);
  // The same on another screen.
  await page.getByRole("navigation").getByRole("link", { name: "Tickets" }).click();
  await expect(page).toHaveURL("/tickets");
  await expect(header(page)).toContainText(/\b1 run left/);
});

test("the time counts down whatever the visitor's clock says, and its end is announced once", async ({ page, db }, { project }) => {
  await page.clock.install({ time: new Date("2001-01-01T00:00:00Z") });
  const id = await openIncident(page);
  await endsIn(db, id, "1 hour 1 minute 30 seconds");
  await page.reload();
  const live = header(page).locator("[aria-live]");
  await expect(timeLeft(page)).toHaveText("1 h 1 min");
  await page.clock.runFor(60_000);
  await expect(timeLeft(page)).toHaveText("1 h 0 min");
  await page.clock.runFor(60_000);
  await expect(timeLeft(page)).toHaveText("59 min");
  // Nothing was announced, and the time itself is in no part that is.
  await expect(live).toHaveText("");
  await expect(page.locator("[aria-live] time, [role=status] time")).toHaveCount(0);

  await endsIn(db, id, "2 seconds");
  await page.reload();
  await expect(timeLeft(page)).toHaveText("less than a minute");
  await page.clock.runFor(10_000);
  const over = page.getByText("Your demo has ended.");
  await expect(over).toHaveAttribute("aria-live", "polite");
  await expect(page.getByText(/^Demo ends in/)).toHaveCount(0);
  await expectUsable(page);
  await page.screenshot({ path: `.tmp-worker/shots/ended-${project.name}.png` });
  // The page's clock was moved, the server's was not.
  await expect.poll(async () =>
    (await db.query("select 1 from public.workspaces w join public.incidents i on i.workspace_id = w.id where i.id = $1 and w.expires_at <= now()", [id])).rowCount).toBe(1);
  await page.getByRole("link", { name: "Start a new one" }).click();
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("status")).toHaveText("Your demo has ended. You can start a new one.");
});

test("the owner has no limits, so none are shown", async ({ page, db }) => {
  const id = await openIncident(page);
  await db.query("update public.workspaces set kind = 'owner', expires_at = null where id = (select workspace_id from public.incidents where id = $1)", [id]);
  await db.query("update public.memberships set role = 'owner' where workspace_id = (select workspace_id from public.incidents where id = $1)", [id]);
  await page.reload();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(page.getByText(/runs? left/)).toHaveCount(0);
  await expect(page.getByText(/^Demo ends/)).toHaveCount(0);
  // No job deletes the workspace of an owner.
  await db.query("delete from public.workspaces where id = (select workspace_id from public.incidents where id = $1)", [id]);
});
