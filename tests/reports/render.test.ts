import { describe, expect, it } from "vitest";
import type { ReportData, ReportedProposal, ReportedQuestion } from "@/server/reports/data";
import { renderReport } from "@/server/reports/render";
import { blocksOf } from "./helpers";

const TIME = "2026-12-28T10:00:00.123Z";
/** For texts far beyond what an investigation can give, which take seconds on a busy computer. */
const OVERSIZED_MS = 30_000;
const cite = (label: string, relation: "supports" | "contradicts" = "supports") => ({ evidenceId: label, label, relation });

function data(text = "Some text", { evidence = 1, questions = 0, notices = 0, findings = 1 } = {}): ReportData {
  const labels = Array.from({ length: evidence }, (_, index) => `L${index + 1}`);
  const proposal = (status: ReportedProposal["status"]): ReportedProposal => ({
    id: "a", runId: "r", status, title: text, body: text, payloadHash: "x", createdAt: TIME, expiresAt: TIME,
    incident: { id: "i", number: 1, title: text }, decision: { by: "The owner", at: TIME, reason: text }, ticket: { number: 4, title: text, rewritten: false },
  });
  return {
    incident: {
      id: "i", number: 12, title: text, service: text, severity: "high", status: "open", moves: [], rule: "10 or more errors in 5 minutes",
      openedAt: TIME, resolvedAt: null, closedAt: null, previous: null,
      timeline: { total: 100, items: Array.from({ length: 100 }, (_, index) => ({ seq: 100 - index, kind: "errors_added", details: { errors: 10, fatal: 1 }, by: "OpsPilot", at: TIME })) },
    },
    run: {
      id: "r", status: "completed", partial: notices > 0, createdAt: TIME, finishedAt: TIME,
      notices: Array.from({ length: notices }, () => ({ code: "tool_failed", message: text })),
    },
    findings: Array.from({ length: findings }, (_, index) => ({
      id: String(index), position: index + 1, title: text, component: text, causeCategory: "slow_dependency", qualifier: "plausible", explanation: text,
      nextCheck: text, citations: labels.slice(index * 24, (index + 1) * 24).map((label, place) => cite(label, place % 2 ? "contradicts" : "supports")),
    })),
    evidence: labels.map((label) => ({ label, kind: "log", locator: text, snapshot: text, occurredAt: TIME })),
    proposal: proposal("approved"), earlierProposals: Array.from({ length: notices ? 5 : 0 }, () => proposal("denied")), earlierLeft: 0,
    questions: Array.from({ length: questions }, (_, index): ReportedQuestion => ({
      number: index + 1, askedAt: TIME, status: "completed", question: text, answer: text, partial: false,
      notices: Array.from({ length: notices }, () => ({ code: "limit_reached", message: text })), citations: labels.slice(-12),
    })),
    later: null,
  };
}
const render = (input: ReportData) => renderReport(input, new Date(TIME));

describe("the size of a report", () => {
  // One character that takes five bytes when it is escaped, one of three bytes, and one that makes fences long.
  it.each(["&", "\u6F22", "`"])("stays below 500 KB for the longest texts, made of %j", (char) => {
    const report = render(data(char.repeat(20_000), { evidence: 120, questions: 50, notices: 40, findings: 3 }));
    expect(Buffer.byteLength(report)).toBeLessThan(500_000);
    expect(Buffer.byteLength(report)).toBeGreaterThan(100_000);
    expect(report).toMatch(/Left out, because the report would be too long: L\d+/);
    expect(report).toMatch(/Only the latest \d+ questions are included\. \d+ older ones are left out\./);
    expect(report).toContain("## Timeline");
    blocksOf(report);
  }, OVERSIZED_MS);

  it("leaves nothing out of the longest report that an investigation can give", () => {
    // Three findings with 24 citations each. A saved copy has at most 2,000 characters.
    const report = render(data("x".repeat(2_000), { evidence: 72, findings: 3 }));
    expect(blocksOf(report).blocks).toHaveLength(72);
    expect(report).not.toContain("Left out");
  });

  it("keeps what the findings cite when an answer cites more", () => {
    const input = data("\u6F22".repeat(4_000), { evidence: 40, questions: 1 });
    // The finding cites the last ones, and the answer all of them.
    input.findings[0]!.citations = ["L39", "L40"].map((label) => cite(label));
    input.questions[0]!.citations = input.evidence.map(({ label }) => label);
    const report = render(input);
    for (const label of ["L1", "L39", "L40"]) expect(report).toContain(`### ${label}\n`);
    expect(report).toMatch(/Left out, because the report would be too long: [^\n]*L38\./);
  });
});

describe("the decision", () => {
  type Of = { run?: ReportData["run"]["status"]; proposal: Partial<ReportedProposal> | null; earlier?: Partial<ReportedProposal>[]; left?: number };
  function decided({ run = "completed", proposal, earlier = [], left = 0 }: Of) {
    const input = data("Approved text");
    const made = (change: Partial<ReportedProposal>): ReportedProposal => ({
      ...input.proposal!, ticket: null, ...(!["approved", "denied"].includes(change.status!) && { decision: null }), ...change,
    });
    const report = render({ ...input, run: { ...input.run, status: run }, proposal: proposal && made(proposal), earlierProposals: earlier.map(made), earlierLeft: left });
    return { summary: /^\*\*Decision:\*\* (.*)$/m.exec(report)![1]!, section: /^## Decision\n\n([^]*?)\n\n## /m.exec(report)![1]! };
  }
  const ticket = (number: number) => ({ number, title: "Approved text", rewritten: false });
  const none = "no ticket was created from this proposal.";

  // What the summary says, and how the section begins.
  const own: [string, Of, string, string][] = [
    ["nothing proposed yet", { run: "running", proposal: null }, "This investigation has not proposed a ticket yet.", "This investigation has not proposed a ticket yet."],
    ["nothing proposed yet, and waiting to go on", { run: "queued", proposal: null }, "This investigation has not proposed a ticket yet.", "This investigation has not proposed a ticket yet."],
    ...(["completed", "failed", "cancelled"] as const).map((run): [string, Of, string, string] =>
      [`nothing proposed, ${run}`, { run, proposal: null }, "This investigation proposed no ticket.", "This investigation proposed no ticket."]),
    ["pending", { run: "waiting_approval", proposal: { status: "pending" } }, "Decision pending.", "**Decision pending.** The ticket was proposed on"],
    ["pending before the pause", { run: "running", proposal: { status: "pending" } }, "Decision pending.", "**Decision pending.** The ticket was proposed on"],
    ["approved", { proposal: { status: "approved", ticket: ticket(4) } }, "Approved. Ticket 4 was created.", "**Approved.** The owner decided this on"],
    ["approved, without its ticket", { run: "running", proposal: { status: "approved" } }, "Approved. Its ticket did not exist yet when this report was exported.", "**Approved.** The owner decided this on"],
    ["denied", { proposal: { status: "denied" } }, `Denied. ${none.replace("no", "No")}`, "**Denied.** The owner decided this on"],
    ["denied, and still finishing", { run: "running", proposal: { status: "denied" } }, `Denied. ${none.replace("no", "No")}`, "**Denied.** The owner decided this on"],
    ["expired", { proposal: { status: "expired" } }, `Expired. Nobody decided within 24 hours, so ${none}`, `**Expired.** Nobody decided within 24 hours, so ${none}`],
    ["cancelled", { run: "cancelled", proposal: { status: "cancelled" } }, `Cancelled. The investigation ended before a decision, so ${none}`, `**Cancelled.** The investigation ended before a decision, so ${none}`],
  ];
  const before: [string, Partial<ReportedProposal>[], string][] = [
    ["nothing", [], ""],
    ["a denial", [{ status: "denied" }], ""],
    ["an approval", [{ status: "expired" }, { status: "approved", ticket: ticket(2) }], " An earlier proposal was approved: ticket 2."],
    ["two approvals", [{ status: "approved", ticket: ticket(3) }, { status: "approved", ticket: ticket(2) }], " 2 earlier proposals were approved: tickets 3, 2."],
  ];
  it.each(own.flatMap(([name, of, summary, section]) => before.map(([after, earlier, more]) => ({ name, after, of: { ...of, earlier }, summary: summary + more, section }))))(
    "is the same in the summary and in its section: $name, after $after", ({ of, summary, section }) => {
      const said = decided(of);
      expect(said.summary).toBe(summary);
      expect(said.section.startsWith(section), said.section).toBe(true);
      // Both name the same tickets, and neither denies one that the other names.
      const numbers = (text: string) => [...new Set([...text.matchAll(/(?:ickets?|,) (\d+)/g)].map(([, number]) => number))].toSorted();
      expect(numbers(said.section)).toEqual(numbers(said.summary));
      expect(said.summary + said.section).not.toMatch(/No ticket (was (proposed|created)\.|exists)/);
    });

  it("gives the approved title, and marks what was edited later", () => {
    const of = (change: object) => decided({ proposal: { status: "approved", ticket: { ...ticket(4), ...change } } }).section;
    expect(of({})).toContain("**Ticket 4:** Approved text");
    expect(of({})).not.toContain("edited");
    expect(of({ title: "Something else" })).toMatch(/\*\*Ticket 4:\*\* Approved text\n\n\*\*Title now, edited after the approval:\*\* Something else$/);
    expect(of({ rewritten: true })).toMatch(/\*\*Ticket 4:\*\* Approved text\n\nThe description of this ticket was edited after the approval/);
  });

  it("counts what is left out", () => {
    const earlier = [{ status: "expired" as const }];
    expect(decided({ proposal: null, earlier, left: 0 }).section).not.toContain("left out");
    expect(decided({ proposal: null, earlier, left: 1 }).section).toContain("1 more proposal is left out. None of them was approved.");
    expect(decided({ proposal: null, earlier, left: 7 }).section).toContain("7 more proposals are left out. None of them was approved.");
  });

  it("names every approved proposal, also when their texts would make the report too long", () => {
    const input = data("&".repeat(20_000), { evidence: 120, questions: 50, notices: 40, findings: 3 });
    const denied = input.earlierProposals;
    const approved = Array.from({ length: 100 }, (_, index): ReportedProposal => ({ ...input.proposal!, ticket: { number: 1_000 + index, title: "&".repeat(200), rewritten: true } }));
    const report = render({ ...input, earlierProposals: [...denied, ...approved], earlierLeft: 2 });
    for (const one of approved) expect(report).toMatch(new RegExp(`icket ${one.ticket!.number}\\b`));
    expect(report).toContain(`${denied.length + 2} more proposals are left out. None of them was approved.`);
    expect(Buffer.byteLength(report)).toBeLessThan(500_000);
  }, OVERSIZED_MS);
});

it("numbers do not turn into links to issues", () => expect(render(data())).not.toMatch(/#\d/));

it("percentages are never added", () => expect(render(data())).not.toContain("%"));
