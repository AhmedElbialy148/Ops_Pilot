import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TOOLS } from "@/server/agent/tools";
import { ChatError } from "@/server/ai/chat";
import { pool } from "@/server/db/privileged";
import { workbench } from "@/server/evidence/workbench";
import type { ProjectWithKey } from "@/server/projects/projects";
import { advanceRun } from "@/server/runs/execute";
import { removeCreatedGuests, type Guest } from "../access/helpers";
import { conclude, done, finding, savedFor, scripted, searches, type TestRun } from "../agent/helpers";
import { connected, countIn, ingest, makeLogs, projectsOf, readProject } from "../projects/helpers";
import { as, failure, guest, owner, stored, until } from "../runs/helpers";

/** How often the real adapters were used, by whoever. Counted by hand, so the tests of this file run one after another. */
const calls = vi.hoisted(() => ({ chat: 0, embedding: 0 }));
vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));
vi.mock("@/server/ai/chat", async (original) => {
  const real = await original<typeof import("@/server/ai/chat")>();
  return {
    ...real, chatModel() {
      const model = real.chatModel();
      return { ask: (request: Parameters<typeof model.ask>[0]) => (calls.chat++, model.ask(request)) };
    },
  };
});
vi.mock("@/server/ai/embeddings", async (original) => {
  const real = await original<typeof import("@/server/ai/embeddings")>();
  return { ...real, embedQuery: (text: string) => (calls.embedding++, real.embedQuery(text)) };
});

beforeEach(() => void Object.assign(calls, { chat: 0, embedding: 0 }));
afterAll(removeCreatedGuests);

const ON = { aiAllowed: true, aiProvider: "google" };
const OFF = { aiAllowed: false };
const FAST = { attemptMs: 5_000, pausesMs: [1, 1] };
const answer = async (reply: Response) => ({ status: reply.status, body: await reply.json() });
const change = async (me: Guest, id: string, body: object) => answer(await projectsOf(me).change(id, body));
const audits = async (id: string): Promise<{ action: string; actor_id: string }[]> =>
  (await pool().query("select action, actor_id from public.audit_events where subject_id = $1 and action like 'ai_use%' order by id", [id])).rows;
const actions = async (id: string) => (await audits(id)).map(({ action }) => action);
/** As if OpsPilot had used another provider when the owner agreed. */
const agreedToAnother = (id: string) =>
  pool().query("update public.projects set ai_allowed = true, ai_consent_provider = 'another' where id = $1", [id]);

/** An owner with a connected app whose errors have opened an incident. */
async function broken(): Promise<{ me: Guest; app: ProjectWithKey; incidentId: string }> {
  const me = await owner();
  const app = await connected(me);
  expect((await ingest(app.newKey, { batchId: "a", logs: makeLogs(10) })).status).toBe(202);
  const { rows: [incident] } = await pool().query("select id from public.incidents where project_id = $1", [app.id]);
  return { me, app, incidentId: incident.id };
}
const start = async (me: Guest, incidentId: string) => answer(await as(me).start(incidentId));
const refOf = (me: Guest, runId: string) => ({ workspaceId: me.workspaceId, runId });
const saved = (me: Guest, runId: string) => savedFor(refOf(me, runId) as TestRun);

/** An app with AI use on, and an investigation that was finished by the recorded model. */
async function investigatedApp() {
  const { me, app, incidentId } = await broken();
  expect((await change(me, app.id, ON)).status).toBe(200);
  const { body: run } = await start(me, incidentId);
  await advanceRun(refOf(me, run.id));
  expect(["completed", "waiting_approval"]).toContain((await stored(run.id)).status);
  return { me, app, incidentId, investigationId: run.investigationId as string };
}

describe("the owner's consent", () => {
  it("is saved with the provider's name, and lets an investigation run", async () => {
    const { me, app, incidentId } = await broken();
    expect(await change(me, app.id, ON)).toMatchObject({ status: 200, body: { aiAllowed: true, aiAskAgain: false } });
    expect(await audits(app.id)).toEqual([{ action: "ai_use_on:google", actor_id: me.userId }]);
    expect(await workbench({ ...me, role: "owner", runsUsed: 0 }, incidentId)).toMatchObject({ blocked: null, questions: { blocked: null } });
    const { status, body: run } = await start(me, incidentId);
    expect(status).toBe(202);
    await advanceRun(refOf(me, run.id));
    // Both adapters are really watched, which the tests below rely on.
    expect(calls).toMatchObject({ chat: expect.any(Number), embedding: 1 });
    expect(calls.chat).toBeGreaterThan(2);
  });

  it("is recorded only when it changes, and not as a change of the settings", async () => {
    const { me, app } = await broken();
    await change(me, app.id, OFF);
    expect(await actions(app.id)).toEqual([]);
    // Pressed twice.
    expect(await Promise.all([change(me, app.id, ON), change(me, app.id, ON)])).toMatchObject([{ status: 200 }, { status: 200 }]);
    expect(await actions(app.id)).toEqual(["ai_use_on:google"]);
    expect(await Promise.all([change(me, app.id, OFF), change(me, app.id, OFF)])).toMatchObject([{ status: 200 }, { status: 200 }]);
    expect(await actions(app.id)).toEqual(["ai_use_on:google", "ai_use_off"]);
    const { rows } = await pool().query("select ai_allowed, ai_consent_provider from public.projects where id = $1", [app.id]);
    expect(rows).toEqual([{ ai_allowed: false, ai_consent_provider: null }]);
    expect(await pool().query("select 1 from public.audit_events where subject_id = $1 and action = 'project_changed'", [app.id])).toMatchObject({ rowCount: 0 });
  });

  it("does not count for an outdated notice, or without saying which one was read", async () => {
    const { me, app } = await broken();
    expect(await change(me, app.id, { aiAllowed: true, aiProvider: "another" })).toMatchObject({ status: 409, body: { code: "state_conflict" } });
    // Nothing else of the same request is saved either.
    expect((await change(me, app.id, { aiAllowed: true, aiProvider: "another", name: "Renamed" })).status).toBe(409);
    for (const body of [{ aiAllowed: true }, { aiProvider: "google" }, { ...OFF, aiProvider: "google" }, { ...ON, aiAllowed: "yes" }, { ...ON, aiAllowed: null }]) {
      expect((await change(me, app.id, body)).status, JSON.stringify(body)).toBe(422);
    }
    expect(await readProject(me, app.id)).toMatchObject({ name: app.name, aiAllowed: false });
    expect(await actions(app.id)).toEqual([]);
  });

  it("can be given only by the project's owner, and has no meaning for the demo shop", async () => {
    const { me, app } = await broken();
    expect((await change(await guest(), app.id, ON)).status).toBe(403);
    expect((await change(await owner(), app.id, ON)).status).toBe(404);
    expect((await projectsOf(me).change(app.id, ON, { origin: "https://evil.example" })).status).toBe(403);
    const { rows: [demo] } = await pool().query("select id from public.projects where workspace_id = $1 and kind = 'demo'", [me.workspaceId]);
    for (const body of [ON, OFF]) expect((await change(me, demo.id, body)).status).toBe(403);
    expect(await actions(app.id)).toEqual([]);
    expect((await start(me, await failure(me))).status).toBe(202);
  });
});

describe("with AI use off", () => {
  it("a start and a question are refused, and neither adapter is called", async () => {
    const { me, app, incidentId, investigationId } = await investigatedApp();
    await pool().query("update public.runs set status = 'completed', finished_at = now() where workspace_id = $1", [me.workspaceId]);
    expect((await change(me, app.id, OFF)).body).toMatchObject({ aiAllowed: false, aiAskAgain: false });
    const runs = await countIn("runs", "workspace_id", me.workspaceId);
    const scheduled = as(me).scheduled().length;
    Object.assign(calls, { chat: 0, embedding: 0 });

    const refused = { status: 403, body: { code: "ai_not_allowed", detail: "AI use is off for this project. You can turn it on under Integrations." } };
    expect(await start(me, incidentId)).toMatchObject(refused);
    expect(await answer(await as(me).ask(investigationId, "When did the errors start?"))).toMatchObject(refused);
    expect(await countIn("runs", "workspace_id", me.workspaceId)).toBe(runs);
    expect(as(me).scheduled()).toHaveLength(scheduled);
    expect(await workbench({ ...me, role: "owner", runsUsed: 0 }, incidentId)).toMatchObject({ blocked: "ai_not_allowed", questions: { blocked: "ai_not_allowed" } });
    // Detection does not need it.
    expect((await ingest(app.newKey, { batchId: "b", logs: makeLogs(10, { service: "other" }) })).status).toBe(202);
    expect(await countIn("incidents", "project_id", app.id)).toBe(2);
    expect(calls).toEqual({ chat: 0, embedding: 0 });
  });

  it("a run that had not begun ends without calling either", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { me, app, incidentId } = await broken();
    await change(me, app.id, ON);
    const { body: run } = await start(me, incidentId);
    await change(me, app.id, OFF);
    await advanceRun(refOf(me, run.id));
    expect(await stored(run.id)).toMatchObject({ status: "failed", failure: "ai_not_allowed" });
    expect(calls).toEqual({ chat: 0, embedding: 0 });
  });

  it("a start that waits while it is turned off is refused", async () => {
    const { me, app, incidentId } = await broken();
    await change(me, app.id, ON);
    const db = await pool().connect();
    try {
      await db.query("begin");
      await db.query("select private.lock_project($1)", [app.id]);
      const { rows: [{ pid }] } = await db.query("select pg_backend_pid() as pid");
      await db.query("update public.projects set ai_allowed = false, ai_consent_provider = null where id = $1", [app.id]);
      const reply = start(me, incidentId);
      await until(async () =>
        (await pool().query("select 1 from pg_stat_activity where $1 = any (pg_blocking_pids(pid))", [pid])).rowCount! > 0);
      await db.query("commit");
      expect(await reply).toMatchObject({ status: 403, body: { code: "ai_not_allowed" } });
    } finally {
      db.release();
    }
    expect(await countIn("runs", "workspace_id", me.workspaceId)).toBe(0);
  });
});

describe("turning AI use off during a run", () => {
  /** Starts a run whose scripted model or tools turn AI use off. */
  async function running() {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { me, app, incidentId } = await broken();
    await change(me, app.id, ON);
    const { body: run } = await start(me, incidentId);
    const turnOff = async () => expect((await change(me, app.id, OFF)).status).toBe(200);
    return { me, ref: refOf(me, run.id), turnOff };
  }

  it("stops it before the next request, and keeps the evidence", async () => {
    const { me, ref, turnOff } = await running();
    const { model, requests } = scripted(() => searches({ name: "search_logs", args: {} }), async () => {
      await turnOff();
      return done();
    }, () => conclude(finding()));
    await advanceRun(ref, { model });
    // The request during which it was turned off was the last one.
    expect(requests).toHaveLength(2);
    expect(await stored(ref.runId)).toMatchObject({ status: "failed", failure: "ai_not_allowed" });
    const { evidence, calls: tools, findings } = await saved(me, ref.runId);
    expect(evidence).toHaveLength(10);
    expect(tools).toMatchObject([{ tool: "search_logs", status: "ok", items: 10 }]);
    expect(findings).toEqual([]);
  });

  it("also stops the repeat of a request that failed", async () => {
    const { ref, turnOff } = await running();
    const { model, requests } = scripted(async () => {
      await turnOff();
      return new ChatError("overloaded");
    }, done);
    await advanceRun(ref, { model, timing: FAST });
    expect(requests).toHaveLength(1);
    expect(await stored(ref.runId)).toMatchObject({ status: "failed", failure: "ai_not_allowed" });
  });

  it("also stops the searches that a step has left, before one is compared by meaning", async () => {
    const { me, ref, turnOff } = await running();
    const { model } = scripted(() => searches({ name: "search_logs", args: {} }, { name: "search_runbooks", args: { query: "connection pool" } }));
    const tools = {
      ...TOOLS, search_logs: { ...TOOLS.search_logs, run: async (...input: Parameters<typeof TOOLS.search_logs.run>) => {
        const found = await TOOLS.search_logs.run(...input);
        await turnOff();
        return found;
      } },
    };
    await advanceRun(ref, { model, tools });
    expect(calls.embedding).toBe(0);
    expect(await stored(ref.runId)).toMatchObject({ status: "failed", failure: "ai_not_allowed" });
    expect((await saved(me, ref.runId)).evidence).toHaveLength(10);
  });
});

describe("consent to another provider", () => {
  it("counts as off for a start, a question and the screens, until the owner agrees again", async () => {
    const { me, app, incidentId, investigationId } = await investigatedApp();
    await pool().query("update public.runs set status = 'completed', finished_at = now() where workspace_id = $1", [me.workspaceId]);
    await agreedToAnother(app.id);
    Object.assign(calls, { chat: 0, embedding: 0 });
    expect(await readProject(me, app.id)).toMatchObject({ aiAllowed: false, aiAskAgain: true });
    expect(await workbench({ ...me, role: "owner", runsUsed: 0 }, incidentId)).toMatchObject({ blocked: "ai_not_allowed", questions: { blocked: "ai_not_allowed" } });
    expect(await start(me, incidentId)).toMatchObject({ status: 403, body: { code: "ai_not_allowed" } });
    expect(await answer(await as(me).ask(investigationId, "When did the errors start?"))).toMatchObject({ status: 403, body: { code: "ai_not_allowed" } });
    expect(calls).toEqual({ chat: 0, embedding: 0 });

    expect((await change(me, app.id, ON)).body).toMatchObject({ aiAllowed: true, aiAskAgain: false });
    expect(await actions(app.id)).toEqual(["ai_use_on:google", "ai_use_on:google"]);
    expect((await start(me, incidentId)).status).toBe(202);
  });

  it("stops a run that has started", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { me, app, incidentId } = await broken();
    await change(me, app.id, ON);
    const { body: run } = await start(me, incidentId);
    await agreedToAnother(app.id);
    await advanceRun(refOf(me, run.id));
    expect(await stored(run.id)).toMatchObject({ status: "failed", failure: "ai_not_allowed" });
    expect(calls).toEqual({ chat: 0, embedding: 0 });
  });
});
