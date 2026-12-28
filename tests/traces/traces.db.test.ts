import { AIMessage } from "@langchain/core/messages";
import { afterAll, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { advanceRun } from "@/server/runs/execute";
import { findTrace } from "@/server/traces/trace";
import { findRun } from "@/server/runs/run";
import { conclude, done, finding, labelOf, newRun, scripted, searches } from "../agent/helpers";
import { Browser, removeCreatedGuests, type Guest } from "../access/helpers";
import { decided, failure, owner, readRun, started } from "../runs/helpers";
import { getRuns, listed, toolsIn, tracePage } from "./helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz";
const PASSWORD = "correct-horse-battery";

/** Adds finished runs of one incident. Groups of three are added in the same microsecond, one microsecond apart. */
async function seedRuns(member: Guest, count: number): Promise<string[]> {
  const { runId, investigationId } = await newRun(member.workspaceId, await failure(member));
  await pool().query("update public.runs set status = 'cancelled', finished_at = now() where id = $1", [runId]);
  const { rows } = await pool().query(
    `insert into public.runs (workspace_id, investigation_id, kind, status, created_at, started_at, finished_at)
     select $1, $2, 'initial', (array['completed', 'failed'])[1 + n % 2], a.at, a.at, a.at + interval '2 seconds'
     from generate_series(1, $3::int) n
     cross join lateral (select '2026-12-01T10:00:00.123456Z'::timestamptz + make_interval(secs => (n / 3) * 0.000001) as at) a
     returning id`, [member.workspaceId, investigationId, count]);
  return [runId, ...rows.map((row) => row.id as string)];
}

it("marks a denied call, gives no result for it, and shows no secret from its arguments", async () => {
  const me = await owner();
  const { id: runId } = await started(me);
  const { model } = scripted(
    () => searches(
      { name: "delete_logs", args: { service: "payment-service", password: PASSWORD, note: `use ${SECRET}` } },
      { name: "search_logs", args: { text: `token=${PASSWORD} ${SECRET}` } },
      { name: "search_logs", args: {} }),
    done,
    (request) => conclude(finding({ supporting: [labelOf(request, "waiting=")] })));
  await advanceRun({ workspaceId: me.workspaceId, runId }, { model });
  await decided(me, runId);
  await advanceRun({ workspaceId: me.workspaceId, runId }, { model });

  const trace = (await findTrace(me.workspaceId, runId))!;
  expect(trace.status).toBe("completed");
  const [denied, masked, found] = toolsIn(trace);
  expect(toolsIn(trace)).toHaveLength(3);
  expect(denied).toMatchObject({
    tool: "delete_logs", status: "denied", reason: "Refused: there is no such tool.", result: null, durationMs: null,
    // Postgres orders the names.
    arguments: '{"note":"use [masked]","service":"payment-service","password":"[masked]"}',
  });
  expect(masked).toMatchObject({ status: "ok", arguments: '{"text":"token=[masked] [masked]"}' });
  expect(found).toMatchObject({ status: "ok", result: expect.stringMatching(/^\d+ logs/) });
  expect(trace.entries.at(-1)).toMatchObject({ kind: "status", status: "completed" });
  expect(trace.entries).toContainEqual(expect.objectContaining({ kind: "finding", title: "The pool is too small" }));

  const page = await tracePage(me, runId);
  expect(page).toContain("delete_logs");
  expect(page).toContain("Denied</span>, so it did not run. Refused: there is no such tool.");
  const reply = JSON.stringify(await readRun(me, runId));
  expect(reply).toContain('"status":"denied"');
  for (const text of [page, reply, await (await getRuns(me)).text()]) {
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(PASSWORD);
  }
});

it("masks again what is stored, in case a secret was saved", async () => {
  const me = await owner();
  const { runId } = await newRun(me.workspaceId, await failure(me));
  await pool().query(
    `insert into public.tool_calls (workspace_id, run_id, call_key, attempt, tool, arguments, status, summary, duration_ms)
     values ($1, $2, '1.1', 1, 'search_logs', $3, 'ok', $4, 5)`,
    [me.workspaceId, runId, JSON.stringify({ text: SECRET, password: PASSWORD }), `Found password=${PASSWORD}`]);
  const page = await tracePage(me, runId);
  const reply = JSON.stringify(await findRun(me.workspaceId, runId));
  expect(reply).toContain("Found password=[masked]");
  expect(reply).not.toContain(SECRET);
  expect(reply).not.toContain(PASSWORD);
  expect(page).toContain("Found password=[masked]");
  expect(page).not.toContain(SECRET);
  expect(page).not.toContain(PASSWORD);
});

it("separates replies with and without a token count", async () => {
  const me = await owner();
  const { id: runId } = await started(me);
  const { model } = scripted(
    () => searches({ name: "search_logs", args: {} }),
    () => ({ message: new AIMessage("done"), usage: null }),
    (request) => conclude(finding({ supporting: [labelOf(request, "waiting=")] })));
  await advanceRun({ workspaceId: me.workspaceId, runId }, { model });
  expect(await findTrace(me.workspaceId, runId)).toMatchObject({
    callsWithoutUsage: 1, usage: { modelCalls: 4, inputTokens: 300, outputTokens: 30, complete: false },
  });
  const page = await tracePage(me, runId);
  expect(page).toContain("<dt>Total tokens (incomplete)</dt><dd>330</dd>");
  expect(page).toContain("1 of 4: not reported");
});

it("lists each run once over all pages, newest first, while new ones arrive", async () => {
  const me = await owner();
  const before = (await listed(me)).items.map((run) => run.id);
  const added = await seedRuns(me, 13);
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await listed(me, `?limit=4${cursor ? `&cursor=${cursor}` : ""}`);
    seen.push(...page.items.map((run) => run.id));
    if (!cursor) await started(me);
    cursor = page.nextCursor;
  } while (cursor);
  const { rows } = await pool().query(
    "select id from public.runs where id = any ($1) order by created_at desc, id desc", [[...before, ...added]]);
  expect(seen).toEqual(rows.map((row) => row.id));
  expect(new Set(seen).size).toBe(before.length + 14);
});

it("filters by status, and returns only what the screen needs", async () => {
  const me = await owner();
  const before = (await listed(me, "?status=failed")).items.length;
  const added = await seedRuns(me, 4);
  const { items, nextCursor } = await listed(me, "?status=failed");
  expect(nextCursor).toBeNull();
  expect(items).toHaveLength(before + 2);
  expect(new Set(items.map((run) => run.status))).toEqual(new Set(["failed"]));
  expect(items.find((run) => added.includes(run.id))).toEqual({
    id: expect.any(String), status: "failed", createdAt: "2026-12-01T10:00:00.123Z",
    startedAt: "2026-12-01T10:00:00.123Z", finishedAt: "2026-12-01T10:00:02.123Z",
    incident: { id: expect.any(String), number: expect.any(Number), title: "Repeated errors in payment-service" }, question: null,
    usage: { modelCalls: 0, inputTokens: null, outputTokens: null, complete: true },
  });
});

it("refuses invalid parameters and people who are not signed in", async () => {
  const me = await owner();
  for (const [query, field] of [
    ["?status=done", "status"], ["?status=failed&status=queued", "status"], ["?limit=0", "limit"], ["?limit=101", "limit"], ["?limit=x", "limit"],
    ["?cursor=x", "cursor"], [`?cursor=${Buffer.from('["2026-12-01T10:00:00Z","x"]').toString("base64url")}`, "cursor"],
    ["?workspaceId=x", "workspaceId"],
  ]) {
    const reply = await getRuns(me, query);
    expect(reply.status, query).toBe(422);
    expect(await reply.json()).toMatchObject({ code: "validation", errors: [{ field }] });
  }
  expect((await getRuns({ browser: new Browser() })).status).toBe(401);
});
