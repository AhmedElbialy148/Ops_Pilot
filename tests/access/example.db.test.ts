import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addRecordedExample } from "@/server/auth/guest-seed";
import { pool } from "@/server/db/privileged";
import { SCENARIOS } from "@/server/demo-shop/scenarios";
import { breakShop } from "@/server/demo-shop/shop";
import { RECORDED_EXAMPLE } from "@/server/evidence/recorded";
import { findIncident, incidentEvidence } from "@/server/incidents/incident";
import { overview } from "@/server/incidents/overview";
import { storeBatch } from "@/server/intake/intake";
import { findRun, latestRun } from "@/server/runs/run";
import sample from "../../content/sample-investigation.json";
import { Browser, current, newAddress, newGuest, readSession, removeCreatedGuests, watchSignups, type Guest } from "./helpers";

vi.mock("next/headers", async () => {
  const { current } = await import("./helpers");
  return { cookies: async () => current.browser };
});

beforeEach(() => {
  current.browser = new Browser();
});
afterEach(() => vi.restoreAllMocks());
afterAll(removeCreatedGuests);

const enter = () => newGuest(newAddress(), { example: true });
const incidentsOf = async ({ workspaceId }: Guest) =>
  (await pool().query("select * from public.incidents where workspace_id = $1 order by number", [workspaceId])).rows;

describe("the recorded example of a new guest", () => {
  it("is one closed incident with a finished investigation that says it is recorded", async () => {
    const guest = await enter();
    const [incident, ...others] = await incidentsOf(guest);
    expect(others).toEqual([]);
    expect(incident).toMatchObject({ number: 1, status: "closed", title: expect.stringContaining("Recorded example") });

    const latest = await latestRun(guest.workspaceId, incident.id);
    const run = (await findRun(guest.workspaceId, latest!.id))!;
    expect(run).toMatchObject({
      status: "completed", kind: "initial", partial: false, failure: null, notices: [{ code: RECORDED_EXAMPLE }],
      usage: { modelCalls: sample.run.modelCalls, inputTokens: sample.run.inputTokens, outputTokens: sample.run.outputTokens },
    });
    // Everything in the file is there, under the same labels.
    expect(run.evidence.map(({ label, snapshot }) => [label, snapshot]).sort())
      .toEqual(sample.evidence.map(({ label, snapshot }) => [label, snapshot]).sort());
    expect(run.findings.map(({ title }) => title)).toEqual(sample.findings.map(({ title }) => title));
    for (const [index, { cites }] of sample.findings.entries()) {
      expect(Object.fromEntries(run.findings[index]!.citations.map(({ label, relation }) => [label, relation]))).toEqual(cites);
    }
    const known = new Map(run.evidence.map(({ id, label }) => [id, label]));
    expect(run.toolCalls.map(({ tool, evidenceIds }) => [tool, evidenceIds.map((id) => known.get(id))]))
      .toEqual(sample.toolCalls.map(({ tool, evidence }) => [tool, evidence]));

    const { rows: events } = await pool().query(
      "select seq, type, data from public.run_events where run_id = $1 order by seq", [run.id]);
    expect(events.map(({ seq, type }) => [seq, type])).toEqual(sample.events.map(({ type }, index) => [index + 1, type]));
    expect(events.at(-1).data).toEqual({ status: "completed" });
    expect(events.find(({ type }) => type === "finding").data.id).toBe(run.findings[0]!.id);
    for (const { data } of events) for (const id of data.evidenceIds ?? []) expect(known.has(id)).toBe(true);

    // The screen of the incident has its timeline, logs and changes.
    const about = await findIncident(guest, incident.id);
    expect(about!.timeline.items.map(({ kind, by }) => [kind, by]))
      .toEqual([["status_changed", "A former member"], ["status_changed", "A former member"], ["opened", "OpsPilot"]]);
    const { logs, changes } = await incidentEvidence(guest, incident.id);
    expect(logs.items.length).toBeGreaterThanOrEqual(10);
    expect(changes.items).toHaveLength(sample.changes.length);
  });

  it("costs no run and no request to an AI provider, and is not counted as active", async () => {
    const real = globalThis.fetch;
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      asked.push(new URL(String(input instanceof Request ? input.url : input)).host);
      return real(input, init);
    });
    const guest = await enter();
    expect(new Set(asked)).toEqual(new Set([new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).host]));
    expect(await (await readSession()).json()).toMatchObject({ runsLeft: 3 });
    expect(await overview(guest)).toMatchObject({ total: 1, open: 0, investigating: 0, critical: 0, attention: [] });
  });

  it("does not keep the same service, or any part of the shop, from opening a new incident", async () => {
    const guest = await enter();
    const { rows: [project] } = await pool().query("select id from public.projects where workspace_id = $1", [guest.workspaceId]);
    const [example] = await incidentsOf(guest);
    const errors = (count: number) => Array.from({ length: count }, () =>
      ({ timestamp: new Date().toISOString(), level: "error", service: sample.incident.service, message: "Request failed" }));
    // The errors of the example do not count towards the rule.
    expect((await storeBatch(pool(), project.id, { batchId: randomUUID(), logs: errors(9) })).opened).toEqual([]);
    const { opened } = await storeBatch(pool(), project.id, { batchId: randomUUID(), logs: errors(1) });
    expect(opened).toHaveLength(1);
    for (const { key } of SCENARIOS) expect(await breakShop(guest.workspaceId, key), key).toMatchObject({ opened: true });

    const incidents = await incidentsOf(guest);
    expect(incidents.map(({ number, status }) => [number, status]))
      .toEqual([[1, "closed"], ...[2, 3, 4, 5, 6, 7].map((number) => [number, "open"])]);
    expect(incidents[1]).toMatchObject({ id: opened[0], service: sample.incident.service, previous_incident_id: example.id });
    // And none of its rows changed.
    expect(incidents[0]).toEqual(example);
  });

  it("is added together with the workspace or not at all", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { Client } = await import("pg");
    const query = Client.prototype.query as (...args: unknown[]) => unknown;
    let failed = 0;
    vi.spyOn(Client.prototype, "query").mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (typeof args[0] === "string" && args[0].includes("insert into public.finding_evidence")) {
        failed++;
        return Promise.reject(new Error("The database went away."));
      }
      return query.apply(this, args);
    } as never);
    const signups = watchSignups();
    await expect(enter()).rejects.toThrow("Guest not created: 500");
    expect(failed).toBe(1);
    const { rows } = await pool().query("select 1 from public.audit_events where actor_id = $1", [signups[0]!.userId]);
    expect(rows).toEqual([]);
    expect(current.browser.cookies.size).toBe(0);
  });

  it("is added quickly", async () => {
    const guest = await newGuest();
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const db = await pool().connect();
      try {
        await db.query("begin");
        const start = performance.now();
        await addRecordedExample(db, guest.workspaceId);
        times.push(performance.now() - start);
      } finally {
        await db.query("rollback");
        db.release();
      }
    }
    times.sort((a, b) => a - b);
    console.log(`recorded example: median ${times[10]!.toFixed(1)} ms, slowest ${times.at(-1)!.toFixed(1)} ms`);
    expect(times[10]).toBeLessThan(250);
  });
});

it("is not in the owner's workspace, which starts empty", async () => {
  const userId = randomUUID();
  await pool().query("insert into auth.users (id, aud, role) values ($1, 'authenticated', 'authenticated')", [userId]);
  // As scripts/create-owner.mjs does it.
  const { rows: [{ id: workspaceId }] } = await pool().query("select id from private.create_workspace($1, 'owner')", [userId]);
  try {
    expect(await overview({ workspaceId, userId })).toMatchObject({ total: 0, activity: [] });
  } finally {
    await pool().query("delete from public.workspaces where id = $1", [workspaceId]);
    await pool().query("delete from auth.users where id = $1", [userId]);
  }
});
