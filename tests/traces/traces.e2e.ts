import { randomInt, randomUUID } from "node:crypto";
import { expect, test as base, type Page } from "@playwright/test";
import pg from "pg";
import { readLocalSettings } from "../../scripts/dev.mjs";
import { expectUsable } from "../smoke/usable";

const test = base.extend<object, { compiled: void; db: pg.Pool }>({
  // A visitor address per test, so the hourly guest limit does not add up across tests and runs.
  extraHTTPHeaders: async ({}, provide) => {
    await provide({ "x-forwarded-for": `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}` });
  },
  // The development server compiles a screen on its first visit, which can outlast an assertion.
  compiled: [
    async ({}, provide, worker) => {
      const { baseURL } = worker.project.use;
      const paths = ["/", "/overview", "/incidents", "/incidents/none", "/investigations", "/investigations/none", "/api/session/guest", "/api/runs", "/api/runs/none"];
      for (const path of paths) await fetch(new URL(path, baseURL));
      for (const path of ["/api/demo-shop/scenarios/none", "/api/incidents/none/runs"]) await fetch(new URL(path, baseURL), { method: "POST" });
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

// Whole journeys, one after another, as in the incident tests.
test.describe.configure({ mode: "default", timeout: 90_000 });

async function enterDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
}

async function workspaceOf(page: Page, db: pg.Pool): Promise<string> {
  const cookies = (await page.context().cookies()).filter((cookie) => cookie.name.includes("auth-token"));
  const value = cookies.sort((a, b) => a.name.localeCompare(b.name)).map((cookie) => cookie.value).join("");
  const { user } = JSON.parse(Buffer.from(value.replace("base64-", ""), "base64url").toString());
  return (await db.query("select workspace_id from public.memberships where user_id = $1", [user.id])).rows[0].workspace_id;
}

/** Breaks a part of the shop and investigates it to the end, with recorded AI replies. The ticket is approved. */
async function investigate(page: Page, key: string, data?: object): Promise<{ id: string; incidentId: string }> {
  const headers = { origin: new URL(page.url()).origin };
  const { incident } = await (await page.request.post(`/api/demo-shop/scenarios/${key}`, { headers })).json();
  const reply = await page.request.post(`/api/incidents/${incident.id}/runs`, { headers, data });
  expect(reply.status()).toBe(202);
  const run = await reply.json();
  const read = async () => (await page.request.get(`/api/runs/${run.id}`)).json();
  await expect.poll(async () => (await read()).status, { timeout: 60_000 }).toBe("waiting_approval");
  const { proposal } = await read();
  const decision = await page.request.post(`/api/approvals/${proposal.id}/decision`, { headers, data: { decision: "approve", payloadHash: proposal.payloadHash } });
  expect(decision.status()).toBe(200);
  await expect.poll(async () => (await read()).status, { timeout: 60_000 }).toBe("completed");
  return run;
}

/** Adds a run that nobody works on. */
async function addRun(db: pg.Pool, workspaceId: string, incidentId: string, status: string): Promise<string> {
  const { rows } = await db.query(
    `insert into public.runs (workspace_id, investigation_id, kind, status, started_at, finished_at, lease_until)
     select workspace_id, id, 'initial', $3, now(), case when $3 = 'cancelled' then now() end, now() + interval '1 hour'
     from public.investigations where workspace_id = $1 and incident_id = $2 returning id`, [workspaceId, incidentId, status]);
  return rows[0].id;
}
const addEvent = (db: pg.Pool, runId: string, key: string, type: string, data: object) =>
  db.query("select private.add_run_event($1, $2, $3, $4)", [runId, key, type, JSON.stringify(data)]);

const nav = (page: Page, name: string) => page.getByRole("navigation").getByRole("link", { name });
const rows = (page: Page) => page.getByRole("list", { name: "Investigations", exact: true }).getByRole("listitem");
const lines = (page: Page) => page.getByRole("list", { name: "Trace", exact: true }).getByRole("listitem");
const announced = (page: Page) => page.getByRole("main").getByRole("status");
const fact = (page: Page, name: string) => page.locator("dl > div").filter({ has: page.getByText(name, { exact: true }) }).locator("dd");

test("a run whose log search failed once shows both attempts in order, and missing token counts", async ({ page }, info) => {
  await enterDemo(page);
  const run = await investigate(page, "payment-service", { simulateFailure: "search_logs" });
  // By keyboard, from the navigation to the trace.
  await nav(page, "Investigations").focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/investigations");
  await expect(nav(page, "Investigations")).toHaveAttribute("aria-current", "page");
  await expect(rows(page).first()).toContainText("Completed");
  await expect(rows(page).first()).toContainText(/\d+ model callsTokens not reported/);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("list.png"), fullPage: true });
  await rows(page).first().getByRole("link").focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/investigations/${run.id}`);
  await expect(page).toHaveTitle("Investigation · OpsPilot");

  const searches = lines(page).filter({ hasText: "search_logs" });
  await expect(searches).toHaveCount(2);
  await expect(searches.nth(0)).toContainText(/attempt 1.*Input: \{\}.*Failed \(\d+ ms\)/);
  await expect(searches.nth(1)).toContainText(/attempt 2.*Input: \{\}.*Succeeded \(\d+ ms\): \d+ logs/);
  const texts = await lines(page).allInnerTexts();
  const place = (text: RegExp) => texts.findIndex((line) => text.test(line));
  const order = [/Started/, /Choose what to search/, /attempt 1[^]*Failed/, /attempt 2/, /list_changes/, /search_runbooks/, /Analyse/, /FINDING/, /PROPOSAL/, /DECISION[^]*Approved by a guest/, /Continued/, /TICKET[^]*Ticket #1 was created/, /Completed/].map(place);
  expect(order).toEqual(order.toSorted((a, b) => a - b));
  expect(order[0]).toBe(0);
  expect(order.at(-1)).toBe(texts.length - 1);
  const times = await lines(page).locator("time").evaluateAll((all) => all.map((one) => one.getAttribute("datetime")!));
  expect(times).toEqual(times.toSorted());

  for (const name of ["Input tokens", "Output tokens", "Total tokens (incomplete)"]) await expect(fact(page, name)).toHaveText("not reported");
  await expect(fact(page, "Model calls without a token count")).toHaveText(/^(\d+) of \1: not reported$/);
  await expect(page.getByRole("link", { name: "Refresh" })).toHaveCount(0);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("trace.png"), fullPage: true });

  await page.getByRole("main").getByRole("link", { name: /^Incident #/ }).click();
  await expect(page).toHaveURL(`/incidents/${run.incidentId}`);
});

test("a total that some replies are missing from is labelled incomplete", async ({ page, db }) => {
  await enterDemo(page);
  const { id } = await investigate(page, "sign-in");
  await db.query("update public.runs set input_tokens = 1200, output_tokens = 34, calls_without_usage = 1 where id = $1", [id]);
  await page.goto(`/investigations/${id}`);
  await expect(fact(page, "Total tokens (incomplete)")).toHaveText("1,234");
  await expect(fact(page, "Model calls without a token count")).toHaveText(/^1 of \d+: not reported$/);
  await page.goto("/investigations");
  await expect(rows(page).first()).toContainText("1,234 tokens, incomplete");
  await db.query("update public.runs set calls_without_usage = 0 where id = $1", [id]);
  await page.goto(`/investigations/${id}`);
  await expect(fact(page, "Total tokens")).toHaveText("1,234");
  await expect(page.getByText(/not reported|incomplete/)).toHaveCount(0);
});

test("an unfinished run shows what exists, and Refresh shows more", async ({ page, db }, info) => {
  await enterDemo(page);
  const { incidentId } = await investigate(page, "sign-in");
  const id = await addRun(db, await workspaceOf(page, db), incidentId, "running");
  await page.goto(`/investigations/${id}`);
  await expect(page.getByText("This run is not finished. Nothing has happened yet.")).toBeVisible();
  await expect(fact(page, "Duration")).toHaveText("Not finished");

  // Text that tries to become part of the page, and is too wide for it.
  const hostile = `<img src=x onerror="document.title='owned'"> [click](javascript:alert(1)) ${"x".repeat(400)}`;
  await addEvent(db, id, "step:1:started", "step_started", { step: "collect" });
  await addEvent(db, id, "notice:1", "warning", { code: "tool_failed", message: hostile });
  await addEvent(db, id, "tool:1.1:1:started", "tool_started", { tool: "search_logs", attempt: 1 });
  await page.getByRole("link", { name: "Refresh" }).focus();
  await page.keyboard.press("Enter");
  await expect(lines(page)).toHaveCount(3);
  await expect(lines(page).first()).toContainText("Not finished yet");
  await expect(lines(page).nth(1)).toContainText(hostile);
  await expect(page.locator("main img")).toHaveCount(0);
  await expect(page).toHaveTitle("Investigation · OpsPilot");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("unfinished.png"), fullPage: true });
});

test("the list is filtered by its address, has pages, and explains when it is empty", async ({ page, db }, info) => {
  await enterDemo(page);
  const { incidentId } = await investigate(page, "sign-in");
  const workspaceId = await workspaceOf(page, db);
  for (let n = 0; n < 51; n++) await addRun(db, workspaceId, incidentId, "cancelled");
  await page.goto("/investigations");
  await expect(rows(page)).toHaveCount(50);
  await page.getByLabel("Status").selectOption("cancelled");
  await page.getByRole("button", { name: "Apply filter" }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/investigations?status=cancelled");
  await page.getByRole("link", { name: "Older investigations" }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(announced(page)).toHaveText("1 investigation on this page, newest first");
  await expect(page.getByLabel("Status")).toHaveValue("cancelled");
  await page.getByRole("link", { name: "Back to the newest" }).click();
  await expect(rows(page)).toHaveCount(50);

  await page.goto("/investigations?status=waiting_approval");
  await expect(announced(page)).toHaveText("No investigations match.");
  await expectUsable(page);
  await page.goto("/investigations?status=done&utm_source=mail");
  await expect(announced(page)).toHaveText("This filter is not valid.");
  await page.getByRole("link", { name: "Reset filter" }).click();
  await expect(page).toHaveURL("/investigations");
  await expect(rows(page)).toHaveCount(50);

  await db.query("delete from public.investigations where workspace_id = $1", [workspaceId]);
  await page.reload();
  await expect(page.getByRole("heading", { name: "No investigations yet" })).toBeVisible();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("empty.png"), fullPage: true });
  await page.getByRole("link", { name: "Go to the incidents" }).click();
  await expect(page).toHaveURL("/incidents");
});

test("another workspace's run looks the same as one that does not exist", async ({ page, browser }, info) => {
  const other = await (await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": `10.9.${randomInt(256)}.${randomInt(1, 255)}` } })).newPage();
  await other.goto(info.project.use.baseURL!);
  await enterDemo(other);
  const theirs = await investigate(other, "sign-in");
  await other.context().close();

  await enterDemo(page);
  const seen: string[] = [];
  for (const id of [theirs.id, randomUUID(), "not-an-id"]) {
    const reply = await page.goto(`/investigations/${id}`);
    expect(reply!.status(), id).toBe(404);
    await expect(page.getByRole("heading", { level: 1, name: "Investigation not found" })).toBeVisible();
    seen.push(await page.getByRole("main").innerText());
  }
  expect(new Set(seen).size).toBe(1);
  await expectUsable(page);
  await page.getByRole("link", { name: "Show all investigations" }).click();
  await expect(page).toHaveURL("/investigations");
});

test("the list shows that it is loading, and a failure that can be retried", async ({ page }) => {
  await enterDemo(page);
  const { id } = await investigate(page, "sign-in");
  // This character cannot be sent in a header, so the session check fails the way a lost connection does.
  const session = (await page.context().cookies()).filter((cookie) => cookie.name.includes("auth-token")).sort((a, b) => a.name.localeCompare(b.name));
  const tokens = JSON.parse(Buffer.from(session.map((c) => c.value).join("").replace("base64-", ""), "base64url").toString());
  const broken = "base64-" + Buffer.from(JSON.stringify({ ...tokens, access_token: "✓" })).toString("base64url");
  await page.context().clearCookies({ name: /auth-token/ });
  await page.context().addCookies([{ ...session[0]!, value: broken }]);
  for (const path of ["/investigations", `/investigations/${id}`]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "This screen could not load" })).toBeVisible();
  }
  await page.context().clearCookies({ name: /auth-token/ });
  await page.context().addCookies(session);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(lines(page).last()).toContainText("Completed");
  // The first part of the reply, before the list itself.
  const html = await (await page.request.get("/investigations")).text();
  expect(html).toMatch(/Loading (?:<!-- -->)?investigations[^]*aria-label="Investigations"/);
});

test("a visitor without a workspace is sent to the start", async ({ page }) => {
  for (const path of ["/investigations", `/investigations/${randomUUID()}`]) {
    await page.goto(path);
    await expect(page).toHaveURL("/");
  }
});
