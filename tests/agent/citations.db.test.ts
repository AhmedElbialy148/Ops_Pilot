import { MemorySaver } from "@langchain/langgraph";
import { afterAll, beforeAll, expect, it } from "vitest";
import { investigate } from "@/server/agent/investigate";
import { writeAlone } from "@/server/agent/store";
import type { ChatRequest } from "@/server/ai/chat";
import { pool } from "@/server/db/privileged";
import {
  conclude, done, everything, finding, labelOf, newRun, removeWorkspaces, savedFor, scenarioRun, scripted, searches, storingEmit, textOf,
  type TestRun,
} from "./helpers";

let other: { evidence: { id: string; label: string }[]; run: TestRun };

const start = (run: TestRun, model: ReturnType<typeof scripted>["model"]) =>
  investigate({
    workspaceId: run.workspaceId, runId: run.runId, checkpointer: new MemorySaver(), write: writeAlone(run.runId), emit: storingEmit(run.runId), model,
  });

/** An investigation in the same workspace, so that only the investigation keeps the two apart. */
beforeAll(async () => {
  const run = await scenarioRun("payment-service");
  await start(run, scripted(everything, done, () => conclude()).model);
  const { rows } = await pool().query("select id, label from public.evidence where run_id = $1", [run.runId]);
  other = { evidence: rows, run };
});
afterAll(removeWorkspaces);

/** A second incident of the same project, with a run of its own. */
async function neighbour(): Promise<TestRun> {
  const { rows } = await pool().query(
    `insert into public.incidents (workspace_id, project_id, number, service, fingerprint, severity, title, error_threshold, window_minutes, opened_at)
     select workspace_id, project_id, (select max(number) + 1 from public.incidents where workspace_id = $1), 'web', gen_random_uuid()::text, 'high', 'Errors', 10, 5, opened_at
     from public.incidents where id = $2 returning id`,
    [other.run.workspaceId, other.run.incidentId],
  );
  return newRun(other.run.workspaceId, rows[0].id);
}

const cite = (label: string) => () => conclude(finding({ supporting: [label] }));

it.each([
  ["an invented label", () => "L99"],
  ["a label that only another investigation has", () => other.evidence.find((item) => item.label.startsWith("R"))!.label],
  ["the ID of another investigation's evidence", () => other.evidence[0]!.id],
])("drops a finding that cites %s, after one correction, with a warning", async (_, label) => {
  const run = await neighbour();
  const { model, requests } = scripted(
    () => searches({ name: "search_logs", args: {} }, { name: "list_changes", args: {} }), done, cite(label()), cite(label()), cite("L1"));
  const result = await start(run, model);

  // Two for the evidence, one for the findings, one for the correction.
  expect(requests).toHaveLength(4);
  expect(textOf(requests[3]!.messages)).toContain(`These labels do not exist: ${label()}.`);
  const { findings, events, run: stored } = await savedFor(run);
  expect(findings).toEqual([]);
  expect(events.filter((event) => event.type === "finding")).toEqual([]);
  const dropped = expect.objectContaining({ code: "finding_dropped" });
  expect(result.notices).toContainEqual(dropped);
  expect(stored.notices).toContainEqual(dropped);
  expect(events).toContainEqual(expect.objectContaining({ type: "warning", data: dropped }));
});

it("saves a finding that was corrected", async () => {
  const run = await neighbour();
  const log = (request: ChatRequest) => conclude(finding({ supporting: [labelOf(request, "waiting=37")] }));
  const { model, requests } = scripted(everything, done, cite("L99"), log);
  const { notices } = await start(run, model);
  // The fifth is for the ticket.
  expect(requests).toHaveLength(5);
  expect(notices).toEqual([]);
  expect((await savedFor(run)).findings).toHaveLength(1);
});

it("keeps the good finding when another one is dropped", async () => {
  const run = await neighbour();
  const both = (request: ChatRequest) => conclude(
    finding({ title: "Invented", component: "job-queue", supporting: ["L99"] }), finding({ supporting: [labelOf(request, "waiting=37")] }));
  const { model } = scripted(everything, done, both, () => conclude(finding({ title: "Invented", component: "job-queue", supporting: ["L98"] })));
  const { notices } = await start(run, model);
  expect(notices.map((notice) => notice.code)).toEqual(["finding_dropped"]);
  expect((await savedFor(run)).findings).toMatchObject([{ position: 1, title: "The pool is too small" }]);
});

it("is also impossible in the database itself", async () => {
  const run = await neighbour();
  const { model } = scripted(everything, done, (request: ChatRequest) => conclude(finding({ supporting: [labelOf(request, "waiting=37")] })));
  await start(run, model);
  const { rows } = await pool().query("select id, investigation_id from public.findings where run_id = $1", [run.runId]);
  for (const investigation of [run.investigationId, other.run.investigationId]) {
    await expect(pool().query(
      `insert into public.finding_evidence (workspace_id, investigation_id, finding_id, evidence_id, relation) values ($1, $2, $3, $4, 'supports')`,
      [run.workspaceId, investigation, rows[0].id, other.evidence[0]!.id],
    )).rejects.toMatchObject({ code: "23503" });
  }
});
