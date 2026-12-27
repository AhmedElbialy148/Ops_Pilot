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
      for (const path of ["/", "/overview", "/incidents/none", "/investigations", "/investigations/none", "/api/session/guest", "/api/runs/none", "/api/runs/none/events", "/api/evidence/none"]) {
        await fetch(new URL(path, baseURL));
      }
      for (const path of ["/api/demo-shop/scenarios/none", "/api/incidents/none/runs", "/api/runs/none/cancel", "/api/investigations/none/questions"]) {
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

// Whole journeys, one after another, as in the workbench tests.
test.describe.configure({ mode: "default", timeout: 90_000 });

const questions = (page: Page) => page.getByRole("region", { name: "Questions" });
const box = (page: Page) => questions(page).getByRole("textbox", { name: "Your question" });
const askButton = (page: Page) => questions(page).getByRole("button", { name: "Ask", exact: true });
const question = (page: Page, number: number) => questions(page).getByRole("article", { name: `Question ${number}` });
const problem = (page: Page) => questions(page).locator("#question-problem");
const EXAMPLE = "Did this happen before the last change?";

async function enterDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
}

async function breakPart(page: Page): Promise<string> {
  const reply = await page.request.post("/api/demo-shop/scenarios/payment-service", { headers: { origin: new URL(page.url()).origin } });
  return (await reply.json()).incident.id;
}

const post = (page: Page, path: string, data: object) => page.request.post(path, { headers: { origin: new URL(page.url()).origin }, data });

/** Opens the recorded example, whose findings can be asked about at once. */
async function openExample(page: Page, db: pg.Pool) {
  await enterDemo(page);
  const cookies = (await page.context().cookies()).filter((cookie) => cookie.name.includes("auth-token"));
  const value = cookies.sort((a, b) => a.name.localeCompare(b.name)).map((cookie) => cookie.value).join("");
  const { user } = JSON.parse(Buffer.from(value.replace("base64-", ""), "base64url").toString());
  const { rows: [example] } = await db.query(
    `select v.id, v.workspace_id, v.incident_id from public.investigations v join public.memberships m on m.workspace_id = v.workspace_id
     where m.user_id = $1`, [user.id]);
  await page.goto(`/incidents/${example.incident_id}`);
  await expect(askButton(page)).toBeVisible();
  return { id: example.id as string, workspaceId: example.workspace_id as string };
}

const countOf = async (db: pg.Pool, workspaceId: string) => (await db.query(
  `select w.runs_used as used, (select count(*)::int from public.runs r where r.workspace_id = w.id and r.kind = 'follow_up') as questions
   from public.workspaces w where w.id = $1`, [workspaceId])).rows[0];

/** A question that a server seems to hold. The test plays that server. */
async function heldQuestion(db: pg.Pool, investigationId: string, text: string) {
  const { rows: [run] } = await db.query(
    `insert into public.runs (workspace_id, investigation_id, kind, status, segment, started_at, lease_until, question)
     select workspace_id, id, 'follow_up', 'running', 1, now(), now() + interval '1 hour', $2 from public.investigations where id = $1
     returning id, workspace_id, investigation_id`, [investigationId, text]);
  const say = (type: string, data: object) =>
    db.query("select private.add_run_event($1, $2, $3, $4)", [run.id, randomUUID(), type, JSON.stringify(data)]);
  await say("run_status", { status: "running" });
  return {
    id: run.id as string, say,
    async end(status: string, { failure = null as null | { code: string; message: string }, answer = null as null | string, notices = [] as object[] } = {}) {
      await db.query(
        "update public.runs set status = $2, failure = $3, answer = $4, notices = $5, lease_until = null, finished_at = now() where id = $1",
        [run.id, status, failure?.code, answer, JSON.stringify(notices)]);
      await say("run_status", { status, ...(failure && { failure }) });
    },
  };
}

test("a guest asks about new findings and opens the evidence of the answer", async ({ page }, info) => {
  await enterDemo(page);
  await page.goto(`/incidents/${await breakPart(page)}`);
  const start = page.getByRole("button", { name: "Start investigation" });
  await expect(start).toBeVisible();
  await expect(questions(page)).toHaveCount(0);
  await start.click();
  // It appears with the findings, without a reload.
  await expect(askButton(page)).toBeVisible({ timeout: 30_000 });
  await expect(questions(page)).toContainText("Each question uses one run. 2 runs left in this demo.");
  await expectUsable(page);

  await questions(page).getByRole("button", { name: EXAMPLE }).click();
  await expect(box(page)).toHaveValue(EXAMPLE);
  await expect(box(page)).toBeFocused();
  await page.keyboard.press("Control+Enter");
  const first = question(page, 1);
  await expect(first).toContainText(EXAMPLE);
  await expect(box(page)).toHaveValue("");
  await expect(first).toContainText(/No\. The first error that was collected is from .* after the last change/, { timeout: 30_000 });
  await expect(first.getByRole("status")).toHaveText("Answered.");
  await expect(questions(page)).toContainText("1 run left in this demo.");

  const citations = first.getByRole("list", { name: "Evidence for this answer" }).getByRole("button");
  await expect(citations).toHaveCount(2);
  await citations.first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("region", { name: "Saved text" })).toContainText("DB_POOL_MAX", { timeout: 15_000 });
  await page.keyboard.press("Escape");
  await expect(citations.first()).toBeFocused();

  await box(page).fill("Was the newsletter service affected?");
  await askButton(page).click();
  const second = question(page, 2);
  await expect(second).toContainText("The collected evidence does not cover that.", { timeout: 30_000 });
  await expect(second.getByRole("list", { name: "Evidence for this answer" })).toHaveCount(0);
  // That was the last run.
  await expect(questions(page)).toContainText("You have used all runs of this demo, so you cannot ask another question.");
  await expectUsable(page);

  await page.reload();
  await expect(questions(page).getByRole("article")).toHaveCount(2);
  await expect(question(page, 1)).toContainText("No. The first error");
  await expect(box(page)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("questions.png"), fullPage: true });

  await second.getByRole("link", { name: "See the steps of this question" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("How this question was answered");
  await expect(page.getByRole("main")).toContainText("Question: Was the newsletter service affected?");
  await expect(page.getByRole("list", { name: "Trace", exact: true })).toContainText("Answer the question");
  await expectUsable(page);
  await page.goto("/investigations");
  const rows = page.getByRole("list", { name: "Investigations", exact: true }).getByRole("listitem");
  await expect(rows.first()).toContainText("· Question");
  await expect(rows.first()).toContainText("Was the newsletter service affected?");
  await expect(rows.nth(2)).not.toContainText("Question");
  await expectUsable(page);
});

test("a refused question keeps its text and uses no run", async ({ page, db }, info) => {
  const { id, workspaceId } = await openExample(page, db);
  const replies: number[] = [];
  page.on("response", (reply) => {
    if (reply.url().endsWith("/questions")) replies.push(reply.status());
  });

  await askButton(page).click();
  await expect(problem(page)).toHaveText("Enter a question.");
  await expect(box(page)).toHaveAttribute("aria-invalid", "true");

  const long = "x".repeat(2_001);
  await box(page).fill(long);
  await expect(questions(page)).toContainText("2,001 of 2,000 characters");
  await askButton(page).click();
  await expect(problem(page)).toHaveText("Use at most 2,000 characters.");
  await expect(box(page)).toHaveValue(long);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("too-long.png"), fullPage: true });

  // Asked in another tab, so this page does not know it yet.
  const other = await heldQuestion(db, id, "Asked elsewhere");
  await box(page).fill("And why?");
  await askButton(page).click();
  await expect(problem(page)).toContainText("Another question is being answered.");
  await expect(box(page)).toHaveValue("And why?");
  expect(replies).toEqual([422, 422, 409]);
  expect(await countOf(db, workspaceId)).toEqual({ used: 0, questions: 1 });
  // It is shown now, and nothing can be sent until it has ended.
  await expect(question(page, 1)).toContainText("Asked elsewhere");
  await expect(askButton(page)).toHaveAttribute("aria-disabled", "true");
  await box(page).press("Control+Enter");
  await other.end("completed", { answer: "Because of the release." });
  await expect(question(page, 1)).toContainText("Because of the release.");
  await expect(askButton(page)).toHaveAttribute("aria-disabled", "false");
  await expect(problem(page)).toBeEmpty();
  await expect(box(page)).toHaveValue("And why?");
  expect(replies).toHaveLength(3);

  // Before there are findings.
  const incidentId = await breakPart(page);
  await db.query("insert into public.investigations (workspace_id, incident_id) values ($1, $2)", [workspaceId, incidentId]);
  const { rows: [early] } = await db.query("select id from public.investigations where incident_id = $1", [incidentId]);
  expect((await post(page, `/api/investigations/${early.id}/questions`, { question: "Why?" })).status()).toBe(409);
  expect(await countOf(db, workspaceId)).toEqual({ used: 0, questions: 1 });
});

test("the text stays when nobody answers, when the runs are used up and when live runs are off", async ({ page, db }) => {
  const { workspaceId } = await openExample(page, db);
  await box(page).fill("Why did it fail?\nAnd when?");
  await page.route("**/api/investigations/*/questions", (route) => route.abort());
  await askButton(page).click();
  await expect(problem(page)).toHaveText("OpsPilot did not answer. Check your connection and try again.");
  await expect(box(page)).toHaveValue("Why did it fail?\nAnd when?");
  await page.unroute("**/api/investigations/*/questions");

  for (const [status, code, message] of [
    [403, "guest_runs_disabled", "Live questions are off for guests right now."],
    [429, "daily_limit_reached", "Today's demo runs are used up. Try again after midnight UTC."],
  ] as const) {
    await page.route("**/api/investigations/*/questions", (route) =>
      route.fulfill({ status, contentType: "application/problem+json", body: JSON.stringify({ code, detail: "From the server." }) }));
    await box(page).fill("Why?");
    await askButton(page).click();
    await expect(questions(page)).toContainText(message);
    await expect(askButton(page)).toHaveCount(0);
    await expect(box(page)).toHaveValue("Why?");
    await expect(box(page)).not.toBeEditable();
    await page.unroute("**/api/investigations/*/questions");
    await page.reload();
  }

  await box(page).fill("Why?");
  await db.query("update public.workspaces set runs_used = 3 where id = $1", [workspaceId]);
  await askButton(page).click();
  await expect(questions(page)).toContainText("You have used all runs of this demo, so you cannot ask another question.");
  await expect(box(page)).toHaveValue("Why?");
  await expectUsable(page);
  expect(await countOf(db, workspaceId)).toEqual({ used: 3, questions: 0 });
});

test("a question shows its progress, survives a reload and a lost connection, and can be cancelled", async ({ page, db }, info) => {
  const { id } = await openExample(page, db);
  const run = await heldQuestion(db, id, "What failed?");
  await page.reload();
  const first = question(page, 1);
  await expect(first.getByRole("status")).toHaveText("Starting…");
  await run.say("step_started", { step: "collect" });
  await expect(first.getByRole("status")).toHaveText("Step 1 of 4: Collect evidence");
  await run.say("step_started", { step: "answer" });
  await expect(first.getByRole("status")).toHaveText("Step 2 of 4: Answer");
  await expect(first.getByRole("list", { name: "Stages" }).getByRole("listitem")).toHaveText([/Done/, /Answer\s*Running/, /Waiting/, /Waiting/]);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("running.png"), fullPage: true });
  await page.route("**/api/runs/*/events", (route) => route.abort());
  await page.reload();
  await expect(first.getByRole("status")).toContainText("Connection lost. Reconnecting…");
  await expect(first.getByRole("status")).toContainText("Step 2 of 4: Answer");
  await page.unroute("**/api/runs/*/events");
  await expect(first.getByRole("status")).toHaveText("Step 2 of 4: Answer", { timeout: 20_000 });

  await box(page).fill("The next one");
  await first.getByRole("button", { name: "Cancel question" }).focus();
  await page.keyboard.press("Enter");
  await expect(first.getByRole("heading", { name: /^Question 1/ })).toHaveText(/Question 1\s*Cancelled/);
  await expect(first.getByRole("heading", { name: /^Question 1/ })).toBeFocused();
  await expect(first).toContainText("This question was cancelled.");
  await expect(box(page)).toHaveValue("The next one");
  expect((await db.query("select status from public.runs where id = $1", [run.id])).rows[0].status).toBe("cancelled");
  await expectUsable(page);
});

test("a failed question says why and can be asked again, and other text stays in the box", async ({ page, db }) => {
  const { id } = await openExample(page, db);
  const run = await heldQuestion(db, id, "When did the errors start?");
  await page.reload();
  await box(page).fill("The next one");
  const message = "The AI provider is overloaded. Try again in a few minutes.";
  await run.end("failed", { failure: { code: "provider_overloaded", message } });
  await expect(question(page, 1)).toContainText(message);
  await expectUsable(page);
  await question(page, 1).getByRole("button", { name: "Ask again" }).click();
  await expect(question(page, 2)).toContainText("The first error that was collected is from", { timeout: 30_000 });
  await expect(question(page, 1).getByRole("button", { name: "Ask again" })).toHaveCount(0);
  await expect(questions(page).getByRole("heading", { name: "Questions" })).toBeFocused();
  await expect(box(page)).toHaveValue("The next one");
});

test("a demo that ends leads back to the start and keeps the text", async ({ page, db }) => {
  const { id, workspaceId } = await openExample(page, db);
  await heldQuestion(db, id, "What failed?");
  await page.reload();
  await expect(question(page, 1).getByRole("status")).toHaveText("Starting…");
  await box(page).fill("The next one");
  await db.query("update public.workspaces set expires_at = now() - interval '1 second' where id = $1", [workspaceId]);
  await expect(question(page, 1).getByRole("alert").first()).toContainText("This demo has ended", { timeout: 20_000 });
  await expect(question(page, 1).getByRole("link", { name: "Go to the start page" })).toBeVisible();
  await expect(box(page)).toHaveValue("The next one");
});

test("text in questions and answers stays text", async ({ page, db }) => {
  const { id } = await openExample(page, db);
  const hostile = (name: string) => `<img src=x onerror="document.title='${name}'"><script>document.title='${name}'</script> **bold** [click](javascript:alert(1))`;
  const run = await heldQuestion(db, id, hostile("question"));
  await run.end("completed", { answer: hostile("answer"), notices: [{ code: "answer_dropped", message: hostile("notice") }] });
  await page.reload();
  for (const name of ["question", "answer", "notice"]) await expect(question(page, 1)).toContainText(hostile(name));
  await expect(page.locator("main img, main strong:has-text('bold'), main a[href^='javascript']")).toHaveCount(0);
  await expect(page).toHaveTitle("Incident · OpsPilot");
  await page.goto(`/investigations/${run.id}`);
  await expect(page.getByRole("main")).toContainText(hostile("question"));
  await expect(page.locator("main img")).toHaveCount(0);
  await expect(page).toHaveTitle("Investigation · OpsPilot");
  await expectUsable(page);
});
