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
      const paths = ["/", "/overview", "/incidents/none", "/api/session/guest", "/api/runs/none", "/api/runs/none/events", "/api/evidence/none"];
      for (const path of paths) await fetch(new URL(path, baseURL));
      for (const path of ["/api/demo-shop/scenarios/none", "/api/incidents/none/runs", "/api/runs/none/cancel"]) {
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

// Whole journeys, one after another: started all at once they overload the development server that every test shares.
test.describe.configure({ mode: "default", timeout: 60_000 });

async function enterDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
}

async function breakPart(page: Page, key = "payment-service"): Promise<string> {
  const reply = await page.request.post(`/api/demo-shop/scenarios/${key}`, { headers: { origin: new URL(page.url()).origin } });
  expect(reply.status()).toBe(202);
  return (await reply.json()).incident.id;
}

/** Enters the demo and opens the page of a new incident. */
async function openIncident(page: Page): Promise<string> {
  await enterDemo(page);
  const id = await breakPart(page);
  await page.goto(`/incidents/${id}`);
  await expect(panel(page).getByRole("button", { name: "Start investigation" })).toBeVisible();
  return id;
}

/**
 * An active run that a server seems to hold, so that no other server takes it over. The test then plays that server, and
 * decides when something happens.
 */
async function heldRun(db: pg.Pool, incidentId: string) {
  const { rows: [run] } = await db.query(
    `with investigation as (
       insert into public.investigations (workspace_id, incident_id) select workspace_id, id from public.incidents where id = $1
       on conflict (workspace_id, incident_id) do update set workspace_id = excluded.workspace_id returning id, workspace_id)
     insert into public.runs (workspace_id, investigation_id, kind, status, segment, started_at, lease_until)
     select workspace_id, id, 'initial', 'running', 1, now(), now() + interval '1 hour' from investigation
     returning id, workspace_id, investigation_id`, [incidentId]);
  const say = (type: string, data: object) =>
    db.query("select private.add_run_event($1, $2, $3, $4)", [run.id, randomUUID(), type, JSON.stringify(data)]);
  await say("run_status", { status: "running" });
  return {
    id: run.id as string, workspaceId: run.workspace_id as string, say,
    step: (step: string) => say("step_started", { step }),
    async tool(tool: string, attempt = 1, summary?: string) {
      await say("tool_started", { tool, attempt });
      if (summary) await say("tool_finished", { tool, attempt, status: "ok", durationMs: 12, summary, evidenceIds: [] });
    },
    /** A finding with one piece of evidence on each side. */
    async find(text: { title: string; explanation: string; supporting: string; contradicting: string }) {
      await db.query(
        `with item as (
           insert into public.evidence (workspace_id, investigation_id, run_id, label, kind, source, locator, snapshot, occurred_at)
           select $1::uuid, $2::uuid, $3::uuid, label, kind, label, locator, snapshot, at from (values
             ('L1', 'log', 'payment-service / error', $4, now()), ('R1', 'passage', 'A runbook / First steps', $5, null)
           ) as x (label, kind, locator, snapshot, at) returning id, label
         ), finding as (
           insert into public.findings (workspace_id, investigation_id, run_id, position, title, component, cause_category,
             qualifier, explanation, next_check)
           values ($1, $2, $3, 1, $6, 'payment-service', 'slow_dependency', 'weak', $7, 'Look again.') returning id
         )
         insert into public.finding_evidence (workspace_id, investigation_id, finding_id, evidence_id, relation)
         select $1, $2, finding.id, item.id, case label when 'L1' then 'supports' else 'contradicts' end from finding, item`,
        [run.workspace_id, run.investigation_id, run.id, text.supporting, text.contradicting, text.title, text.explanation]);
    },
    async end(status: string, { failure = null as null | { code: string; message: string }, notices = [] as object[], partial = false } = {}) {
      await db.query(
        `update public.runs set status = $2, failure = $3, notices = $4, partial = $5, lease_until = null, finished_at = now() where id = $1`,
        [run.id, status, failure?.code, JSON.stringify(notices), partial]);
      await say("run_status", { status, ...(failure && { failure }) });
    },
  };
}

const panel = (page: Page) => page.getByRole("region", { name: /^Investigation/ });
const heading = (page: Page) => panel(page).getByRole("heading", { level: 2 });
/** The first one is about the run. A proposal has one of its own. */
const news = (page: Page) => panel(page).getByRole("status").first();
const stages = (page: Page) => panel(page).getByRole("list", { name: "Stages" }).getByRole("listitem");
const activity = (page: Page) => panel(page).getByRole("list", { name: "Activity" }).getByRole("listitem");

/** Waits for the proposal of an investigation, and approves it. */
async function approve(page: Page) {
  await expect(heading(page)).toHaveText(/Waiting for approval/, { timeout: 30_000 });
  await panel(page).getByRole("button", { name: "Approve" }).click();
  await expect(heading(page)).toHaveText(/Finished/, { timeout: 30_000 });
}

/** Keeps every text that a screen reader would announce from the panel, from now on. */
const listen = (page: Page) => page.evaluate(() => {
  const heard: string[] = [];
  Object.assign(window, { heard });
  const read = () => document.querySelector('section[aria-labelledby="investigation"] [role="status"]')?.textContent ?? "";
  let last = read();
  new MutationObserver(() => {
    if (read() !== last) heard.push((last = read()));
  }).observe(document.body, { subtree: true, childList: true, characterData: true });
});
const heard = (page: Page) => page.evaluate(() => (window as unknown as { heard: string[] }).heard);

test("a guest starts an investigation and reads its findings without reloading", async ({ page }, info) => {
  await openIncident(page);
  await expect(panel(page).getByText("3 runs left in this demo")).toBeVisible();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("ready.png"), fullPage: true });

  await panel(page).getByRole("button", { name: "Start investigation" }).focus();
  await page.keyboard.press("Enter");
  // The button is gone. The focus is on what it started, and not taken away by the new status of the incident.
  await expect(heading(page)).toBeFocused();
  await expect(page.getByRole("heading", { name: "Status Investigating" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Timeline" }).getByRole("listitem").first())
    .toContainText("You changed the status from Open to Investigating");
  await expect(heading(page)).toHaveText(/Waiting for approval/, { timeout: 30_000 });
  await expect(heading(page)).toBeFocused();
  await expect(news(page)).toHaveText("1 likely cause found. A proposed ticket needs your decision.");
  await approve(page);

  await expect(news(page)).toHaveText("1 likely cause found.");
  await expect(stages(page)).toHaveText([/Collect evidence\s*Done/, /Analyse\s*Done/, /Check citations\s*Done/, /Approval\s*Done/, /Finish\s*Done/]);
  await expect(activity(page).first()).toContainText(/Searched the logs: \d+ logs/);
  await expect(panel(page).getByRole("article")).toContainText("A settings change made the connection pool too small");
  const steps = await activity(page).allInnerTexts();
  await page.reload();
  await expect(panel(page).getByRole("article")).toHaveCount(1);
  expect(await activity(page).allInnerTexts()).toEqual(steps);
});

test("steps appear in order, and a reload in the middle shows the same steps and continues", async ({ page, db }, info) => {
  const incidentId = await openIncident(page);
  const run = await heldRun(db, incidentId);
  await page.reload();
  await expect(news(page)).toHaveText("Starting…");
  await listen(page);
  await run.step("collect");
  await expect(news(page)).toHaveText("Step 1 of 5: Collect evidence");
  await run.step("use_tools");
  await run.tool("search_logs", 1, "42 logs, and there are more. Search again with a service.");
  await run.tool("list_changes");
  await expect(activity(page)).toHaveText([/Done\s*Searched the logs: 42 logs, and there are more\s*12 ms/, /Running\s*Checking recent changes/]);
  await expect(stages(page)).toHaveText([/Running/, /Waiting/, /Waiting/, /Waiting/, /Waiting/]);
  await expect(stages(page).first()).toHaveAttribute("aria-current", "step");
  expect(await heard(page)).toEqual(["Step 1 of 5: Collect evidence"]);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("running.png"), fullPage: true });

  // What the server had stored is in the page before any script runs.
  const html = await (await page.request.get(`/incidents/${incidentId}`)).text();
  expect(html).toContain("Checking recent changes");
  await page.reload();
  await expect(activity(page)).toHaveText([/Searched the logs: 42 logs/, /Running\s*Checking recent changes/]);
  await listen(page);
  await run.say("tool_finished", { tool: "list_changes", attempt: 1, status: "ok", durationMs: 5, summary: "3 changes.", evidenceIds: [] });
  await expect(activity(page)).toHaveText([/Searched the logs/, /Done\s*Checked recent changes: 3 changes/]);
  await run.step("analyse");
  await expect(news(page)).toHaveText("Step 2 of 5: Analyse");
  await run.step("validate_citations");
  await expect(news(page)).toHaveText("Step 3 of 5: Check citations");
  await run.find({ title: "The provider is slow", explanation: "It answers late.", supporting: "slow", contradicting: "fast" });
  await run.step("finish");
  await run.end("completed");
  await expect(panel(page).getByRole("article")).toContainText("The provider is slow");
  await expect(activity(page)).toHaveCount(2);
  const all = await heard(page);
  expect(all.slice(0, 2)).toEqual(["Step 2 of 5: Analyse", "Step 3 of 5: Check citations"]);
  expect(all.at(-1)).toBe("The cause is not known. 1 possible cause to check.");
  expect(all.length).toBeLessThanOrEqual(5);
});

test("every citation opens its exact stored text, by keyboard, and the focus comes back", async ({ page, db }, info) => {
  await enterDemo(page);
  const { rows: [example] } = await db.query(
    `select i.id from public.incidents i join public.workspaces w on w.id = i.workspace_id
     join public.memberships m on m.workspace_id = w.id where m.user_id = $1`, [await userOf(page)]);
  await page.goto(`/incidents/${example.id}`);
  await expect(heading(page)).toHaveText(/Finished\s*Recorded example/);
  await expect(panel(page).getByText(/A real AI investigation of a made-up failure, saved on/)).toBeVisible();
  await expect(panel(page).getByRole("button", { name: /start|again/i })).toHaveCount(0);
  await expect(panel(page).getByText("Well supported")).toBeVisible();
  await expect(panel(page).getByText("Fault in the code")).toBeVisible();
  await expect(panel(page).getByRole("heading", { name: "Contradicting evidence" })).toBeVisible();
  // Raw logs may hold percentages. The findings must not.
  await expect(panel(page)).not.toContainText(/%|percent/i);
  await expectUsable(page);

  const { rows: cited } = await db.query(
    `select e.label, e.locator, e.snapshot from public.finding_evidence l join public.evidence e on e.id = l.evidence_id
     join public.runs r on r.id = e.run_id join public.investigations v on v.id = r.investigation_id where v.incident_id = $1`, [example.id]);
  const citations = panel(page).getByRole("list", { name: "Supporting evidence" }).getByRole("button");
  await expect(citations).toHaveCount(cited.length);
  const dialog = page.getByRole("dialog");
  for (const [index, name] of (await citations.allInnerTexts()).entries()) {
    const stored = cited.find(({ label }) => label === name.split(" ")[0]);
    await citations.nth(index).focus();
    await page.keyboard.press("Enter");
    // The development server can be slow to answer while other tests run.
    await expect(dialog.getByRole("heading", { name: `Evidence ${stored.label}` })).toBeVisible({ timeout: 15_000 });
    expect(await dialog.getByRole("region", { name: "Saved text" }).textContent()).toBe(stored.snapshot);
    for (const part of stored.locator.split(" / ")) await expect(dialog).toContainText(part);
    await expect(dialog.locator("time")).toHaveText(/UTC$/);
    if (index === 0) {
      await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
      const box = (await dialog.boundingBox())!;
      const { width, height } = page.viewportSize()!;
      expect(box).toMatchObject(width < 760 ? { x: 0, width, height } : { x: width - 600, width: 600, height });
      await expectUsable(page);
      await page.screenshot({ path: info.outputPath("evidence.png") });
      await dialog.getByRole("button", { name: "Close" }).click();
    } else {
      await page.keyboard.press("Escape");
    }
    await expect(dialog).toHaveCount(0);
    await expect(citations.nth(index)).toBeFocused();
  }
});

async function userOf(page: Page): Promise<string> {
  const cookies = (await page.context().cookies()).filter((cookie) => cookie.name.includes("auth-token"));
  const value = cookies.sort((a, b) => a.name.localeCompare(b.name)).map((cookie) => cookie.value).join("");
  return JSON.parse(Buffer.from(value.replace("base64-", ""), "base64url").toString()).user.id;
}

test("evidence that cannot load says so and can be tried again", async ({ page, db }) => {
  const incidentId = await openIncident(page);
  const run = await heldRun(db, incidentId);
  await run.find({ title: "A cause", explanation: "So it is.", supporting: "the exact text", contradicting: "other text" });
  await run.end("completed");
  await page.reload();
  await page.route("**/api/evidence/*", (route) => route.abort());
  await panel(page).getByRole("list", { name: "Contradicting evidence" }).getByRole("button", { name: /R1 Document: A runbook/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toHaveText("The evidence could not load. Check your connection.");
  await page.unroute("**/api/evidence/*");
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("region", { name: "Saved text" })).toHaveText("other text");
  await expect(dialog).toContainText("Not dated");
});

test("each reason why no investigation can start has its own message and next step", async ({ page, db }) => {
  const incidentId = await openIncident(page);
  const start = panel(page).getByRole("button", { name: "Start investigation" });
  const example = panel(page).getByRole("link", { name: "Open the recorded example" });

  // Refused after the page was loaded. tests/workbench/workbench.db.test.ts covers a page that already knows.
  const refusals = [
    [403, "guest_runs_disabled", "Live investigations are off for guests right now."],
    [429, "daily_limit_reached", "Today's demo investigations are used up. Try again after midnight UTC."],
  ] as const;
  for (const [status, code, message] of refusals) {
    await page.route("**/api/incidents/*/runs", (route) =>
      route.fulfill({ status, contentType: "application/problem+json", body: JSON.stringify({ code, detail: "From the server." }) }));
    await start.click();
    await expect(panel(page)).toContainText(message);
    await expect(start).toHaveCount(0);
    await expect(heading(page)).toBeFocused();
    await expect(example).toBeVisible();
    await page.unroute("**/api/incidents/*/runs");
    await page.reload();
  }

  await page.route("**/api/incidents/*/runs", (route) => route.abort());
  await start.click();
  await expect(panel(page).getByRole("alert")).toHaveText("OpsPilot did not answer. Check your connection and try again.");
  await expect(start).toBeVisible();
  await page.unroute("**/api/incidents/*/runs");

  await db.query("update public.workspaces set runs_used = 3 where id = (select workspace_id from public.incidents where id = $1)", [incidentId]);
  await start.click();
  await expect(panel(page)).toContainText("You have used all investigations of this demo.");
  await page.reload();
  await expect(panel(page)).toContainText("You have used all investigations of this demo.");
  await expectUsable(page);
  await example.click();
  await expect(heading(page)).toHaveText(/Recorded example/);

  await db.query("update public.incidents set status = 'closed', closed_at = now() where id = $1", [incidentId]);
  await page.goto(`/incidents/${incidentId}`);
  await expect(panel(page)).toContainText("This incident is closed, so it cannot be investigated any more.");
  await expect(panel(page).getByRole("link", { name: "Show all incidents" })).toBeVisible();
});

test("a failed run says why and can be tried again", async ({ page, db }, info) => {
  const incidentId = await openIncident(page);
  const run = await heldRun(db, incidentId);
  await page.reload();
  await run.step("collect");
  await run.tool("search_logs");
  await expect(activity(page)).toHaveText(/Running/);
  // The end also brings the incident up to date. A status that someone else changed must not take the focus.
  await db.query("update public.incidents set status = 'investigating' where id = $1", [incidentId]);
  const link = page.getByRole("main").getByRole("link", { name: "Incidents" });
  await link.focus();
  const message = "The AI provider is overloaded. Try again in a few minutes.";
  await run.end("failed", { failure: { code: "provider_overloaded", message } });
  await expect(heading(page)).toHaveText(/Failed/);
  await expect(page.getByRole("heading", { name: "Status Investigating" })).toBeVisible();
  await expect(link).toBeFocused();
  await expect(panel(page)).toContainText(message);
  await expect(stages(page).first()).toContainText("Stopped");
  await expect(activity(page)).toHaveText(/Stopped/);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("failed.png"), fullPage: true });

  await panel(page).getByRole("button", { name: "Try again" }).click();
  await approve(page);
  await expect(panel(page)).not.toContainText(message);
  await expect(panel(page).getByRole("article")).toHaveCount(1);
});

test("partial evidence and missing runbooks are named, and another try is offered", async ({ page, db }, info) => {
  const incidentId = await openIncident(page);
  const run = await heldRun(db, incidentId);
  await page.reload();
  const partial = { code: "tool_failed", message: "Partial evidence: search_logs failed twice, so its results are missing." };
  await run.say("warning", partial);
  await expect(panel(page).getByRole("list", { name: "Notices" })).toHaveText("Partial evidence: the log search failed twice, so its results are missing.");
  await run.find({ title: "A cause", explanation: "So it is.", supporting: "a", contradicting: "b" });
  await run.end("completed", { partial: true, notices: [partial, { code: "no_runbook", message: "No runbook evidence found" }] });
  await expect(panel(page).getByRole("heading", { name: "Some evidence is missing" })).toBeVisible();
  await expect(panel(page).getByRole("list", { name: "Notices" }).getByRole("listitem")).toHaveText([/^Partial evidence/, "No runbook evidence found"]);
  await expect(panel(page).getByText("Weak")).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Investigate again" })).toBeVisible();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("partial.png"), fullPage: true });
});

test("an investigation in which no search worked does not claim that it found no cause", async ({ page, db }) => {
  const incidentId = await openIncident(page);
  const run = await heldRun(db, incidentId);
  await run.end("completed", { partial: true, notices: [{ code: "nothing_searched", message: "No search worked, so nothing is known about the cause." }] });
  await page.reload();
  await expect(news(page)).toHaveText("Nothing could be searched.");
  await expect(panel(page)).toContainText("No search worked, so nothing is known about the cause.");
  await expect(panel(page)).not.toContainText("No cause was found");
  await expect(panel(page).getByRole("button", { name: "Investigate again" })).toBeVisible();
});

test("findings stay on the page while a new investigation runs, and after it failed", async ({ page, db }, info) => {
  const incidentId = await openIncident(page);
  const first = await heldRun(db, incidentId);
  await first.find({ title: "The first cause", explanation: "So it is.", supporting: "the exact text", contradicting: "other text" });
  const missing = { code: "tool_failed", message: "Partial evidence: list_changes failed twice, so its results are missing." };
  await first.end("completed", { partial: true, notices: [missing] });
  await page.reload();
  const earlier = page.getByRole("region", { name: "Findings of an earlier investigation" });
  await expect(panel(page).getByRole("article")).toContainText("The first cause");
  await expect(earlier).toHaveCount(0);

  const second = await heldRun(db, incidentId);
  await second.step("collect");
  await page.reload();
  await expect(heading(page)).toHaveText(/Running/);
  await expect(panel(page).getByRole("article")).toHaveCount(0);
  await expect(earlier.getByRole("article")).toContainText("The first cause");
  await expect(earlier).toContainText("the check of recent changes failed twice");

  await second.end("failed", { failure: { code: "provider_overloaded", message: "The AI provider is overloaded." } });
  await expect(heading(page)).toHaveText(/Failed/);
  await page.reload();
  await expect(panel(page)).toContainText("The AI provider is overloaded.");
  await expect(earlier.getByRole("article")).toHaveCount(1);
  await earlier.getByRole("list", { name: "Supporting evidence" }).getByRole("button").click();
  await expect(page.getByRole("dialog").getByRole("region", { name: "Saved text" })).toHaveText("the exact text", { timeout: 15_000 });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Questions" }).getByRole("button", { name: "Ask", exact: true })).toBeVisible();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("earlier.png"), fullPage: true });

  // Findings of its own take their place, without a reload.
  await panel(page).getByRole("button", { name: "Try again" }).click();
  await expect(heading(page)).toHaveText(/Waiting for approval/, { timeout: 30_000 });
  await expect(panel(page).getByRole("article")).toHaveCount(1);
  await expect(earlier).toHaveCount(0);
});

test("a run can be cancelled, and started again", async ({ page, db }) => {
  const incidentId = await openIncident(page);
  const run = await heldRun(db, incidentId);
  await run.step("collect");
  await page.reload();
  await panel(page).getByRole("button", { name: "Cancel investigation" }).focus();
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText(/Cancelled/);
  await expect(heading(page)).toBeFocused();
  await expect(news(page)).toHaveText("The investigation was cancelled. What it had collected is kept.");
  await expect(panel(page).getByRole("button", { name: "Try again" })).toBeVisible();
  expect((await db.query("select status from public.runs where id = $1", [run.id])).rows[0].status).toBe("cancelled");
  await expectUsable(page);
});

test("a lost connection is shown, and the run is picked up again by itself", async ({ page, db }) => {
  const incidentId = await openIncident(page);
  const run = await heldRun(db, incidentId);
  await run.step("collect");
  await page.route("**/api/runs/*/events", (route) => route.abort());
  await page.reload();
  await expect(news(page)).toContainText("Connection lost. Reconnecting…");
  await expect(news(page)).toContainText("Step 1 of 5: Collect evidence");
  await expectUsable(page);
  // A reply that is not a stream makes the browser give up. The page must not.
  await page.unroute("**/api/runs/*/events");
  await page.route("**/api/runs/*/events", (route) => route.fulfill({ status: 204 }));
  await page.waitForResponse((reply) => reply.url().endsWith("/events") && reply.status() === 204);
  await run.step("analyse");
  await page.unroute("**/api/runs/*/events");
  await expect(news(page)).toHaveText("Step 2 of 5: Analyse", { timeout: 20_000 });
  // It also notices an end that it missed.
  await page.route("**/api/runs/*/events", (route) => route.fulfill({ status: 204 }));
  await page.reload();
  await expect(news(page)).toContainText("Reconnecting");
  await run.end("cancelled");
  await expect(heading(page)).toHaveText(/Cancelled/, { timeout: 20_000 });
  await expect(news(page)).not.toContainText("Reconnecting");
});

test("a page that gets no stream, because too many are open, stays calm and picks the run up later", async ({ page, db }, info) => {
  const incidentId = await openIncident(page);
  const run = await heldRun(db, incidentId);
  await run.step("collect");
  // Three pages on a server that never gives their places back.
  await db.query(
    `insert into public.run_streams (workspace_id, run_id, expires_at)
     select $1, $2, now() + interval '1 hour' from generate_series(1, 3)`, [run.workspaceId, run.id]);
  const replies: number[] = [];
  page.on("response", (reply) => {
    if (reply.url().endsWith("/events")) replies.push(reply.status());
  });
  await page.reload();
  await expect(news(page)).toContainText("Live progress is paused. Reconnecting…");
  await expect(news(page)).toContainText("Step 1 of 5: Collect evidence");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("paused.png"), fullPage: true });
  await page.waitForTimeout(8_000);
  // At once, after 3 seconds, and after 6 more.
  expect(replies.length).toBeLessThanOrEqual(3);
  expect(new Set(replies)).toEqual(new Set([429]));

  await db.query("delete from public.run_streams where run_id = $1", [run.id]);
  await run.step("analyse");
  await expect(news(page)).toHaveText("Step 2 of 5: Analyse", { timeout: 25_000 });
  await run.end("cancelled");
  await expect(heading(page)).toHaveText(/Cancelled/);
});

test("a demo that ends during a run leads back to the start", async ({ page, db }) => {
  const incidentId = await openIncident(page);
  const run = await heldRun(db, incidentId);
  await run.step("collect");
  await page.reload();
  await expect(news(page)).toHaveText("Step 1 of 5: Collect evidence");
  await db.query("update public.workspaces set expires_at = now() - interval '1 second' where id = $1", [run.workspaceId]);
  await expect(panel(page).getByRole("alert").first()).toContainText("This demo has ended", { timeout: 20_000 });
  await expect(panel(page).getByRole("button")).toHaveCount(0);
  await panel(page).getByRole("link", { name: "Go to the start page" }).click();
  await expect(page.getByRole("button", { name: "Try the demo" })).toBeVisible();
});

test("text from logs, documents and the AI stays text", async ({ page, db }) => {
  const incidentId = await openIncident(page);
  const run = await heldRun(db, incidentId);
  const hostile = (name: string) => `<img src=x onerror="document.title='${name}'"><script>document.title='${name}'</script> **bold** [click](javascript:alert(1))`;
  await run.say("warning", { code: "tool_failed", message: hostile("warning") });
  await run.say("tool_denied", { tool: hostile("tool"), reason: "Refused: there is no such tool." });
  await run.find({ title: hostile("title"), explanation: hostile("explanation"), supporting: hostile("log"), contradicting: hostile("document") });
  await run.end("completed", { notices: [{ code: "tool_failed", message: hostile("notice") }] });
  await page.reload();
  const article = panel(page).getByRole("article");
  await expect(article.getByRole("heading", { level: 4 })).toHaveText(hostile("title"));
  await expect(article).toContainText(hostile("explanation"));
  await expect(panel(page)).toContainText(hostile("notice"));
  await expect(activity(page)).toContainText(hostile("tool"));
  for (const [list, text] of [["Supporting evidence", "log"], ["Contradicting evidence", "document"]] as const) {
    await article.getByRole("list", { name: list }).getByRole("button").click();
    expect(await page.getByRole("dialog").getByRole("region", { name: "Saved text" }).textContent()).toBe(hostile(text));
    await expect(page.locator("main img, main strong:has-text('bold'), main a[href^='javascript']")).toHaveCount(0);
    await page.keyboard.press("Escape");
  }
  await expect(page).toHaveTitle("Incident · OpsPilot");
  await expectUsable(page);
});

test("another workspace's evidence is not found", async ({ page, browser, db }, info) => {
  const other = await (await browser.newContext({ baseURL: info.project.use.baseURL, extraHTTPHeaders: { "x-forwarded-for": newAddress() } })).newPage();
  await enterDemo(other);
  const theirs = (await db.query(
    "select e.id from public.evidence e join public.memberships m on m.workspace_id = e.workspace_id where m.user_id = $1 limit 1",
    [await userOf(other)])).rows[0].id;
  expect((await other.request.get(`/api/evidence/${theirs}`)).status()).toBe(200);
  await other.context().close();
  await enterDemo(page);
  const replies = await Promise.all([theirs, randomUUID()].map((id) => page.request.get(`/api/evidence/${id}`)));
  expect(replies.map((reply) => reply.status())).toEqual([404, 404]);
  expect(await replies[0]!.text()).toBe(await replies[1]!.text());
});

test("the log search can be made to fail once, only in the demo shop", async ({ page, db }, info) => {
  const incidentId = await openIncident(page);
  await panel(page).getByRole("checkbox", { name: /Make the log search fail once/ }).check();
  await panel(page).getByRole("button", { name: "Start investigation" }).click();
  await approve(page);
  await expect(activity(page).nth(0)).toHaveText(/^Failed\s*The log search failed/);
  await expect(activity(page).nth(1)).toHaveText(/^Done\s*Searched the logs, second try: \d+ logs/);
  await expect(panel(page).getByRole("article")).toHaveCount(1);
  // The second try worked, so nothing is missing.
  await expect(panel(page).getByText("Some evidence is missing")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("findings.png"), fullPage: true });

  // The same failure in a real project.
  const { rows: [real] } = await db.query(
    `with project as (
       insert into public.projects (workspace_id, name, kind, log_retention_days, ai_allowed, ai_consent_provider)
       select workspace_id, 'My app', 'real', 7, true, 'google' from public.incidents where id = $1 returning id, workspace_id)
     insert into public.incidents (workspace_id, project_id, number, service, fingerprint, severity, title, error_threshold, window_minutes, opened_at)
     select workspace_id, id, 99, 'web', 'repeated_errors:web', 'high', 'Repeated errors in web', 10, 5, now() from project
     returning id, project_id`, [incidentId]);
  await page.goto(`/incidents/${real.id}`);
  await expect(panel(page).getByRole("button", { name: "Start investigation" })).toBeVisible();
  await expect(panel(page).getByRole("checkbox")).toHaveCount(0);
  await db.query("update public.projects set ai_allowed = false where id = $1", [real.project_id]);
  await page.reload();
  await expect(panel(page)).toContainText("AI use is off for this project");
  await expect(panel(page).getByRole("link", { name: "Turn on AI use in Integrations" })).toHaveAttribute("href", "/integrations");
  await expect(panel(page).getByRole("button")).toHaveCount(0);
});
