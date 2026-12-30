import "server-only";
import { describeEvent, SEVERITY, STATUS } from "@/components/incidents/words";
import { describeCause, describeNotice, EVIDENCE_KIND, isCauseKnown, NOT_KNOWN, QUALIFIER, RUN_STATUS } from "@/components/investigation/words";
import type { Notice } from "@/server/agent/events";
import { citedIn, QUALIFIERS } from "@/server/agent/findings";
import { RECORDED_EXAMPLE } from "@/server/evidence/recorded";
import type { Finding } from "@/server/runs/run";
import { namedIn, type ReportData, type ReportedProposal, type ReportedQuestion } from "./data";
import { inline, paragraphs, quoted } from "./markdown";

// Every text that is not written in this file goes through inline(), paragraphs() or quoted(). Numbers are written without
// "#", because GitHub would link them to its own issues. The same data must always give the same text.

const MAX_TITLE = 300;
const MAX_LOCATOR = 200;
/** Longer than any copy that the agent saves. */
const MAX_SNIPPET = 4_000;
const MAX_TEXT = 2_000;
const MAX_REASON = 600;
const MAX_NOTICES = 20;
/** Bytes. Together with the limits above, a report stays below 500 KB. */
const EVIDENCE_BYTES = 170_000;
const QUESTION_BYTES = 80_000;
const EARLIER_BYTES = 40_000;

const at = (iso: string) => `${iso.slice(0, 19).replace("T", " ")} UTC`;
const list = (items: string[]) => items.map((item) => `- ${item}`).join("\n");
/** "Likely", unless every finding is weak. */
const chance = (findings: Finding[]) => (isCauseKnown(findings) ? "Likely" : "Possible");
const has = (notices: Notice[], code: string) => notices.some((notice) => notice.code === code);

/** Those that mean that something was not looked at. */
const MISSING: string[] = ["tool_failed", "limit_reached", "collecting_ended", "evidence_left_out", "nothing_searched"] satisfies Notice["code"][];

export function renderReport(data: ReportData, exportedAt: Date): string {
  const { incident } = data;
  const parts = [
    `# Incident ${incident.number}: ${inline(incident.title, MAX_TITLE)}`,
    "This report comes from OpsPilot. OpsPilot watches the logs of apps, opens an incident when too many errors arrive, and has an AI model look for the cause.",
    facts(data),
    "## Summary", ...summary(data),
    `## ${chance(data.findings)} ${data.findings.length === 1 ? "cause" : "causes, the most likely first"}`,
    ...data.findings.flatMap((finding) => describeFinding(finding, data)),
    "## Evidence", ...evidence(data),
    "## What remains uncertain", list(uncertain(data)),
    "## Decision", ...decision(data),
    "## Questions and answers", ...questions(data.questions),
    "## Timeline", ...timeline(data),
    "## About this report", about(data, exportedAt),
  ];
  return `${parts.join("\n\n")}\n`;
}

function facts({ incident, run }: ReportData): string {
  const { service, severity, status, rule, openedAt, resolvedAt, closedAt, previous } = incident;
  return list([
    `**Service:** ${inline(service, MAX_TITLE)}`,
    `**Severity:** ${SEVERITY[severity].label}`,
    `**Status:** ${STATUS[status].label}`,
    `**Rule broken:** ${rule}`,
    `**Opened:** ${at(openedAt)}`,
    ...(resolvedAt ? [`**Resolved:** ${at(resolvedAt)}`] : []),
    ...(closedAt ? [`**Closed:** ${at(closedAt)}`] : []),
    ...(previous ? [`**Same failure before:** Incident ${previous.number}`] : []),
    `**Investigation:** ${RUN_STATUS[run.status].label}. Started ${at(run.createdAt)}${run.finishedAt ? `, ended ${at(run.finishedAt)}` : ""}`,
  ]);
}

function summary(data: ReportData): string[] {
  const { run, later, findings } = data;
  const first = findings[0]!;
  const missing = run.notices.filter(({ code }) => MISSING.includes(code));
  return [
    ...(has(run.notices, RECORDED_EXAMPLE) ? ["**This is the recorded example that every demo starts with. The failure is made up.**"] : []),
    ...(run.partial ? ["**Some evidence is missing.** What is below is based on what was found.", ...noticeList(missing)] : []),
    ...(later ? [describeLater(later, run.createdAt)] : []),
    ...(isCauseKnown(findings) ? [] : [`**${NOT_KNOWN}** What follows is only a possibility, and how to check it.`]),
    `**${chance(findings)} cause (${QUALIFIER[first.qualifier].label.toLowerCase()}):** ${inline(first.title, MAX_TITLE)}`,
    paragraphs(first.explanation, MAX_TEXT),
    `**Check next:** ${inline(first.nextCheck, MAX_TEXT)}`,
    `**Decision:** ${shortDecision(data)}`,
  ];
}

// The summary and the section "Decision" both use these. Each is about one proposal only, because an earlier one can have a ticket.
const LABEL = { pending: "Decision pending", approved: "Approved", denied: "Denied", expired: "Expired", cancelled: "Cancelled" };
const OUTCOME = {
  denied: "No ticket was created from this proposal.",
  expired: "Nobody decided within 24 hours, so no ticket was created from this proposal.",
  cancelled: "The investigation ended before a decision, so no ticket was created from this proposal.",
};
const NO_TICKET_YET = "Its ticket did not exist yet when this report was exported.";
const noProposal = ({ status }: ReportData["run"]) =>
  status === "queued" || status === "running" ? "This investigation has not proposed a ticket yet." : "This investigation proposed no ticket.";

function shortDecision({ run, proposal, earlierProposals }: ReportData): string {
  const approved = earlierProposals.filter(({ status }) => status === "approved");
  const tickets = approved.flatMap(({ ticket }) => (ticket ? [ticket.number] : []));
  const earlier = `${approved.length === 1 ? "An earlier proposal was" : `${approved.length} earlier proposals were`} approved`;
  const created = tickets.length ? `: ticket${tickets.length === 1 ? "" : "s"} ${tickets.join(", ")}` : "";
  return `${proposal ? describeStatus(proposal) : noProposal(run)}${approved.length ? ` ${earlier}${created}.` : ""}`;
}

const describeStatus = ({ status, ticket }: ReportedProposal) =>
  status === "pending" ? `${LABEL.pending}.`
    : status !== "approved" ? `${LABEL[status]}. ${OUTCOME[status]}`
    : `${LABEL.approved}. ${ticket ? `Ticket ${ticket.number} was created.` : NO_TICKET_YET}`;

/** The latest investigation has no findings, so the report is about an earlier one. */
function describeLater({ status, partial, notices, createdAt }: NonNullable<ReportData["later"]>, reportedAt: string): string {
  const what = status === "failed" ? "failed before it found a cause"
    : status === "cancelled" ? "was cancelled before it found a cause"
    : status !== "completed" ? "has not found a cause yet"
    // Without a search, "no cause was found" would sound as if something had been looked at.
    : has(notices, "nothing_searched") ? "could not search anything, so it says nothing about the cause"
    : `found no cause${partial ? ", but some evidence was missing" : ""}`;
  return `**A later investigation, started on ${at(createdAt)}, ${what}.** This report is about the one that started on ${at(reportedAt)}.`;
}

const noticeText = ({ message }: Notice) => inline(describeNotice(message), MAX_TITLE);
const noticeList = (notices: Notice[]) => (notices.length ? [list(notices.slice(0, MAX_NOTICES).map(noticeText))] : []);

type Item = ReportData["evidence"][number];
const source = ({ kind, locator, occurredAt }: Item) =>
  `${EVIDENCE_KIND[kind]}, ${inline(locator, MAX_LOCATOR)}${occurredAt ? `, ${at(occurredAt)}` : ""}`;

function describeFinding(finding: Finding, { findings, evidence: items }: ReportData): string[] {
  const { position, title, component, causeCategory, qualifier, explanation, nextCheck, citations } = finding;
  const cited = (relation: "supports" | "contradicts") => {
    const labels = citations.filter((one) => one.relation === relation).map(({ label }) => label);
    const found = items.filter(({ label }) => labels.includes(label));
    return found.length ? list(found.map((item) => `${item.label}: ${source(item)}`)) : "None found.";
  };
  return [
    `### ${findings.length === 1 ? "" : `${position}. `}${inline(title, MAX_TITLE)}`,
    list([
      `**Component:** ${inline(component, MAX_TITLE)}`,
      `**Kind of cause:** ${inline(describeCause(causeCategory), MAX_TITLE)}`,
      `**Support:** ${QUALIFIER[qualifier].label}. ${QUALIFIERS[qualifier]}`,
    ]),
    paragraphs(explanation, MAX_TEXT),
    "**Supporting evidence**", cited("supports"),
    "**Contradicting evidence**", cited("contradicts"),
    "**Check next**", paragraphs(nextCheck, MAX_TEXT),
  ];
}

/** As many of the entries as fit, the first ones first. Says which ones do. */
function fitting<T>(entries: { key: T; text: string }[], bytes: number): Set<T> {
  const chosen = new Set<T>();
  let left = bytes;
  for (const { key, text } of entries) {
    left -= Buffer.byteLength(text);
    if (left < 0) break;
    chosen.add(key);
  }
  return chosen;
}

function evidence({ findings, questions: asked, evidence: items }: ReportData): string[] {
  const uses = (label: string) => [
    ...findings.flatMap((one) => {
      const cause = `${chance(findings).toLowerCase()} cause`;
      const name = findings.length === 1 ? `the ${cause}` : `${cause} ${one.position}`;
      const relation = one.citations.find((citation) => citation.label === label)?.relation;
      return relation === "supports" ? [`Supports ${name}`] : relation === "contradicts" ? [`Speaks against ${name}`]
        : namedIn(one).includes(label) ? [`Named in ${name}`] : [];
    }),
    ...asked.filter((one) => labelsOf(one).includes(label)).map(({ number }) => `Used in the answer to question ${number}`),
  ];
  const entries = items.map((item) => ({
    key: item.label,
    text: [
      `### ${item.label}`,
      list([
        `**Source:** ${EVIDENCE_KIND[item.kind]}`, `**Location:** ${inline(item.locator, MAX_LOCATOR)}`,
        `**Time:** ${item.occurredAt ? at(item.occurredAt) : "Not dated"}`, `**Role:** ${uses(item.label).join("; ")}`,
      ]),
      quoted(item.snapshot, MAX_SNIPPET),
    ].join("\n\n"),
  }));
  // What the findings cite counts more than what only an answer cites.
  const first = new Set(findings.flatMap((one) => [...one.citations.map(({ label }) => label), ...namedIn(one)]));
  const chosen = fitting([...entries.filter(({ key }) => first.has(key)), ...entries.filter(({ key }) => !first.has(key))], EVIDENCE_BYTES);
  const left = entries.filter(({ key }) => !chosen.has(key)).map(({ key }) => key);
  return [
    "These are copies of what OpsPilot found, saved during the investigation. Times are those of the app that wrote them.",
    ...entries.filter(({ key }) => chosen.has(key)).map(({ text }) => text),
    ...(left.length ? [`Left out, because the report would be too long: ${left.join(", ")}.`] : []),
  ];
}

function uncertain({ run, findings, questions: asked }: ReportData): string[] {
  const name = (one: Finding) => (findings.length === 1 ? `The ${chance(findings).toLowerCase()} cause` : `${chance(findings)} cause ${one.position}`);
  const notices = run.notices.filter(({ code }) => (code as string) !== RECORDED_EXAMPLE);
  const open = [
    ...findings.filter(({ qualifier }) => qualifier !== "well_supported")
      .map((one) => `${name(one)} is ${one.qualifier === "weak" ? "only weakly supported" : "plausible, not proven"}. ${QUALIFIERS[one.qualifier]}`),
    ...findings.flatMap((one) => {
      const against = one.citations.filter(({ relation }) => relation === "contradicts").map(({ label }) => label);
      return against.length ? [`${name(one)} has evidence against it: ${against.join(", ")}.`] : [];
    }),
    ...(run.partial ? ["Some evidence is missing."] : []),
    ...notices.slice(0, MAX_NOTICES).map(noticeText),
    ...(run.status === "failed" || run.status === "cancelled" ? ["The investigation ended early, after it had saved its findings."] : []),
    ...asked.filter((one) => one.answer !== null && one.citations.length === 0).map(({ number }) => `The evidence does not answer question ${number}.`),
  ];
  return open.length ? open : ["The investigation recorded no doubts. An AI model suggested the cause, so check it all the same."];
}

function decision({ run, proposal, earlierProposals: earlier, earlierLeft }: ReportData): string[] {
  const entries = earlier.map((one) => ({ key: one, text: [`**Proposed on ${at(one.createdAt)}**`, ...describeProposal(one)].join("\n\n") }));
  const approved = entries.filter(({ key }) => key.status === "approved");
  const others = entries.filter(({ key }) => key.status !== "approved");
  const chosen = fitting([...approved, ...others], EARLIER_BYTES);
  // An approved one is at least named.
  const named = approved.filter(({ key }) => !chosen.has(key))
    .map(({ key: { ticket, decision: made } }) => `${ticket ? `ticket ${ticket.number}` : "without a ticket yet"}, approved on ${at(made!.at)}`);
  const left = others.filter(({ key }) => !chosen.has(key)).length + earlierLeft;
  return [
    ...(proposal ? describeProposal(proposal) : [noProposal(run)]),
    ...(earlier.length ? ["### Earlier proposals"] : []),
    ...entries.filter(({ key }) => chosen.has(key)).map(({ text }) => text),
    ...(named.length ? [`Also approved, without details because the report would be too long: ${named.join("; ")}.`] : []),
    ...(left ? [`${left} more ${left === 1 ? "proposal is" : "proposals are"} left out. None of them was approved.`] : []),
  ];
}

/** A person decided about the text of the proposal. Whatever the ticket says by now is marked as edited. */
function describeProposal({ status, title, createdAt, expiresAt, decision: made, ticket }: ReportedProposal): string[] {
  const label = `**${LABEL[status]}.**`;
  const proposed = `**Proposed ticket:** ${inline(title, MAX_TITLE)}`;
  if (status === "pending") {
    return [`${label} The ticket was proposed on ${at(createdAt)}. A person can approve or deny it until ${at(expiresAt)}. There is no ticket for it yet.`, proposed];
  }
  if (status === "expired" || status === "cancelled") return [`${label} ${OUTCOME[status]}`, proposed];
  return [
    `${label} ${made!.by} decided this on ${at(made!.at)}.`,
    ...(made!.reason ? [`**Reason:** ${inline(made!.reason, MAX_REASON)}`] : []),
    ...(status === "denied" ? [OUTCOME.denied, proposed]
      : !ticket ? [NO_TICKET_YET, proposed]
      : [
        `**Ticket ${ticket.number}:** ${inline(title, MAX_TITLE)}`,
        ...(ticket.title === title ? [] : [`**Title now, edited after the approval:** ${inline(ticket.title, MAX_TITLE)}`]),
        ...(ticket.rewritten ? ["The description of this ticket was edited after the approval, so it is no longer the text that was approved."] : []),
      ]),
  ];
}

const labelsOf = ({ citations, answer }: ReportedQuestion) => [...new Set([...citations, ...citedIn(answer ?? "")])];

function questions(asked: ReportedQuestion[]): string[] {
  if (asked.length === 0) return ["No questions were asked."];
  const entries = asked.map((one) => ({ key: one.number, text: describeQuestion(one).join("\n\n") }));
  const chosen = fitting(entries.toReversed(), QUESTION_BYTES);
  const shown = entries.filter(({ key }) => chosen.has(key));
  const left = asked.at(-1)!.number - shown.length;
  return [...(left ? [`Only the latest ${shown.length} questions are included. ${left} older ${left === 1 ? "one is" : "ones are"} left out.`] : []), ...shown.map(({ text }) => text)];
}

function describeQuestion(one: ReportedQuestion): string[] {
  const { number, askedAt, status, question, answer, partial, notices } = one;
  const labels = labelsOf(one);
  return [
    `### Question ${number}`,
    `Asked on ${at(askedAt)}`,
    paragraphs(question, MAX_TEXT),
    "**Answer**",
    ...(answer !== null ? [paragraphs(answer, MAX_TEXT), `**Evidence:** ${labels.length ? labels.join(", ") : "None. The evidence does not cover this question."}`]
      : [status === "queued" || status === "running" ? "There was no answer yet when this report was exported."
        : status === "cancelled" ? "There is no answer, because the question was cancelled."
        : "There is no answer, because something went wrong."]),
    ...(partial ? ["Some evidence is missing from this answer."] : []),
    ...noticeList(notices),
  ];
}

function timeline({ incident: { timeline: { items, total } } }: ReportData): string[] {
  return [
    list(items.toReversed().map((event) => `${at(event.at)}: ${describeEvent(event)}`)),
    ...(total > items.length ? [`Only the latest ${items.length} of ${total} entries are included.`] : []),
  ];
}

const about = ({ run }: ReportData, exportedAt: Date) => list([
  `**Exported:** ${at(exportedAt.toISOString())}`,
  "**Role of AI:** The likely causes, the answers and the first text of a ticket were suggested by an AI model. Check them before acting.",
  "**Secrets:** Passwords, keys and similar values that OpsPilot recognised are replaced by `[masked]`.",
  `**Recorded example:** ${has(run.notices, RECORDED_EXAMPLE) ? "Yes, of a made-up failure" : "No"}`,
]);
