import { describe, expect, it } from "vitest";
import { mergeEvents, readProgress } from "@/components/investigation/progress";
import sample from "../../content/sample-investigation.json";

let seq = 0;
const event = (type: string, data: Record<string, unknown>) => ({ seq: ++seq, type, data });
const step = (name: string, state = "started") => event(`step_${state}`, { step: name, summary: `Summary of ${name}.` });
const status = (name: string) => event("run_status", { status: name });
const search = (state: "started" | "finished", attempt: number, more = {}) => event(`tool_${state}`, { tool: "search_logs", attempt, ...more });
const states = (...events: ReturnType<typeof event>[]) => readProgress(events).stages.map(({ state }) => state);

describe("the stages", () => {
  it("wait until the first step, and follow the last step that started", () => {
    expect(states()).toEqual(["waiting", "waiting", "waiting", "waiting", "waiting"]);
    expect(states(status("running"))).toEqual(["waiting", "waiting", "waiting", "waiting", "waiting"]);
    expect(states(status("running"), step("collect"), step("collect", "finished"), step("use_tools")))
      .toEqual(["running", "waiting", "waiting", "waiting", "waiting"]);
    expect(states(status("running"), step("collect"), step("analyse"), step("validate_citations")))
      .toEqual(["done", "done", "running", "waiting", "waiting"]);
    // Findings that were sent back are analysed again.
    expect(states(status("running"), step("validate_citations"), step("analyse"))).toEqual(["done", "running", "waiting", "waiting", "waiting"]);
  });

  it("are done only when the run says so, and stop where a run was ended", () => {
    const all = [status("running"), step("collect"), step("analyse"), step("validate_citations"), step("finish"), step("finish", "finished")];
    // Nothing was proposed, so there was nothing to approve.
    expect(states(...all)).toEqual(["done", "done", "done", "skipped", "running"]);
    expect(states(...all, status("completed"))).toEqual(["done", "done", "done", "skipped", "done"]);
    for (const end of ["failed", "cancelled"]) {
      expect(states(step("collect"), step("analyse"), status(end))).toEqual(["done", "stopped", "waiting", "waiting", "waiting"]);
    }
  });

  it("show that a person has to decide, and what followed", () => {
    const proposed = [
      status("running"), step("collect"), step("analyse"), step("validate_citations"), step("propose_ticket"),
      event("approval_requested", { id: "1", title: "Restore the pool" }), step("propose_ticket", "finished"),
    ];
    expect(states(...proposed)).toEqual(["done", "done", "done", "running", "waiting"]);
    const waiting = [...proposed, status("waiting_approval")];
    expect(states(...waiting)).toEqual(["done", "done", "done", "decision", "waiting"]);
    expect(readProgress(waiting)).toMatchObject({ status: "waiting_approval", resumed: false, ticket: null });
    expect(readProgress(waiting).activity.at(-1)).toMatchObject({ text: "Proposed a ticket: Restore the pool", state: "ok" });

    const decided = [...waiting, status("running")];
    expect(states(...decided)).toEqual(["done", "done", "done", "running", "waiting"]);
    expect(readProgress(decided)).toMatchObject({ status: "running", resumed: true });
    const created = [...decided, step("create_ticket"), event("ticket_created", { id: "2", number: 4 }), step("finish"), status("completed")];
    expect(states(...created)).toEqual(["done", "done", "done", "done", "done"]);
    expect(readProgress(created)).toMatchObject({ resumed: true, ticket: 4 });
    expect(readProgress(created).activity.at(-1)).toMatchObject({ text: "Created ticket #4" });
    // Nobody decided in time.
    expect(states(...waiting, status("completed"))).toEqual(["done", "done", "done", "stopped", "skipped"]);
    expect(states(...waiting, status("cancelled"))).toEqual(["done", "done", "done", "stopped", "waiting"]);
  });
});

it("shows a question with a stage of its own", () => {
  const { stages, activity } = readProgress([status("running"), step("collect"), step("answer"), step("answer", "finished")], "follow_up");
  expect(stages).toEqual([
    { name: "Collect evidence", state: "done" }, { name: "Answer", state: "running" }, { name: "Check citations", state: "waiting" },
    { name: "Finish", state: "waiting" },
  ]);
  expect(activity).toMatchObject([{ text: "Summary of answer.", state: "ok" }]);
});

describe("the activity", () => {
  it("shows a failed search, the second try and its result", () => {
    const events = [search("started", 1)];
    expect(readProgress(events).activity).toMatchObject([{ text: "Searching the logs", state: "running" }]);
    events.push(search("finished", 1, { status: "failed", durationMs: 3, summary: "The search failed. Continue without it." }), search("started", 2));
    expect(readProgress(events).activity).toMatchObject([
      { text: "The log search failed", state: "failed", durationMs: 3 }, { text: "Searching the logs, second try", state: "running" },
    ]);
    events.push(search("finished", 2, { status: "ok", durationMs: 8, summary: "40 logs, and there are more. Search again with a service." }));
    expect(readProgress(events).activity.at(-1)).toMatchObject({ text: "Searched the logs, second try: 40 logs, and there are more", state: "ok" });
  });

  it("stops what was running when the run ended, and shows refused requests", () => {
    const events = [event("tool_denied", { tool: "close_incident", reason: "Refused: there is no such tool." }), search("started", 1), status("cancelled")];
    expect(readProgress(events).activity).toMatchObject([
      { text: "Refused: there is no such tool. (close_incident)", state: "refused" }, { text: "Searching the logs", state: "stopped" },
    ]);
  });

  it("ignores events that it does not know, and has words for every step of a real run", () => {
    expect(readProgress([event("ticket_moved", { id: "1" })])).toEqual(readProgress([]));
    const real = readProgress(sample.events.map(({ type, data }, index) => ({ seq: index + 1, type, data })));
    expect(real.status).toBe("completed");
    expect(real.activity).toHaveLength(sample.toolCalls.length + 2);
    expect(JSON.stringify(real.activity)).not.toMatch(/_|undefined/);
  });
});

it("merges stored and live events by number, once each and in order", () => {
  const list = [step("collect"), step("collect", "finished"), step("analyse")];
  expect(mergeEvents([list[0]!, list[1]!], [list[2]!, list[0]!, list[1]!])).toEqual(list);
});
