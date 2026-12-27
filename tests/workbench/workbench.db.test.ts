import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { accessOf } from "@/server/auth/session";
import { pool } from "@/server/db/privileged";
import { workbench } from "@/server/evidence/workbench";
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
      run: null, blocked: null, runsLeft: 3, demo: true, exampleId: await exampleOf(guest),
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
    await pool().query("update public.projects set ai_allowed = true where workspace_id = $1", [guest.workspaceId]);
    expect(await blocked()).toBeNull();
    await pool().query("update public.incidents set status = 'closed', closed_at = now() where id = $1", [incidentId]);
    expect(await load(guest, incidentId)).toMatchObject({ blocked: "state_conflict", questions: { blocked: null } });
  });
});
