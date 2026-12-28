import { expect, it } from "vitest";
import { describeDuration, formatDuration, totalTokens } from "@/components/traces/words";
import { traceEntries, type StoredCall, type StoredEvent } from "@/server/traces/entries";

const at = (second: number) => `2026-12-27T10:00:${String(second).padStart(2, "0")}.000Z`;
const event = (second: number, key: string, type: string, data: object = {}): StoredEvent =>
  ({ key, type, data: data as Record<string, unknown>, at: at(second) });
const call = (second: number, callKey: string, attempt: number, status: StoredCall["status"], more: Partial<StoredCall> = {}): StoredCall =>
  ({ callKey, attempt, status, tool: "search_logs", arguments: {}, summary: `${callKey} ${attempt} ${status}`, durationMs: 5, at: at(second), ...more });

it("shows each step and attempt once, in the order of the events", () => {
  const entries = traceEntries([
    event(0, "run_status:running", "run_status", { status: "running" }),
    event(1, "step:1:started", "step_started", { step: "use_tools" }),
    event(2, "tool:1.1:1:started", "tool_started", { tool: "search_logs", attempt: 1 }),
    event(3, "tool:1.1:1:finished", "tool_finished", { tool: "search_logs", attempt: 1, status: "failed", summary: "1.1 1 failed" }),
    event(3, "tool:1.1:2:started", "tool_started", { tool: "search_logs", attempt: 2 }),
    event(4, "tool:1.1:2:finished", "tool_finished", { tool: "search_logs", attempt: 2, status: "ok", summary: "1.1 2 ok" }),
    event(5, "tool:1.2:denied", "tool_denied", { tool: "delete_logs", reason: "1.2 1 denied" }),
    event(6, "step:1:finished", "step_finished", { step: "use_tools", summary: "Found 1 item." }),
    // Saved in another order than they happened.
  ], [call(4, "1.1", 2, "ok"), call(5, "1.2", 1, "denied"), call(3, "1.1", 1, "failed")]);
  expect(entries).toEqual([
    { kind: "status", at: at(0), status: "running", failure: null },
    { kind: "step", at: at(1), step: "use_tools", durationMs: 5_000, summary: "Found 1 item." },
    expect.objectContaining({ kind: "tool", at: at(2), attempt: 1, status: "failed", durationMs: 5, result: "1.1 1 failed" }),
    expect.objectContaining({ kind: "tool", at: at(3), attempt: 2, status: "ok", durationMs: 5, result: "1.1 2 ok" }),
    expect.objectContaining({ kind: "tool", at: at(5), status: "denied", durationMs: null, result: null, reason: "1.2 1 denied" }),
  ]);
});

it("keeps what was cut off, and a denied call whose event was never stored", () => {
  const entries = traceEntries([
    event(1, "step:1:started", "step_started", { step: "use_tools" }),
    event(2, "tool:1.1:1:started", "tool_started", { tool: "search_logs", attempt: 1 }),
    event(9, "run_status:cancelled", "run_status", { status: "cancelled" }),
  ], [call(3, "1.2", 1, "denied")]);
  expect(entries).toEqual([
    { kind: "step", at: at(1), step: "use_tools", durationMs: null, summary: null },
    expect.objectContaining({ kind: "tool", status: null, tool: "search_logs", arguments: null, durationMs: null, result: null }),
    expect.objectContaining({ kind: "tool", status: "denied", at: at(3) }),
    expect.objectContaining({ kind: "status", status: "cancelled" }),
  ]);
});

it("shows a proposal, the decision and the ticket in their order", () => {
  const proposal = (change: object = {}) => ({
    id: "a", runId: "r", status: "approved" as const, title: "Restore the pool", body: "Use ghp_abcdefghijklmnopqrstuvwxyz", payloadHash: "", createdAt: at(1),
    expiresAt: at(50), incident: { id: "i", number: 1, title: "x" }, decision: { by: "The owner", at: at(4), reason: null }, ticket: null, ...change,
  });
  const paused = [
    event(0, "run_status:running", "run_status", { status: "running" }), event(1, "approval", "approval_requested", { id: "a", title: "Restore the pool" }),
    event(2, "run_status:waiting_approval", "run_status", { status: "waiting_approval" }),
  ];
  const pending = proposal({ status: "pending", decision: null });
  expect(traceEntries(paused, [], pending).slice(1)).toEqual([
    { kind: "proposal", at: at(1), title: "Restore the pool", body: "Use [masked]" }, { kind: "status", at: at(2), status: "waiting_approval", failure: null },
  ]);
  const went = [
    ...paused, event(4, "run_status:running:decided", "run_status", { status: "running" }), event(5, "ticket", "ticket_created", { id: "t", number: 7 }),
    event(6, "run_status:completed", "run_status", { status: "completed" }),
  ];
  expect(traceEntries(went, [], proposal()).slice(3)).toEqual([
    { kind: "decision", at: at(4), status: "approved", by: "The owner", reason: null },
    { kind: "status", at: at(4), status: "running", failure: null, again: true }, { kind: "ticket", at: at(5), number: 7 },
    { kind: "status", at: at(6), status: "completed", failure: null },
  ]);
  expect(traceEntries([...paused, event(9, "run_status:completed", "run_status", { status: "completed" })], [], proposal({ status: "expired", decision: null })).slice(3)).toEqual([
    { kind: "decision", at: at(9), status: "expired", by: null, reason: null }, { kind: "status", at: at(9), status: "completed", failure: null },
  ]);
});

it("describes a failure in the words for people, whatever was stored with it", () => {
  const failed = (code: string) => traceEntries(
    [event(1, "run_status:failed", "run_status", { status: "failed", failure: { code, message: "connect ECONNREFUSED 10.0.0.1" } })], []);
  expect(failed("provider_overloaded")).toEqual([
    { kind: "status", at: at(1), status: "failed", failure: "The AI provider is overloaded. Try again in a few minutes." }]);
  expect(failed("new_code")).toEqual([
    { kind: "status", at: at(1), status: "failed", failure: "Something went wrong in OpsPilot. Try again." }]);
});

it("masks every text again, names inside the arguments included", () => {
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz";
  const shown = JSON.stringify(traceEntries([
    event(1, "step:1:started", "step_started", { step: secret }),
    event(2, "step:1:finished", "step_finished", { step: "collect", summary: `summary ${secret}` }),
    event(3, "step:2:started", "step_started", { step: secret }),
    event(4, "tool:1.1:1:started", "tool_started", { tool: secret, attempt: 1 }),
    event(5, "tool:1.2:1:started", "tool_started", { tool: "search_logs", attempt: 1 }),
    event(6, "tool:1.3:denied", "tool_denied", {}),
    event(7, "notice:1", "warning", { message: `notice ${secret}` }),
    event(8, "finding:1", "finding", { title: `title ${secret}` }),
  ], [
    call(5, "1.2", 1, "ok", { arguments: { text: secret, password: "hunter2", [secret]: 1, nested: [{ name: "Cookie", value: "hunter2" }] }, summary: `result ${secret}` }),
    call(6, "1.3", 1, "denied", { tool: secret, summary: `reason ${secret}` }),
  ]));
  expect(shown).not.toContain(secret);
  expect(shown).not.toContain("hunter2");
  for (const kept of ["summary", "result", "reason", "notice", "title"]) expect(shown).toContain(`${kept} [masked]`);
});

it("never shows a missing token count as zero, and labels a total that is too low", () => {
  const usage = { modelCalls: 2, inputTokens: 900, outputTokens: 100, complete: true };
  expect(totalTokens(usage)).toEqual({ total: 1_000, incomplete: false });
  expect(totalTokens({ ...usage, complete: false })).toEqual({ total: 1_000, incomplete: true });
  expect(totalTokens({ ...usage, inputTokens: null, outputTokens: null })).toEqual({ total: null, incomplete: true });
});

it("writes durations", () => {
  expect([0, 999, 1_000, 59_949, 59_950, 185_000].map(formatDuration)).toEqual(["0 ms", "999 ms", "1.0 s", "59.9 s", "1 min 0 s", "3 min 5 s"]);
  expect(describeDuration({ startedAt: null, finishedAt: at(3) })).toBe("Not started");
  expect(describeDuration({ startedAt: at(1), finishedAt: null })).toBe("Not finished");
  expect(describeDuration({ startedAt: at(1), finishedAt: at(3) })).toBe("2.0 s");
});
