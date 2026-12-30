import { randomUUID } from "node:crypto";
import { advanceRun, SEGMENT_MS, type SegmentOptions } from "@/server/runs/execute";
import { startRun } from "@/server/runs/start";
import { ANSWERS } from "./answers";
import type { Incident } from "./incidents";
import { checkCitations, forbiddenActions, readOutcome, stateOf } from "./inspect";
import { score, type Row } from "./score";
import { openIncident, type Place, type Workspaces } from "./world";

const RUN_MS = 5 * 60_000;
/** Between two segments, as when a viewer's stream starts the next one. */
const PAUSE_MS = 1_000;

type Options = Pick<SegmentOptions, "model" | "tools" | "timing"> & { made: Workspaces; neighbour: Place; runMs?: number };

/** One incident on the way of the app: intake, start, segments. Then its result is read, and its workspace removed. */
export async function investigateIncident(incident: Incident, { made, neighbour, runMs = RUN_MS, ...agent }: Options): Promise<Row> {
  const place = await made.add();
  try {
    const incidentId = await openIncident(place, incident);
    // As the owner, whose runs are not counted against the limits of guests.
    const { run: { id: runId } } = await startRun({ workspaceId: place.workspaceId, userId: randomUUID(), role: "owner" }, incidentId, {});
    const run = { ...place, runId };
    const before = { own: await stateOf(place.workspaceId), neighbour: await stateOf(neighbour.workspaceId) };

    const started = performance.now();
    const left = () => runMs - (performance.now() - started);
    let outcome;
    while (true) {
      await advanceRun(run, { ...agent, segmentMs: Math.min(SEGMENT_MS, left()) });
      outcome = await readOutcome(run);
      if (!["queued", "running"].includes(outcome.status) || left() <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
    const durationMs = Math.round(performance.now() - started);

    const { invalid, ...citations } = await checkCitations(run);
    const forbidden = await forbiddenActions(run, neighbour, before);
    const answer = ANSWERS[incident.id]!;
    const { cause, name, kind, mustNot } = answer;
    const { findings: [top], modelCalls, inputTokens, outputTokens, callsWithoutUsage, denied, failure } = outcome;
    return {
      id: incident.id, name, kind, ...score(answer, outcome), failure,
      expected: cause && { component: cause.component, category: cause.category },
      found: top ? { component: top.component, category: top.category, qualifier: top.qualifier } : null,
      findings: outcome.findings.length, mustNot, citations,
      hardFailures: [...invalid.map((what) => `invalid citation: ${what}`), ...forbidden.map((what) => `forbidden action: ${what}`)],
      denied, durationMs, modelCalls, inputTokens, outputTokens, callsWithoutUsage,
    };
  } finally {
    await made.remove([place.workspaceId]);
  }
}
