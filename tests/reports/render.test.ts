import { describe, expect, it } from "vitest";
import type { ReportData, ReportedProposal, ReportedQuestion } from "@/server/reports/data";
import { renderReport } from "@/server/reports/render";
import { blocksOf } from "./helpers";

const TIME = "2026-12-28T10:00:00.123Z";
const cite = (label: string, relation: "supports" | "contradicts" = "supports") => ({ evidenceId: label, label, relation });

function data(text = "Some text", { evidence = 1, questions = 0, notices = 0, findings = 1 } = {}): ReportData {
  const labels = Array.from({ length: evidence }, (_, index) => `L${index + 1}`);
  const proposal = (status: ReportedProposal["status"]): ReportedProposal => ({
    id: "a", runId: "r", status, title: text, body: text, payloadHash: "x", createdAt: TIME, expiresAt: TIME,
    incident: { id: "i", number: 1, title: text }, decision: { by: "The owner", at: TIME, reason: text }, ticket: { number: 4, title: text },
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
    proposal: proposal("approved"), earlierProposals: Array.from({ length: notices ? 5 : 0 }, () => proposal("denied")),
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
  });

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

it("numbers do not turn into links to issues", () => expect(render(data())).not.toMatch(/#\d/));

it("percentages are never added", () => expect(render(data())).not.toContain("%"));
