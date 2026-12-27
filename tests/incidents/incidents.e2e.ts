import { randomInt, randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";
import pg from "pg";
import { readLocalSettings } from "../../scripts/dev.mjs";
import { seedIncidents } from "./seed";

const test = base.extend<object, { compiled: void; db: pg.Pool }>({
  // A visitor address per test, so the hourly guest limit does not add up across tests and runs.
  extraHTTPHeaders: async ({}, provide) => {
    await provide({ "x-forwarded-for": `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}` });
  },
  // The development server compiles a screen on its first visit, which can outlast an assertion.
  compiled: [
    async ({}, provide, worker) => {
      const { baseURL } = worker.project.use;
      const paths = ["/", "/overview", "/demo-shop", "/incidents", "/incidents/none", "/api/session/guest", "/api/incidents", "/api/incidents/none"];
      for (const path of paths) await fetch(new URL(path, baseURL));
      await fetch(new URL("/api/demo-shop/scenarios/none", baseURL), { method: "POST" });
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
});

// Whole journeys, one after another: started all at once they overload the development server that every test shares.
test.describe.configure({ mode: "default", timeout: 60_000 });

async function enterDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
}

const origin = (page: Page) => ({ origin: new URL(page.url()).origin });

/** Breaks a part of the shop without its screen and returns the incident's ID. */
async function breakPart(page: Page, key: string): Promise<string> {
  const reply = await page.request.post(`/api/demo-shop/scenarios/${key}`, { headers: origin(page) });
  expect(reply.status()).toBe(202);
  return (await reply.json()).incident.id;
}

/** What someone else in the same workspace would do. */
async function move(page: Page, id: string, expectedStatus: string, status: string) {
  const reply = await page.request.patch(`/api/incidents/${id}`, { headers: origin(page), data: { expectedStatus, status } });
  expect(reply.status()).toBe(200);
}

async function workspaceOf(page: Page, db: pg.Pool): Promise<string> {
  const cookies = (await page.context().cookies()).filter((cookie) => cookie.name.includes("auth-token"));
  const value = cookies.sort((a, b) => a.name.localeCompare(b.name)).map((cookie) => cookie.value).join("");
  const { user } = JSON.parse(Buffer.from(value.replace("base64-", ""), "base64url").toString());
  return (await db.query("select workspace_id from public.memberships where user_id = $1", [user.id])).rows[0].workspace_id;
}

async function expectUsable(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

const nav = (page: Page, name: string) => page.getByRole("navigation").getByRole("link", { name });
const rows = (page: Page) => page.getByRole("list", { name: "Incidents", exact: true }).getByRole("listitem");
// Not anywhere on the page: the development server has a status of its own.
const announced = (page: Page) => page.getByRole("main").getByRole("status");
const statusPanel = (page: Page) => page.getByRole("region", { name: /^Status/ });
const timeline = (page: Page) => page.getByRole("region", { name: "Timeline" }).getByRole("listitem");

test("an empty workspace explains what to do, on both screens", async ({ page, db }, info) => {
  await enterDemo(page);
  // A new demo starts with the recorded example. Without it, the workspace is as empty as a new owner's.
  await db.query("delete from public.incidents where workspace_id = $1", [await workspaceOf(page, db)]);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go to the demo shop" })).toBeVisible();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("overview-empty.png"), fullPage: true });

  await nav(page, "Incidents").click();
  await expect(page.getByRole("heading", { name: "No incidents yet" })).toBeVisible();
  await expect(nav(page, "Incidents")).toHaveAttribute("aria-current", "page");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("queue-empty.png"), fullPage: true });
  await page.getByRole("link", { name: "Go to the demo shop" }).click();
  await expect(page).toHaveURL("/demo-shop");
});

test("a new demo has the recorded example in the queue, and nothing that needs attention", async ({ page }) => {
  await enterDemo(page);
  await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go to the demo shop" })).toBeVisible();
  await expectUsable(page);
  await page.getByRole("link", { name: "see a finished investigation" }).click();
  await expect(page.getByRole("heading", { level: 1, name: /^Recorded example/ })).toBeVisible();
  // Its trace joins stored events and tool calls, so none may look unfinished.
  await page.getByRole("link", { name: "See how this investigation worked" }).click();
  await expect(page.getByRole("heading", { name: "How this investigation worked" })).toBeVisible();
  await expect(page.getByText(/^search_logs · attempt 1$/).first()).toBeVisible();
  await expect(page.getByText(/Did not finish/)).toHaveCount(0);

  await nav(page, "Incidents").click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(/Recorded example.*Closed/s);
  await expect(announced(page)).toHaveText("1 incident, newest first");
});

test("the command center shows real counts, urgent incidents and recent activity", async ({ page }, info) => {
  await enterDemo(page);
  const signIn = await breakPart(page, "sign-in");
  await breakPart(page, "payment-service");
  await move(page, signIn, "open", "investigating");
  await page.reload();

  const figure = (label: string) => page.locator("dl > div").filter({ has: page.getByText(label, { exact: true }) });
  await expect(figure("Active incidents")).toContainText(/2\s*1 critical/);
  await expect(figure("Open")).toContainText("1");
  await expect(figure("Investigating")).toContainText("1");
  const attention = page.getByRole("list", { name: "Incidents needing attention" }).getByRole("listitem");
  await expect(attention).toHaveCount(2);
  await expect(attention.first()).toContainText("payment-service");
  await expect(page.getByRole("region", { name: "Recent activity" }).getByRole("listitem").first())
    .toContainText("You changed the status from Open to Investigating");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("overview.png"), fullPage: true });

  await page.getByRole("link", { name: "Show investigating" }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByLabel("Status")).toHaveValue("investigating");
});

test("the queue is filtered by keyboard, and its address keeps the filter", async ({ page }, info) => {
  await enterDemo(page);
  for (const key of ["payment-service", "sign-in", "order-jobs"]) await breakPart(page, key);
  await nav(page, "Incidents").click();
  await expect(rows(page)).toHaveCount(4);
  await expect(announced(page)).toHaveText("4 incidents, newest first");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("queue.png"), fullPage: true });

  await page.getByLabel("Severity").focus();
  await page.keyboard.press("c");
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Status")).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/incidents?severity=critical");
  await expect(rows(page)).toHaveText([/payment-service/, /Recorded example/]);
  await expect(announced(page)).toHaveText("2 incidents, newest first");
  await expect(page.getByRole("button", { name: "Apply filters" })).toBeFocused();

  await page.reload();
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByLabel("Severity")).toHaveValue("critical");

  // Nothing matches: say so and offer the way back.
  await page.getByLabel("Status").selectOption("resolved");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(announced(page)).toHaveText("No incidents match.");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("queue-no-match.png"), fullPage: true });
  await page.getByRole("link", { name: "Reset filters" }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/incidents");
  await expect(rows(page)).toHaveCount(4);
  await expect(page.getByLabel("Severity")).toHaveValue("");
  await expect(page.getByRole("heading", { name: "Incident queue" })).toBeFocused();

  // On from the heading to the first incident, which opens with Enter.
  await page.keyboard.press("Tab");
  await expect(rows(page).first().getByRole("link")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Repeated errors in order-worker" })).toBeVisible();

  await page.goto("/incidents?severity=low&utm_source=mail");
  await expect(announced(page)).toHaveText("These filters are not valid.");
  await expectUsable(page);
  await page.getByRole("link", { name: "Reset filters" }).click();
  await expect(rows(page)).toHaveCount(4);
});

test("older incidents are on further pages", async ({ page, db }) => {
  await enterDemo(page);
  // With the recorded example, 61.
  await seedIncidents(db, await workspaceOf(page, db), 60);
  await nav(page, "Incidents").click();
  await expect(rows(page)).toHaveCount(50);
  await expectUsable(page);
  await page.getByRole("link", { name: "Older incidents" }).click();
  await expect(rows(page)).toHaveCount(11);
  await expect(announced(page)).toHaveText("11 incidents on this page, newest first");
  await expect(page.getByRole("link", { name: "Older incidents" })).toHaveCount(0);
  await page.getByRole("link", { name: "Back to the newest" }).click();
  await expect(rows(page)).toHaveCount(50);
});

test("an incident shows its timeline, logs and changes, and closing it is recorded", async ({ page, db }, info) => {
  await enterDemo(page);
  await breakPart(page, "sign-in");
  const id = await breakPart(page, "payment-service");
  // Text from a monitored app that tries to become part of the page.
  const hostile = `<img src=x onerror="document.title='owned'"> [click](javascript:alert(1)) ${"x".repeat(300)}`;
  await db.query(
    `insert into public.log_events (workspace_id, project_id, service, level, message, occurred_at, received_at)
     select workspace_id, project_id, service, 'warn', $2, opened_at, opened_at from public.incidents where id = $1`, [id, hostile]);
  await db.query(
    `insert into public.change_events (workspace_id, project_id, service, kind, reference, summary, url, occurred_at, received_at)
     select workspace_id, project_id, service, 'other', 'ref', $2, 'https://evil.example/x', opened_at, opened_at from public.incidents where id = $1`, [id, hostile]);

  await nav(page, "Incidents").click();
  await rows(page).filter({ hasText: "payment-service" }).getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1, name: "Repeated errors in payment-service" })).toBeVisible();
  await expect(statusPanel(page)).toContainText("10 or more errors in 5 minutes");
  await expect(timeline(page)).toHaveCount(1);
  await expect(timeline(page)).toContainText(/OpsPilot opened the incident after \d+ errors, 1 of them fatal/);
  await expect(timeline(page).locator("time")).toHaveText(/UTC$/);

  const logs = page.getByRole("region", { name: "Log lines" });
  await expect(logs).toContainText("db client stats: total=4 idle=0 waiting=37");
  await expect(logs).not.toContainText("auth-service");
  await expect(logs).toContainText(hostile);
  const changes = page.getByRole("region", { name: "Recent changes" });
  await expect(changes).toContainText("Set DB_POOL_MAX from 20 to 4");
  await expect(changes).toContainText("auth-service 2.8.1");
  await expect(changes).toContainText("https://evil.example/x");
  await expect(changes.getByRole("link")).toHaveCount(0);
  await expect(logs.getByRole("link")).toHaveCount(0);
  await expect(page.locator("main img")).toHaveCount(0);
  await expect(page).toHaveTitle("Incident · OpsPilot");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("incident.png"), fullPage: true });

  // By keyboard. The focus follows the status, because the button that was pressed is gone.
  const panel = statusPanel(page);
  await panel.getByRole("button", { name: "Mark as investigating" }).focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("status")).toHaveText("Status changed to Investigating.");
  await expect(panel.getByRole("heading", { name: "Status Investigating" })).toBeFocused();
  await expect(timeline(page).first()).toContainText("You changed the status from Open to Investigating");
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("button", { name: "Mark as resolved" })).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("A closed incident cannot be reopened.")).toBeVisible();
  await expectUsable(page);
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("button", { name: "Close incident" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("heading", { name: "Status Closed" })).toBeFocused();
  await expect(timeline(page)).toHaveCount(3);
  await expect(timeline(page).first()).toContainText("You changed the status from Investigating to Closed");
  await expect(timeline(page).first().locator("time")).toHaveText(/UTC$/);
  await expect(panel.getByRole("button")).toHaveCount(0);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("incident-closed.png"), fullPage: true });

  // The queue behind the Back button knows too, and so does a new visit.
  await page.goBack();
  await expect(rows(page).filter({ hasText: "payment-service" })).toContainText("Closed");
  await page.goForward();
  await expect(timeline(page)).toHaveCount(3);
  await page.reload();
  await expect(timeline(page).first()).toContainText("You changed the status from Investigating to Closed");
});

test("a change based on an old view is refused, and the person decides again", async ({ page }, info) => {
  await enterDemo(page);
  const id = await breakPart(page, "sign-in");
  await page.goto(`/incidents/${id}`);
  const panel = statusPanel(page);
  await expect(panel.getByRole("button", { name: "Mark as investigating" })).toBeVisible();
  await move(page, id, "open", "resolved");

  await panel.getByRole("button", { name: "Mark as investigating" }).click();
  await expect(panel.getByRole("alert")).toHaveText("The status has changed. This incident is now resolved.");
  await expect(panel.getByRole("heading", { name: "Status Resolved" })).toBeFocused();
  await expect(timeline(page)).toHaveCount(2);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("conflict.png"), fullPage: true });
  await panel.getByRole("button", { name: "Reopen" }).click();
  await expect(panel.getByRole("heading", { name: "Status Open" })).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveText("");

  // The same failure again after resolving: the old one cannot be reopened, and the new one links back.
  await panel.getByRole("button", { name: "Mark as resolved" }).click();
  await expect(panel.getByRole("button", { name: "Reopen" })).toBeVisible();
  await breakPart(page, "sign-in");
  await panel.getByRole("button", { name: "Reopen" }).click();
  await expect(panel.getByRole("alert")).toContainText("Incident #3 is already active for the same failure");
  await expect(panel.getByRole("heading", { name: "Status Resolved" })).toBeVisible();
  await panel.getByRole("link", { name: "Open incident #3" }).click();
  await expect(page.getByText("Incidents / #3")).toBeVisible();
  await expect(statusPanel(page).getByRole("heading", { name: "Status Open" })).toBeVisible();
  await expect(statusPanel(page).getByRole("alert")).toHaveText("");
  await statusPanel(page).getByRole("link", { name: "Incident #2" }).click();
  await expect(page.getByText("Incidents / #2")).toBeVisible();
});

test("a lost connection keeps the page and offers a retry", async ({ page }) => {
  await enterDemo(page);
  const id = await breakPart(page, "sign-in");
  await page.goto(`/incidents/${id}`);
  const panel = statusPanel(page);
  let requests = 0;
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route(`**/api/incidents/${id}`, async (route) => {
    requests++;
    await held;
    await route.abort();
  });
  await panel.getByRole("button", { name: "Mark as resolved" }).click();
  await expect(panel.getByRole("status")).toHaveText("Saving…");
  await page.keyboard.press("Enter"); // Ignored: one request is already on its way.
  release();
  await expect(panel.getByRole("alert")).toContainText("OpsPilot did not answer");
  await expect(panel.getByRole("heading", { name: "Status Open" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Mark as resolved" })).toBeFocused();
  expect(requests).toBe(1);
  await expect(timeline(page)).toHaveCount(1);
  await expectUsable(page);

  await page.unroute(`**/api/incidents/${id}`);
  await panel.getByRole("button", { name: "Try again" }).click();
  await expect(panel.getByRole("status")).toHaveText("Status changed to Resolved.");
  await expect(panel.getByRole("heading", { name: "Status Resolved" })).toBeFocused();
  await expect(panel.getByRole("button", { name: "Try again" })).toHaveCount(0);
});

test("a demo that ends while an incident is open leads back to the start", async ({ page, db }) => {
  await enterDemo(page);
  await page.goto(`/incidents/${await breakPart(page, "sign-in")}`);
  await db.query("update public.workspaces set expires_at = now() - interval '1 second' where id = $1", [await workspaceOf(page, db)]);
  await page.getByRole("button", { name: "Mark as resolved" }).click();
  await expect(statusPanel(page).getByRole("alert")).toContainText("This demo has ended");
  await statusPanel(page).getByRole("link", { name: "Go to the start page" }).click();
  await expect(page.getByRole("button", { name: "Try the demo" })).toBeVisible();
});

test("another workspace's incident looks the same as one that does not exist", async ({ page, browser }, info) => {
  const other = await (await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": `10.9.${randomInt(256)}.${randomInt(1, 255)}` } })).newPage();
  await other.goto(info.project.use.baseURL!);
  await enterDemo(other);
  const theirs = await breakPart(other, "sign-in");
  await other.context().close();

  await enterDemo(page);
  const seen: string[] = [];
  for (const id of [theirs, randomUUID(), "not-an-id"]) {
    const reply = await page.goto(`/incidents/${id}`);
    expect(reply!.status(), id).toBe(404);
    await expect(page.getByRole("heading", { level: 1, name: "Incident not found" })).toBeVisible();
    seen.push(await page.getByRole("main").innerText());
  }
  expect(new Set(seen).size).toBe(1);
  await expectUsable(page);
  await page.getByRole("link", { name: "Show all incidents" }).click();
  await expect(page).toHaveURL("/incidents");
});

test("screens show that they are loading, and a failure that can be retried", async ({ page, db }) => {
  await enterDemo(page);
  const id = await breakPart(page, "sign-in");
  // Makes the database wait before it answers. That holds up every other test too, so keep `work` short.
  async function whileSlow(table: string, work: () => Promise<void>) {
    const client = await db.connect();
    try {
      await client.query("begin");
      await client.query(`lock table public.${table} in access exclusive mode`);
      await work();
    } finally {
      await client.query("rollback");
      client.release();
    }
  }
  await whileSlow("incidents", async () => {
    await page.goto("/incidents", { waitUntil: "commit" });
    await expect(announced(page)).toHaveText("Loading incidents…");
    await expect(page.getByRole("heading", { level: 1, name: "Incidents" })).toBeVisible();
  });
  await expect(rows(page)).toHaveCount(2);
  await whileSlow("log_events", async () => {
    await page.goto(`/incidents/${id}`, { waitUntil: "commit" });
    await expect(page.getByText("Loading logs…")).toBeVisible();
    await expect(timeline(page)).toHaveCount(1);
  });
  await expect(page.getByRole("region", { name: "Log lines" })).toBeVisible();

  // This character cannot be sent in a header, so the session check fails the way a lost connection does.
  const cookies = await page.context().cookies();
  const session = cookies.filter((cookie) => cookie.name.includes("auth-token")).sort((a, b) => a.name.localeCompare(b.name));
  const tokens = JSON.parse(Buffer.from(session.map((c) => c.value).join("").replace("base64-", ""), "base64url").toString());
  const broken = "base64-" + Buffer.from(JSON.stringify({ ...tokens, access_token: "✓" })).toString("base64url");
  await page.context().clearCookies({ name: /auth-token/ });
  await page.context().addCookies([{ ...session[0]!, value: broken }]);
  for (const path of ["/incidents", `/incidents/${id}`]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "This screen could not load" })).toBeVisible();
    await expectUsable(page);
  }
  await page.context().clearCookies({ name: /auth-token/ });
  await page.context().addCookies(session);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(timeline(page)).toHaveCount(1);
});

test("a visitor without a workspace is sent to the start", async ({ page }) => {
  for (const path of ["/incidents", `/incidents/${randomUUID()}`]) {
    await page.goto(path);
    await expect(page).toHaveURL("/");
  }
});
