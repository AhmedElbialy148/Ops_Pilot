import { randomInt, randomUUID } from "node:crypto";
import { expect, test as base, type Page } from "@playwright/test";
import pg from "pg";
import { readLocalSettings } from "../../scripts/dev.mjs";
import { expectUsable } from "../smoke/usable";

const newAddress = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

const test = base.extend<object, { compiled: void; db: pg.Pool }>({
  // A visitor address per test, so the hourly guest limit does not add up across tests and runs.
  extraHTTPHeaders: async ({}, provide) => {
    await provide({ "x-forwarded-for": newAddress() });
  },
  // The development server compiles a screen on its first visit, which can outlast an assertion.
  compiled: [
    async ({}, provide, worker) => {
      const { baseURL } = worker.project.use;
      const paths = ["/", "/overview", "/incidents/none", "/approvals", "/api/session/guest", "/api/runs/none", "/api/runs/none/events"];
      for (const path of paths) await fetch(new URL(path, baseURL));
      for (const path of ["/api/demo-shop/scenarios/none", "/api/incidents/none/runs", "/api/approvals/none/decision"]) {
        await fetch(new URL(path, baseURL), { method: "POST" });
      }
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

// Whole journeys, one after another, as in the other browser tests.
test.describe.configure({ mode: "default", timeout: 90_000 });

const main = (page: Page) => page.getByRole("main");
const panel = (page: Page) => page.getByRole("region", { name: /^Investigation/ });
const heading = (page: Page) => panel(page).getByRole("heading", { level: 2 });
const card = (page: Page) => main(page).getByRole("region", { name: /^Proposed ticket/ });
const state = (page: Page) => card(page).getByRole("status");
const reason = (page: Page) => card(page).getByRole("textbox", { name: "Reason" });
const button = (page: Page, name: "Approve" | "Deny") => card(page).getByRole("button", { name });
const stages = (page: Page) => panel(page).getByRole("list", { name: "Stages" }).getByRole("listitem");

async function enterDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
}

/** An investigation by the recorded model that waits for a decision. The page is not on it yet. */
async function propose(page: Page, key = "payment-service") {
  const headers = { origin: new URL(page.url()).origin };
  const { incident } = await (await page.request.post(`/api/demo-shop/scenarios/${key}`, { headers })).json();
  const run = await (await page.request.post(`/api/incidents/${incident.id}/runs`, { headers })).json();
  const read = async () => (await page.request.get(`/api/runs/${run.id}`)).json();
  await expect.poll(async () => (await read()).status, { timeout: 60_000 }).toBe("waiting_approval");
  return { runId: run.id as string, incidentId: incident.id as string, proposal: (await read()).proposal };
}
const decideElsewhere = (page: Page, { id, payloadHash }: { id: string; payloadHash: string }, decision: "approve" | "deny") =>
  page.request.post(`/api/approvals/${id}/decision`, {
    headers: { origin: new URL(page.url()).origin }, data: { decision, payloadHash, ...(decision === "deny" && { reason: "Not now." }) },
  });
const ticketsOf = async (db: pg.Pool, incidentId: string) =>
  (await db.query("select number, title, body from public.tickets where incident_id = $1", [incidentId])).rows;

test("a guest approves the exact text by keyboard, and one ticket is created without a reload", async ({ page, db }, info) => {
  await enterDemo(page);
  const { incident } = await (await page.request.post("/api/demo-shop/scenarios/payment-service", { headers: { origin: new URL(page.url()).origin } })).json();
  await page.goto(`/incidents/${incident.id}`);
  await panel(page).getByRole("button", { name: "Start investigation" }).click();
  await expect(heading(page)).toHaveText(/Waiting for approval/, { timeout: 30_000 });
  await expect(stages(page)).toHaveText([/Done/, /Done/, /Done/, /Approval\s*Needs a decision/, /Finish\s*Waiting/]);
  await expect(card(page)).toContainText("This will create a ticket in OpsPilot. Nothing is changed in the app.");
  await expect(card(page).getByRole("heading", { level: 3 })).toHaveText(/Proposed ticket\s*Needs your decision/);
  const { rows: [stored] } = await db.query("select a.title, a.body from public.approvals a join public.investigations v on v.id = a.investigation_id where v.incident_id = $1", [incident.id]);
  await expect(card(page).getByRole("heading", { level: 4 })).toHaveText(stored.title);
  expect(await card(page).locator("h4 + p").textContent()).toBe(stored.body);
  expect(await ticketsOf(db, incident.id)).toEqual([]);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("proposal.png"), fullPage: true });

  // What a screen reader hears, and every state of the run that the page shows.
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { seen });
    const read = () => [document.querySelector("#investigation")?.textContent, document.querySelector('section[aria-labelledby^="proposal-"] [role="status"]')?.textContent]
      .forEach((text) => text && !seen.includes(text) && seen.push(text));
    new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await button(page, "Approve").focus();
  await page.keyboard.press("Enter");
  await expect(state(page)).toHaveText("Ticket #1 was created.", { timeout: 30_000 });
  await expect(card(page).getByRole("heading", { level: 3 })).toBeFocused();
  await expect(heading(page)).toHaveText(/Finished/);
  const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
  const order = ["Saving your decision…", "Investigation Running", "Creating the ticket…", "Ticket #1 was created.", "Investigation Finished"].map((text) => seen.indexOf(text));
  expect(order, JSON.stringify(seen)).not.toContain(-1);
  // The pause is not shown again once the run went on.
  expect(seen.lastIndexOf("Investigation Waiting for approval")).toBeLessThan(seen.indexOf("Investigation Running"));

  await expect(stages(page)).toHaveText([/Done/, /Done/, /Done/, /Approval\s*Done/, /Finish\s*Done/]);
  await expect(card(page)).toContainText(/You approved this on \d+ \w+ \d{4}, \d\d:\d\d UTC\./);
  await expect(button(page, "Approve")).toHaveCount(0);
  await expect(panel(page).getByRole("article")).toHaveCount(1);
  expect(await ticketsOf(db, incident.id)).toEqual([{ number: 1, ...stored }]);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("created.png"), fullPage: true });
  await page.reload();
  await expect(state(page)).toHaveText("Ticket #1 was created.");

  // Person and time are in the history.
  await page.getByRole("navigation").getByRole("link", { name: "Approvals", exact: true }).click();
  await expect(page).toHaveURL("/approvals");
  const history = main(page).getByRole("list", { name: "History" }).getByRole("listitem");
  await expect(history).toHaveCount(1);
  await expect(history).toContainText(/You approved this on \d+ \w+ \d{4}/);
  await expect(history).toContainText("Ticket #1 was created.");
  await history.getByText("Show the full text").click();
  await expect(history.locator("details p")).toHaveText(stored.body);
  await expectUsable(page);
  await history.getByRole("link", { name: /^Incident #/ }).click();
  await expect(page).toHaveURL(`/incidents/${incident.id}`);
});

test("denying needs a reason, keeps what was typed, and creates no ticket", async ({ page, db }, info) => {
  await enterDemo(page);
  const { incidentId } = await propose(page);
  await page.goto(`/incidents/${incidentId}`);
  await button(page, "Deny").click();
  await expect(card(page).getByRole("alert")).toHaveText("Give a reason for denying.");
  await expect(reason(page)).toBeFocused();
  await expect(reason(page)).toHaveAttribute("aria-invalid", "true");
  await reason(page).fill("no");
  await button(page, "Deny").click();
  await expect(card(page).getByRole("alert")).toHaveText("Use at least 3 characters.");
  await expect(reason(page)).toHaveValue("no");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("reason.png"), fullPage: true });

  // Nobody answers. The text stays, and trying again is safe.
  await reason(page).fill("The release fixes it.");
  await page.route("**/api/approvals/*/decision", (route) => route.abort());
  await button(page, "Deny").click();
  await expect(card(page).getByRole("alert")).toContainText("OpsPilot did not answer, so the decision may not be saved.");
  await expect(reason(page)).toHaveValue("The release fixes it.");
  await page.unroute("**/api/approvals/*/decision");
  await button(page, "Deny").click();
  await expect(state(page)).toHaveText("No ticket was created.");
  await expect(card(page)).toContainText("Reason: The release fixes it.");
  await expect(card(page).getByRole("heading", { level: 3 })).toHaveText(/Denied/);
  await expect(heading(page)).toHaveText(/Finished/, { timeout: 30_000 });
  expect(await ticketsOf(db, incidentId)).toEqual([]);
  await expectUsable(page);
});

test("a decision that was made elsewhere stands, and this page says so", async ({ page, db }) => {
  await enterDemo(page);
  const { incidentId, proposal } = await propose(page);
  await page.goto(`/incidents/${incidentId}`);
  await expect(button(page, "Deny")).toBeVisible();
  expect((await decideElsewhere(page, proposal, "approve")).status()).toBe(200);
  await reason(page).fill("Too late.");
  await button(page, "Deny").click();
  await expect(card(page).getByRole("alert")).toHaveText("Already approved.");
  await expect(state(page)).toHaveText("Ticket #1 was created.", { timeout: 30_000 });
  await expect(heading(page)).toHaveText(/Finished/);
  expect(await ticketsOf(db, incidentId)).toHaveLength(1);
});

test("a proposal that expired or was cancelled cannot be approved any more", async ({ page, db }) => {
  await enterDemo(page);
  const first = await propose(page);
  await page.goto(`/incidents/${first.incidentId}`);
  await expect(button(page, "Approve")).toBeVisible();
  await db.query("update public.approvals set expires_at = now() where id = $1", [first.proposal.id]);
  await button(page, "Approve").click();
  await expect(card(page).getByRole("alert")).toHaveText("This request has expired.");
  await expect(state(page)).toHaveText("Nobody decided within 24 hours, so no ticket was created.");
  await expect(heading(page)).toHaveText(/Finished/);
  await expect(stages(page).nth(3)).toHaveText(/Approval\s*Stopped/);
  // It does not stand in the way of another try.
  await panel(page).getByRole("button", { name: "Investigate again" }).click();
  await expect(heading(page)).toHaveText(/Waiting for approval/, { timeout: 30_000 });
  await expect(button(page, "Approve")).toBeVisible();

  const { rows: [{ id: runId }] } = await db.query(
    "select r.id from public.runs r join public.investigations v on v.id = r.investigation_id where v.incident_id = $1 and r.status = 'waiting_approval'", [first.incidentId]);
  expect((await page.request.post(`/api/runs/${runId}/cancel`, { headers: { origin: new URL(page.url()).origin } })).status()).toBe(200);
  await button(page, "Approve").click();
  await expect(card(page).getByRole("alert")).toHaveText("This investigation was cancelled.");
  await expect(heading(page)).toHaveText(/Cancelled/);
  await expect(card(page).getByRole("heading", { level: 3 })).toHaveText(/Cancelled/);
  await expectUsable(page);
  expect(await ticketsOf(db, first.incidentId)).toEqual([]);
});

test("a lost connection after the approval is shown, and the ticket arrives by itself", async ({ page, db }) => {
  await enterDemo(page);
  const { incidentId, runId } = await propose(page);
  // A server that took the run over and stopped, so that nothing happens until its lease ends.
  await page.goto(`/incidents/${incidentId}`);
  await page.route("**/api/runs/*/events", (route) => route.abort());
  await page.route("**/api/approvals/*/decision", async (route) => {
    const reply = await route.fetch();
    await db.query("update public.runs set status = 'running', finished_at = null, lease_until = now() + interval '6 seconds' where id = $1 and status = 'running'", [runId]);
    await route.fulfill({ response: reply });
  });
  await button(page, "Approve").click();
  await expect(state(page)).toContainText(/Creating the ticket…|Ticket #1 was created\./);
  await page.unroute("**/api/runs/*/events");
  await expect(state(page)).toHaveText("Ticket #1 was created.", { timeout: 40_000 });
  expect(await ticketsOf(db, incidentId)).toHaveLength(1);
});

test("a page that is opened while the ticket is being created shows the proposal, and creates it", async ({ page, db }) => {
  await enterDemo(page);
  const { incidentId, proposal, runId } = await propose(page);
  // As if the server had stopped right after the decision. Another one seems to hold the run for a while.
  await db.query(
    `with decided as (update public.approvals set status = 'approved', decided_at = now(),
         decided_by = (select user_id from public.memberships m where m.workspace_id = approvals.workspace_id) where id = $1)
     update public.runs set status = 'running', lease_until = now() + interval '8 seconds' where id = $2`, [proposal.id, runId]);
  await db.query("select private.add_run_event($1, 'run_status:running:decided', 'run_status', '{\"status\":\"running\"}')", [runId]);
  await page.goto(`/incidents/${incidentId}`);
  await expect(state(page)).toHaveText("Creating the ticket…");
  await expect(panel(page).getByRole("article")).toHaveCount(1);
  await expect(stages(page).nth(3)).toHaveText(/Approval\s*Running/);
  await expect(panel(page).getByRole("button", { name: /^Cancel/ })).toHaveCount(0);
  await expectUsable(page);
  await expect(state(page)).toHaveText("Ticket #1 was created.", { timeout: 40_000 });
});

test("the Approvals screen lists what waits first, and can decide", async ({ page, db }, info) => {
  await enterDemo(page);
  await page.goto("/approvals");
  await expect(page.getByRole("heading", { name: "Nothing to approve yet" })).toBeVisible();
  await expectUsable(page);
  const denied = await propose(page, "sign-in");
  expect((await decideElsewhere(page, denied.proposal, "deny")).status()).toBe(200);
  const open = await propose(page);
  await page.goto("/approvals");
  await expect(page).toHaveTitle("Approvals · OpsPilot");
  await expect(main(page).getByRole("heading", { level: 2 })).toHaveText(["Waiting for a decision", "History"]);
  const waiting = main(page).getByRole("list", { name: "Waiting for a decision" });
  await expect(waiting.getByRole("listitem")).toHaveCount(1);
  await expect(waiting.getByRole("link", { name: /^Incident #/ })).toHaveAttribute("href", `/incidents/${open.incidentId}`);
  const history = main(page).getByRole("list", { name: "History" }).getByRole("listitem");
  await expect(history).toContainText([/Denied[^]*You denied this on[^]*Reason: Not now\.[^]*No ticket was created\./]);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("approvals.png"), fullPage: true });

  await button(page, "Approve").click();
  await expect(state(page)).toHaveText("Ticket #1 was created.", { timeout: 30_000 });
  await expect(card(page).getByRole("heading", { level: 3 })).toBeFocused();
  expect(await ticketsOf(db, open.incidentId)).toHaveLength(1);
  await page.reload();
  await expect(main(page)).toContainText("Nothing waits for your decision.");
  await expect(history).toHaveCount(2);

  await page.goto("/approvals?cursor=x");
  await expect(main(page)).toContainText("The address contains a position that OpsPilot does not know.");
  await page.getByRole("link", { name: "Back to the newest" }).click();
  await expect(history).toHaveCount(2);
});

test("the Approvals screen continues a run whose server stopped just before the pause", async ({ page, db }) => {
  await enterDemo(page);
  const { incidentId, runId } = await propose(page);
  // As it was right after the proposal was saved. For a few more seconds, its server seems to be at work.
  await db.query("delete from public.run_events where run_id = $1 and data = '{\"status\":\"waiting_approval\"}'", [runId]);
  await db.query("update public.runs set status = 'running', lease_until = now() + interval '6 seconds' where id = $1", [runId]);
  await page.goto("/approvals");
  await expect(state(page)).toHaveText("Getting ready for your decision…");
  await button(page, "Approve").click();
  await expect(card(page).getByRole("alert")).toHaveText("The investigation is not ready for a decision yet. Try again in a moment.");
  await expect(state(page)).toHaveText("", { timeout: 30_000 });
  expect((await db.query("select status from public.runs where id = $1", [runId])).rows[0].status).toBe("waiting_approval");
  await expectUsable(page);
  await button(page, "Approve").click();
  await expect(state(page)).toHaveText("Ticket #1 was created.", { timeout: 30_000 });
  expect(await ticketsOf(db, incidentId)).toHaveLength(1);
});

test("the history has pages", async ({ page, db }) => {
  await enterDemo(page);
  const { proposal } = await propose(page);
  await decideElsewhere(page, proposal, "deny");
  await db.query(
    `with run as (
       insert into public.runs (workspace_id, investigation_id, kind, status, finished_at)
       select a.workspace_id, a.investigation_id, 'initial', 'completed', now() from public.approvals a, generate_series(1, 22) where a.id = $1
       returning id, workspace_id, investigation_id)
     insert into public.approvals (workspace_id, investigation_id, run_id, status, title, body, payload_hash)
     select workspace_id, investigation_id, id, 'expired', 'Old one', 'x', 'sha256:' || repeat('0', 64) from run`, [proposal.id]);
  await page.goto("/approvals");
  const history = main(page).getByRole("list", { name: "History" }).getByRole("listitem");
  await expect(history).toHaveCount(20);
  await page.getByRole("link", { name: "Older proposals" }).click();
  await expect(history).toHaveCount(3);
  await expect(main(page).getByRole("heading", { name: "History" })).toBeFocused();
});

test("text that an AI wrote stays text", async ({ page, db }) => {
  await enterDemo(page);
  const { incidentId, proposal, runId } = await propose(page);
  const hostile = (name: string) => `<img src=x onerror="document.title='${name}'"><script>document.title='${name}'</script> **bold** [click](javascript:alert(1)) ${"x".repeat(60)}`;
  await db.query("update public.approvals set title = $2, body = $3 where id = $1", [proposal.id, hostile("title"), `${hostile("body")}\n\n${"y".repeat(400)}`]);
  for (const path of [`/incidents/${incidentId}`, "/approvals", `/investigations/${runId}`]) {
    await page.goto(path);
    for (const name of ["title", "body"]) await expect(main(page)).toContainText(hostile(name));
    await expect(page.locator("main img, main strong:text-is('bold'), main a[href^='javascript']")).toHaveCount(0);
    await expect(page).toHaveTitle(/ · OpsPilot$/);
    await expectUsable(page);
  }
});

test("a demo that ends leads back to the start, and strangers get nothing", async ({ page, db }) => {
  await enterDemo(page);
  const { incidentId, proposal } = await propose(page);
  await page.goto(`/incidents/${incidentId}`);
  await expect(button(page, "Approve")).toBeVisible();
  await db.query("update public.workspaces set expires_at = now() - interval '1 second' where id = (select workspace_id from public.approvals where id = $1)", [proposal.id]);
  await button(page, "Approve").click();
  await expect(card(page).getByRole("alert")).toContainText("This demo has ended");
  await expect(card(page).getByRole("link", { name: "Go to the start page" })).toBeVisible();
  await expect(button(page, "Approve")).toHaveCount(0);
  expect((await db.query("select status from public.approvals where id = $1", [proposal.id])).rows[0].status).toBe("pending");
  await page.context().clearCookies();
  await page.goto("/approvals");
  await expect(page).toHaveURL("/");
  expect((await decideElsewhere(page, { id: randomUUID(), payloadHash: "x" }, "approve")).status()).toBe(401);
});
