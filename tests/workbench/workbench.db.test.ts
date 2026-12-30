import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { accessOf } from "@/server/auth/session";
import { postgresStore, writeAlone } from "@/server/agent/store";
import { pool } from "@/server/db/privileged";
import { workbench } from "@/server/evidence/workbench";
import { currentResult, currentResultSql } from "@/server/runs/current";
import { newRun } from "../agent/helpers";
import { current, HOST, newAddress, newGuest, removeCreatedGuests, type Guest } from "../access/helpers";
import { failure } from "../runs/helpers";

vi.mock("next/headers", async () => {
  const { current } = await import("../access/helpers");
  return { cookies: async () => current.browser };
});

afterEach(() => vi.unstubAllEnvs());
afterAll(removeCreatedGuests);

async function viewerOf({ userId }: Guest) {
  const access = await accessOf(userId);
  if (access.state !== "active") throw new Error(access.state);
  return access.session;
}
const load = async (guest: Guest, incidentId: string) => workbench(await viewerOf(guest), incidentId);
const enter = () => newGuest(newAddress(), { example: true });
const exampleOf = async ({ workspaceId }: Guest): Promise<string> =>
  (await pool().query("select id from public.incidents where workspace_id = $1 and number = 1", [workspaceId])).rows[0].id;

async function get(guest: Guest | null, id: string) {
  if (guest) current.browser = guest.browser;
  else current.browser.cookies.clear();
  const { GET } = await import("@/app/api/evidence/[id]/route");
  return GET(new Request(`https://${HOST}/api/evidence/x`), { params: Promise.resolve({ id }) });
}

describe("GET /api/evidence/{id}", () => {
  it("returns the exact stored copy with the documented fields", async () => {
    const guest = await enter();
    const { rows } = await pool().query("select * from public.evidence where workspace_id = $1", [guest.workspaceId]);
    expect(new Set(rows.map((row) => row.kind))).toEqual(new Set(["log", "change", "passage"]));
    for (const row of rows) {
      const reply = await get(guest, row.id);
      expect(reply.status).toBe(200);
      expect(reply.headers.get("cache-control")).toBe("private, no-store");
      expect(await reply.json()).toEqual({
        id: row.id, runId: row.run_id, label: row.label, kind: row.kind, locator: row.locator, snapshot: row.snapshot,
        occurredAt: row.occurred_at?.toISOString() ?? null,
      });
    }
  });

  it("answers another workspace as if the evidence did not exist, and a stranger with 401", async () => {
    const guest = await enter();
    const other = await enter();
    const { rows: [theirs] } = await pool().query("select id from public.evidence where workspace_id = $1 limit 1", [other.workspaceId]);
    const bodies = [];
    for (const id of [theirs.id, randomUUID(), "not-an-id", "' or 1=1 --"]) {
      const reply = await get(guest, id);
      expect(reply.status, id).toBe(404);
      bodies.push(await reply.text());
    }
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).toContain("Evidence not found.");
    expect((await get(null, theirs.id)).status).toBe(401);
  });
});

describe("what the investigation panel starts from", () => {
  it("is ready for a new incident, with the runs left and the example", async () => {
    const guest = await enter();
    expect(await load(guest, await failure(guest))).toEqual({
      run: null, earlier: null, blocked: null, runsLeft: 3, demo: true, exampleId: await exampleOf(guest),
      questions: { ready: false, asked: [], older: 0, blocked: null },
    });
  });

  it("holds the finished run without the text of its evidence", async () => {
    const guest = await enter();
    const { run, blocked, questions } = await load(guest, await exampleOf(guest));
    expect(blocked).toBe("state_conflict");
    // A question about a closed incident is possible.
    expect(questions).toEqual({ ready: true, asked: [], older: 0, blocked: null });
    expect(run!.events.at(-1)).toMatchObject({ type: "run_status", data: { status: "completed" } });
    expect(run!.result).toMatchObject({ status: "completed", findings: [{ position: 1 }] });
    for (const item of run!.result!.evidence) expect(Object.keys(item).sort()).toEqual(["id", "kind", "label", "locator", "occurredAt"]);
  });

  it("keeps the findings of an earlier run until a later one has its own, and questions use the same ones", async () => {
    const guest = await enter();
    const { workspaceId } = guest;
    const incidentId = await failure(guest);
    const first = await newRun(workspaceId, incidentId);
    const investigation = [workspaceId, first.investigationId];
    /** Adds a finding with one piece of evidence, and ends the run. */
    const conclude = async (runId: string, label: string, status: string) => {
      const store = postgresStore({ id: runId, workspaceId, investigationId: first.investigationId }, writeAlone(runId));
      const { evidence } = await store.saveCall(
        { callKey: "1.1", attempt: 1, tool: "search_logs", arguments: {}, status: "ok", summary: "1 log.", durationMs: 1 },
        [{ kind: "log", source: `log:${label}`, locator: "web / error", snapshot: label, at: null }]);
      await store.saveFindings([{
        position: 1, title: label, component: "web", causeCategory: "code_defect", qualifier: "weak", explanation: "x", nextCheck: "x",
        supporting: [evidence[0]!.label], contradicting: [],
      }]);
      await end(runId, status);
    };
    const end = (runId: string, status: string) =>
      pool().query("update public.runs set status = $2, partial = true, finished_at = now() where id = $1", [runId, status]);
    const shown = async () => {
      const { run, earlier } = await load(guest, incidentId);
      const { rows: [sql] } = await pool().query(currentResultSql("$1", "$2"), investigation);
      const own = run!.result?.findings.length ? run!.id : null;
      // Whatever is shown is what questions start from.
      expect(own ?? earlier?.id).toBe(sql?.id);
      return { run: run!.id, earlier: earlier && [earlier.id, earlier.result.findings[0]!.title, earlier.result.evidence.length] };
    };
    expect(await shown()).toEqual({ run: first.runId, earlier: null });
    await conclude(first.runId, "first", "completed");
    expect(await shown()).toEqual({ run: first.runId, earlier: null });

    for (const status of ["running", "failed", "cancelled", "completed"]) {
      const { runId } = await newRun(workspaceId, incidentId);
      await end(runId, status);
      expect(await shown(), status).toEqual({ run: runId, earlier: [first.runId, "first", 1] });
      await end(runId, "failed");
    }
    // A failed run that did save findings counts too.
    const last = await newRun(workspaceId, incidentId);
    await conclude(last.runId, "last", "failed");
    expect(await shown()).toEqual({ run: last.runId, earlier: null });
    expect((await currentResult(workspaceId, first.investigationId))!.findings.map(({ title }) => title)).toEqual(["last"]);
    expect(await currentResult(randomUUID(), first.investigationId)).toBeNull();
  });

  it("says why a guest cannot start, in the order in which the start is refused", async () => {
    const guest = await enter();
    const incidentId = await failure(guest);
    const blocked = async () => {
      const page = await load(guest, incidentId);
      // The same reasons, in the same order.
      expect(page.questions.blocked).toBe(page.blocked);
      return page.blocked;
    };
    await pool().query("update public.workspaces set runs_used = 3 where id = $1", [guest.workspaceId]);
    expect(await blocked()).toBe("run_limit_reached");
    vi.stubEnv("GUEST_RUNS_ENABLED", "off");
    expect(await blocked()).toBe("guest_runs_disabled");
    // Neither concerns the owner.
    await pool().query("update public.memberships set role = 'owner' where user_id = $1", [guest.userId]);
    expect(await load(guest, incidentId)).toMatchObject({ blocked: null, runsLeft: null });
    await pool().query("update public.projects set kind = 'real', log_retention_days = 7 where workspace_id = $1", [guest.workspaceId]);
    expect(await load(guest, incidentId)).toMatchObject({ blocked: "ai_not_allowed", demo: false });
    await pool().query("update public.projects set ai_allowed = true, ai_consent_provider = 'google' where workspace_id = $1", [guest.workspaceId]);
    expect(await blocked()).toBeNull();
    await pool().query("update public.incidents set status = 'closed', closed_at = now() where id = $1", [incidentId]);
    expect(await load(guest, incidentId)).toMatchObject({ blocked: "state_conflict", questions: { blocked: null } });
  });
});
