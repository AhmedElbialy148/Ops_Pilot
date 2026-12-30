import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TOOL_NAMES, TOOLS, type ToolName, type ToolScope } from "@/server/agent/tools";
import { pool } from "@/server/db/privileged";
import { advanceRun } from "@/server/runs/execute";
import { removeCreatedGuests, type Guest } from "../access/helpers";
import { answer, conclude, done, finding, scripted, searches, textOf } from "../agent/helpers";
import { connected, ingest, projectsOf } from "../projects/helpers";
import { as, asked, owner } from "../runs/helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

// Two apps of one owner, with the same service names. Everything that belongs to one of them says so.
type App = { mark: string; id: string; incidentId: string; scope: ToolScope };
const SERVICE = "web";
const QUERY: Record<ToolName, object> = {
  search_logs: {}, list_changes: {}, find_earlier_incidents: {},
  search_runbooks: { query: "connection pool" },
};
/** Those that read a project. Runbooks belong to the workspace, or to everyone. */
const OF_PROJECT = ["search_logs", "list_changes", "find_earlier_incidents"] as const;

let me: Guest;
let apps: [App, App];

beforeAll(async () => {
  me = await owner();
  apps = [await failing("alpha", 1), await failing("bravo", 7)];
});

/** An app with a closed incident, whose cause was found, and an open one in the same service. */
async function failing(mark: string, extra: number): Promise<App> {
  const app = await connected(me, { name: mark });
  const reply = await projectsOf(me).change(app.id, { aiAllowed: true, aiProvider: "google" });
  expect(reply.status).toBe(200);
  const timestamp = new Date().toISOString();
  const log = (n: number, service: string, level: string) => ({ timestamp, level, service, message: `${mark} log ${n}`, attributes: { of: mark } });
  const { rows: [earlier] } = await pool().query(
    `insert into public.incidents (workspace_id, project_id, number, service, fingerprint, severity, title, error_threshold, window_minutes, status, opened_at, closed_at)
     values ($1, $2, $3, $4, 'earlier', 'high', $5, 10, 5, 'closed', now() - interval '2 days', now() - interval '1 day') returning id`,
    [me.workspaceId, app.id, 100 + extra, SERVICE, `${mark} incident`]);
  await pool().query(
    `with v as (insert into public.investigations (workspace_id, incident_id) values ($1, $2) returning id),
          r as (insert into public.runs (workspace_id, investigation_id, kind, status, finished_at) select $1, id, 'initial', 'completed', now() from v returning id, investigation_id)
     insert into public.findings (workspace_id, investigation_id, run_id, position, title, component, cause_category, qualifier, explanation, next_check)
     select $1, investigation_id, id, 1, $3, 'web', 'slow_dependency', 'weak', $3, $3 from r`, [me.workspaceId, earlier.id, `${mark} cause`]);
  expect((await ingest(app.newKey, {
    batchId: "changes", changes: [SERVICE, `${mark}-changed`].map((service) => ({ timestamp, service, kind: "deploy", reference: `${mark}-1`, summary: `${mark} change` })),
  }, "changes")).status).toBe(202);
  expect((await ingest(app.newKey, {
    batchId: "logs", logs: [
      ...Array.from({ length: 10 + extra }, (_, n) => log(n, SERVICE, "error")), log(99, `${mark}-only`, "info"),
    ],
  })).status).toBe(202);
  const { rows: [incident] } = await pool().query(
    "select id, opened_at from public.incidents where project_id = $1 and status = 'open'", [app.id]);
  return {
    mark, id: app.id, incidentId: incident.id,
    scope: { workspaceId: me.workspaceId, projectId: app.id, incidentId: incident.id, openedAt: incident.opened_at },
  };
}

const both = (): [App, App][] => [[apps[0], apps[1]], [apps[1], apps[0]]];
const run = (tool: ToolName, scope: ToolScope, input: object) => TOOLS[tool].run(scope, input as never);

describe("two projects of one workspace with the same service", () => {
  it.each(OF_PROJECT)("%s returns only what belongs to its own", async (tool) => {
    for (const [mine, other] of both()) {
      const inputs = [{}, { service: SERVICE }, { service: `${other.mark}-only` }, ...(tool === "search_logs" ? [{ text: other.mark }, { minimum_level: "error" }] : [])];
      for (const input of inputs) {
        const { items } = await run(tool, mine.scope, input);
        expect(JSON.stringify(items), JSON.stringify(input)).not.toContain(other.mark);
      }
      for (const input of [{}, { service: SERVICE }]) {
        const { items } = await run(tool, mine.scope, input);
        expect(items.length).toBeGreaterThan(0);
        for (const item of items) expect(JSON.stringify(item)).toContain(mine.mark);
      }
    }
  });

  it("search_runbooks returns only documents", async () => {
    for (const [mine] of both()) {
      const { items } = await run("search_runbooks", mine.scope, { query: "alpha bravo connection pool" });
      expect(items.length).toBeGreaterThan(0);
      expect(items.every(({ kind }) => kind === "passage")).toBe(true);
      expect(JSON.stringify(items)).not.toMatch(/alpha|bravo/);
    }
  });

  it("covers every tool", () => expect([...OF_PROJECT, "search_runbooks"].sort()).toEqual([...TOOL_NAMES].sort()));

  it("an investigation and a question are told nothing of the other", async () => {
    for (const [mine, other] of both()) {
      const reply = await as(me).start(mine.incidentId);
      expect(reply.status).toBe(202);
      const { id, investigationId } = await reply.json();
      const everything = () => searches(...TOOL_NAMES.map((name) => ({ name, args: QUERY[name] })));
      // Weak, so that no ticket is proposed and the run ends.
      const first = scripted(everything, done, () => conclude(finding({ title: `${mine.mark} finding`, component: SERVICE, qualifier: "weak" })));
      await advanceRun({ workspaceId: me.workspaceId, runId: id }, { model: first.model });
      const question = await asked(me, investigationId, "What else failed?");
      const second = scripted(everything, done, () => answer("Nothing else.", "L1"));
      await advanceRun({ workspaceId: me.workspaceId, runId: question.id }, { model: second.model });

      // The first request holds only what the run starts from: the incident, and the services with their counts.
      const begin = textOf(first.requests[0]!.messages);
      expect(begin).toContain(`${mine.mark}-only`);
      expect(begin).toContain(`${mine.mark}-changed`);
      const errors = mine.mark === "alpha" ? 11 : 17;
      expect(begin).toContain(`"logs":${errors},"errors":${errors}`);
      expect(first.requests).toHaveLength(3);
      expect(second.requests).toHaveLength(3);
      const sent = JSON.stringify([...first.requests, ...second.requests].map(({ messages, output, tools }) => [textOf(messages), output, tools]));
      expect(sent).toContain(`${mine.mark} cause`);
      expect(sent).not.toContain(other.mark);
      const { rows } = await pool().query("select source, snapshot, locator from public.evidence where investigation_id = $1", [investigationId]);
      expect(rows.length).toBeGreaterThan(10);
      expect(JSON.stringify(rows)).not.toContain(other.mark);
      const { rows: statuses } = await pool().query("select status from public.runs where investigation_id = $1", [investigationId]);
      expect(statuses).toEqual([{ status: "completed" }, { status: "completed" }]);
    }
  });
});
