import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { advanceRun } from "@/server/runs/execute";
import { reportState } from "@/server/reports/data";
import { HOST, newGuest, removeCreatedGuests, type Guest } from "../access/helpers";
import { answer, conclude, done, everything, finding, notCovered, scripted } from "../agent/helpers";
import {
  answerTo, as, asked, decided, failure, investigated, owner, proposalOf, proposed, readRun, started, ticketsOf, visitorOf,
} from "../runs/helpers";
import { blocksOf, HOSTILE, shown } from "./helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

const exportOf = (member: Pick<Guest, "browser">, incidentId: string) =>
  visitorOf(member, async () => (await import("@/app/api/incidents/[id]/report.md/route"))
    .GET(new Request(`https://${HOST}/api/incidents/x/report.md`), { params: Promise.resolve({ id: incidentId }) }));

async function reportOf(member: Guest, incidentId: string): Promise<string> {
  const reply = await exportOf(member, incidentId);
  expect(reply.status).toBe(200);
  return reply.text();
}
/** The part under a heading of the second level. */
const section = (report: string, title: string) => report.split(/^## /m).find((part) => part.startsWith(title)) ?? "";
/** What a reader sees, on one line for each paragraph. */
const readable = (markdown: string) => shown(markdown).text;
const utc = (time: Date | string) => `${new Date(time).toISOString().slice(0, 19).replace("T", " ")} UTC`;
const withoutExportTime = (report: string) => report.replace(/^- \*\*Exported:\*\* .*$/m, "");
const answered = async (member: Guest, investigationId: string, question: string, ...turns: Parameters<typeof scripted>) => {
  const run = await asked(member, investigationId, question);
  await advanceRun({ workspaceId: member.workspaceId, runId: run.id }, { model: scripted(...turns).model });
  return run;
};
const change = (sql: string, ...values: unknown[]) => pool().query(sql, values);

/** Everything that an export could have changed. */
const countsOf = async ({ workspaceId }: Guest) =>
  (await pool().query(
    `select (select runs_used from public.workspaces where id = $1) as used,
       (select jsonb_agg(to_jsonb(r) order by r.id) from public.runs r where workspace_id = $1) as runs,
       (select jsonb_agg(to_jsonb(a) order by a.id) from public.approvals a where workspace_id = $1) as approvals,
       (select count(*) from public.tickets where workspace_id = $1) as tickets,
       (select count(*) from public.run_events where workspace_id = $1) as events,
       (select count(*) from public.audit_events where workspace_id = $1) as audits,
       (select count(*) from public.incident_events where workspace_id = $1) as timeline`, [workspaceId])).rows[0];

describe.concurrent("the report of an approved incident", () => {
  it("has every finding, the text behind each citation, the decision, the ticket and the questions", async () => {
    const me = await owner();
    const run = await investigated(me);
    await answered(me, run.investigationId, "Did this happen before the last change?", done, () => answer("No, after it [C1].", "C1", "L1"));
    const before = await countsOf(me);
    const reply = await exportOf(me, run.incidentId);
    expect(reply.status).toBe(200);
    expect(Object.fromEntries(reply.headers)).toMatchObject({
      "content-type": "text/markdown; charset=utf-8", "content-disposition": 'attachment; filename="opspilot-incident-1.md"',
      "x-content-type-options": "nosniff", "cache-control": "private, no-store",
    });
    const report = await reply.text();
    const text = readable(report);
    const { findings, evidence } = await readRun(me, run.id);
    expect(findings.length).toBeGreaterThan(0);
    for (const one of findings) {
      for (const part of [one.title, one.component, one.explanation, one.nextCheck]) expect(text).toContain(part);
      expect(one.citations.length).toBeGreaterThan(1);
    }
    const cited = new Set([...findings.flatMap(({ citations }) => citations.map(({ label }) => label)), "C1", "L1"]);
    const snapshots = evidence.filter(({ label }) => cited.has(label));
    expect(snapshots).toHaveLength(cited.size);
    expect(blocksOf(report).blocks.toSorted()).toEqual(snapshots.map(({ snapshot }) => snapshot).toSorted());
    for (const { label, locator, occurredAt } of snapshots) {
      const entry = readable(section(report, "Evidence").split(/^### /m).find((part) => part.startsWith(`${label}\n`))!);
      expect(entry).toContain(locator);
      expect(entry).toContain(occurredAt ? utc(occurredAt) : "Not dated");
    }

    const proposal = await proposalOf(run.id);
    const [ticket] = await ticketsOf(me);
    expect(section(report, "Decision")).toContain(`**Approved.** The owner decided this on ${utc(proposal.decided_at)}.`);
    expect(readable(section(report, "Decision"))).toContain(`Ticket ${ticket.number}:** ${ticket.title}`);
    expect(section(report, "Questions")).toMatch(/Did this happen before the last change\?[^]*No, after it \\\[C1\\\]\.[^]*\*\*Evidence:\*\* C1, L1/);
    expect(section(report, "Timeline")).toMatch(/OpsPilot opened the incident after \d+ errors[^]*The owner changed the status from Open to Investigating/);
    expect(section(report, "About")).toContain("suggested by an AI model. Check them before acting.");
    expect(section(report, "About")).toContain("**Recorded example:** No");
    // The reader is not the one who exported it, and nothing is measured in percent.
    expect(report).not.toMatch(/\bYou\b|%/);
    expect(await countsOf(me)).toEqual(before);
  });

  it("is the same every time, apart from the export time, whoever exports it", async () => {
    const me = await owner();
    const run = await investigated(me);
    for (const question of ["Why?", "When?"]) await answered(me, run.investigationId, question, done, () => answer("Then.", "L2", "C1"));
    const first = await reportOf(me, run.incidentId);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const second = await reportOf(me, run.incidentId);
    expect(second).not.toBe(first);
    expect(withoutExportTime(second)).toBe(withoutExportTime(first));
  });
});

describe.concurrent("an incident without a report", () => {
  it("gets 409 until findings are saved", async () => {
    const me = await owner();
    const incidentId = await failure(me);
    const refused = async () => {
      const reply = await exportOf(me, incidentId);
      expect(reply.status).toBe(409);
      expect(reply.headers.get("content-disposition")).toBeNull();
      expect(await reply.json()).toMatchObject({ code: "report_not_ready", detail: expect.stringContaining("no report yet") });
    };
    await refused();
    expect(await reportState(me.workspaceId, incidentId)).toEqual({ ready: false, activeRunId: null });
    const run = await (await as(me).start(incidentId)).json();
    await refused();
    expect(await reportState(me.workspaceId, incidentId)).toEqual({ ready: false, activeRunId: run.id });
    // An investigation that ends without a finding is not enough.
    await advanceRun({ workspaceId: me.workspaceId, runId: run.id }, { model: scripted(everything, done, () => conclude()).model });
    expect((await readRun(me, run.id)).status).toBe("completed");
    await refused();
    const next = await (await as(me).start(incidentId)).json();
    await advanceRun({ workspaceId: me.workspaceId, runId: next.id });
    expect(await reportState(me.workspaceId, incidentId)).toEqual({ ready: true, activeRunId: null });
    expect(await reportOf(me, incidentId)).toContain("# Incident 1: ");
  });

  it("another workspace's, an unknown and an invalid ID get the same 404", async () => {
    const [me, other] = [await owner(), await owner()];
    const [ready, empty] = [await investigated(other), await failure(other, "sign-in")];
    expect((await exportOf(other, ready.incidentId)).status).toBe(200);
    const before = await countsOf(other);
    const replies = [];
    for (const id of [ready.incidentId, empty, randomUUID(), "not-an-id", ""]) {
      const reply = await exportOf(me, id);
      expect(reply.status, id).toBe(404);
      replies.push(await reply.text());
    }
    expect(new Set(replies).size).toBe(1);
    expect(replies[0]).toContain("Incident not found.");
    expect(await reportState(me.workspaceId, ready.incidentId)).toEqual({ ready: false, activeRunId: null });
    expect(await countsOf(other)).toEqual(before);
  });

  it("nobody without an active workspace gets anything", async () => {
    const me = await owner();
    const { incidentId } = await proposed(me);
    expect((await exportOf({ browser: new (await import("../access/helpers")).Browser() }, incidentId)).status).toBe(401);
    await change("update public.workspaces set kind = 'guest', expires_at = now() - interval '1 second' where id = $1", me.workspaceId);
    const reply = await exportOf(me, incidentId);
    expect([reply.status, (await reply.json()).code]).toEqual([401, "workspace_expired"]);
  });
});

describe.concurrent("what a report says about doubt and decisions", () => {
  it("a partial run names the missing evidence near the top, and a denial has its reason", async () => {
    const me = await owner();
    const run = await proposed(me);
    const reply = await as(me).decide((await proposalOf(run.id)).id, { ...answerTo(await proposalOf(run.id), "deny"), reason: "Wait for *the* release." });
    expect(reply.status).toBe(200);
    await advanceRun({ workspaceId: me.workspaceId, runId: run.id });
    await change(`update public.runs set partial = true, notices = $2 where id = $1`, run.id, JSON.stringify([
      { code: "tool_failed", message: "Partial evidence: search_runbooks failed twice, so its results are missing." },
      { code: "no_runbook", message: "No runbook evidence found" }]));
    const report = await reportOf(me, run.incidentId);
    const top = report.slice(0, report.indexOf("**Likely cause"));
    expect(top.split("\n").length).toBeLessThan(30);
    expect(top).toContain("**Some evidence is missing.**");
    expect(top).toContain("- Partial evidence: the runbook search failed twice, so its results are missing.");
    expect(section(report, "What remains uncertain")).toMatch(/- Some evidence is missing\.\n- Partial evidence: [^\n]+\n- No runbook evidence found/);
    const { decided_at } = await proposalOf(run.id);
    expect(section(report, "Decision")).toContain(`**Denied.** The owner decided this on ${utc(decided_at)}.\n\n**Reason:** Wait for \\*the\\* release.\n\nNo ticket was created from this proposal.`);
    expect(section(report, "Summary")).toContain("**Decision:** Denied. No ticket was created from this proposal.");
  });

  it("a complete run does not say that evidence is missing", async () => {
    const me = await owner();
    const { incidentId } = await investigated(me);
    expect(await reportOf(me, incidentId)).not.toContain("evidence is missing");
  });

  it("a waiting proposal is a pending decision", async () => {
    const me = await owner();
    const run = await proposed(me);
    const report = await reportOf(me, run.incidentId);
    const proposal = await proposalOf(run.id);
    expect(section(report, "Summary")).toContain("**Decision:** Decision pending.");
    expect(section(report, "Decision")).toContain(`**Decision pending.** The ticket was proposed on ${utc(proposal.created_at)}.`);
    expect(readable(section(report, "Decision"))).toContain(proposal.title);
    expect(report).not.toMatch(/Approved|Denied|Ticket \d/);
    expect((await proposalOf(run.id)).status).toBe("pending");
  });

  it("an approval before its ticket exists, one that nobody answered, and one that was cancelled", async () => {
    const me = await owner();
    const approved = await proposed(me);
    await decided(me, approved.id);
    expect(section(await reportOf(me, approved.incidentId), "Decision")).toContain("Its ticket did not exist yet when this report was exported.");
    const late = await proposed(me, "sign-in");
    await change("update public.approvals set created_at = now() - interval '25 hours', expires_at = clock_timestamp() where run_id = $1", late.id);
    expect(section(await reportOf(me, late.incidentId), "Decision")).toContain("**Expired.** Nobody decided within 24 hours, so no ticket was created from this proposal.");
    const stopped = await proposed(me, "product-images");
    expect((await as(me).cancel(stopped.id)).status).toBe(200);
    const report = await reportOf(me, stopped.incidentId);
    expect(section(report, "Decision")).toContain("**Cancelled.** The investigation ended before a decision, so no ticket was created from this proposal.");
    expect(section(report, "What remains uncertain")).toContain("The investigation ended early, after it had saved its findings.");
  });

  it("weak findings, evidence against them and unanswered questions are uncertain", async () => {
    const me = await owner();
    const run = await started(me);
    const cause = finding({ qualifier: "weak", supporting: ["L1"], contradicting: ["L2"], explanation: "Perhaps, see [L3]." });
    await advanceRun({ workspaceId: me.workspaceId, runId: run.id }, { model: scripted(everything, done, () => conclude(cause)).model });
    await answered(me, run.investigationId, "Is the moon full?", done, notCovered);
    const report = await reportOf(me, run.incidentId);
    const doubts = section(report, "What remains uncertain");
    expect(section(report, "Summary")).toMatch(/\*\*The cause is not known\.[^]*\*\*Possible cause \(weak\):\*\*[^]*\*\*Check next:\*\*/);
    expect(report).toContain("## Possible cause\n");
    expect(doubts).toContain("The possible cause is only weakly supported.");
    expect(doubts).toContain("The possible cause has evidence against it: L2.");
    expect(doubts).toContain("The evidence does not answer question 1.");
    expect(section(report, "Decision")).toContain("This investigation proposed no ticket.");
    // Also what is only named in the text.
    expect(report).toMatch(/### L3\n[^]*?Named in the possible cause/);
  });

  it("a later investigation without findings does not hide the earlier ones, and is described as it was", async () => {
    const me = await owner();
    const run = await investigated(me);
    const later = async (status: string, notices: object[] = [], partial = false) => {
      await change("delete from public.runs where investigation_id = $1 and id <> $2", run.investigationId, run.id);
      await change(
        `insert into public.runs (workspace_id, investigation_id, kind, status, notices, partial, finished_at)
         values ($1, $2, 'initial', $3, $4, $5, now())`, me.workspaceId, run.investigationId, status, JSON.stringify(notices), partial);
      const report = await reportOf(me, run.incidentId);
      expect(section(report, "Decision")).toContain("**Approved.**");
      return section(report, "Summary");
    };
    expect(await later("completed")).toMatch(/A later investigation, started on [\d: -]+ UTC, found no cause\./);
    const nothing = await later("completed", [{ code: "nothing_searched", message: "No search worked." }], true);
    expect(nothing).toContain("could not search anything, so it says nothing about the cause.");
    expect(nothing).not.toMatch(/no cause/i);
    expect(await later("failed")).toContain("failed before it found a cause.");
    expect(await later("cancelled")).toContain("was cancelled before it found a cause.");
    expect(await later("running")).toContain("has not found a cause yet.");
  });

  it("a ticket that was edited after the approval does not change what was approved", async () => {
    const me = await owner();
    const run = await investigated(me);
    const { title } = await proposalOf(run.id);
    const decisionOf = async () => readable(section(await reportOf(me, run.incidentId), "Decision"));
    expect(await decisionOf()).toContain(`**Ticket 1:** ${title}`);
    expect(await decisionOf()).not.toContain("edited after the approval");
    await change("update public.tickets set title = 'Drop the database' where workspace_id = $1", me.workspaceId);
    const renamed = await decisionOf();
    expect(renamed).toContain(`**Ticket 1:** ${title}\n\n**Title now, edited after the approval:** Drop the database`);
    expect(renamed).not.toContain("description");
    await change("update public.tickets set title = $2, body = body || '.' where workspace_id = $1", me.workspaceId, title);
    const rewritten = await decisionOf();
    expect(rewritten).toContain("The description of this ticket was edited after the approval, so it is no longer the text that was approved.");
    expect(rewritten).not.toContain("Title now");
  });

  it("an approved proposal is kept however old it is, and those that are left out are counted", async () => {
    const me = await owner();
    const run = await investigated(me);
    await change(
      `with run as (
         insert into public.runs (workspace_id, investigation_id, kind, status, finished_at)
         select $1, $2, 'initial', 'completed', now() from generate_series(1, 7) returning id, workspace_id, investigation_id)
       insert into public.approvals (workspace_id, investigation_id, run_id, status, title, body, payload_hash)
       select workspace_id, investigation_id, id, 'expired', 'Try ' || row_number() over (), 'x', 'sha256:' || repeat('0', 64) from run`,
      me.workspaceId, run.investigationId);
    await change("update public.approvals set created_at = created_at + make_interval(secs => 0.001 * right(title, 1)::int) where workspace_id = $1 and status = 'expired'", me.workspaceId);
    const next = await (await as(me).start(run.incidentId)).json();
    await advanceRun({ workspaceId: me.workspaceId, runId: next.id });
    const report = await reportOf(me, run.incidentId);
    const [now, earlier] = section(report, "Decision").split("### Earlier proposals");
    expect(now).toContain("**Decision pending.**");
    expect([...earlier!.matchAll(/Try \d|Ticket \d/g)].map(([text]) => text)).toEqual(["Try 7", "Try 6", "Try 5", "Try 4", "Try 3", "Ticket 1"]);
    expect(earlier).toContain("2 more proposals are left out. None of them was approved.");
    expect(section(report, "Summary")).toContain("**Decision:** Decision pending. An earlier proposal was approved: ticket 1.");
  });

  it("decisions about earlier proposals are included", async () => {
    const me = await owner();
    const run = await investigated(me);
    const next = await (await as(me).start(run.incidentId)).json();
    await advanceRun({ workspaceId: me.workspaceId, runId: next.id });
    const parts = section(await reportOf(me, run.incidentId), "Decision").split("### Earlier proposals");
    expect(parts[0]).toContain("**Decision pending.**");
    expect(parts[1]).toMatch(/\*\*Approved\.\*\* The owner decided this on [^]*\*\*Ticket 1:\*\*/);
  });
});

it("the recorded example says that it is one", async () => {
  const me = await newGuest(undefined, { example: true });
  const { rows: [{ id }] } = await pool().query("select id from public.incidents where workspace_id = $1", [me.workspaceId]);
  const report = await reportOf(me, id);
  expect(section(report, "Summary")).toContain("This is the recorded example that every demo starts with. The failure is made up.");
  expect(section(report, "About")).toContain("**Recorded example:** Yes");
  expect(section(report, "What remains uncertain")).not.toContain("none of your runs");
});

it("text from outside stays inside its block or its line, and adds no heading, link, image or HTML", async () => {
  const me = await owner();
  const run = await investigated(me);
  await answered(me, run.investigationId, "Why?", done, () => answer("Because.", "L1"));
  const skeleton = (report: string) => {
    const { outside, blocks } = blocksOf(report);
    return { headings: outside.filter((line) => line.startsWith("#")).map((line) => line.replace(/ .*/, "")), blocks: blocks.length };
  };
  const clean = skeleton(await reportOf(me, run.incidentId));
  for (const hostile of [...HOSTILE, HOSTILE.join("\n\n"), "password=hunter22 https://user:hunter22@evil.example"]) {
    const values = [me.workspaceId, hostile];
    await change("update public.incidents set title = $2, service = $2 where workspace_id = $1", ...values);
    await change("update public.evidence set snapshot = $2, locator = $2 where workspace_id = $1", ...values);
    await change("update public.findings set title = $2, component = $2, cause_category = $2, explanation = $2, next_check = $2 where workspace_id = $1", ...values);
    await change("update public.runs set notices = jsonb_build_array(jsonb_build_object('code', 'tool_failed', 'message', $2::text)), partial = true where workspace_id = $1", ...values);
    await change("update public.runs set question = $2, answer = $2 where workspace_id = $1 and kind = 'follow_up'", ...values);
    await change("update public.approvals set title = left($2, 200), reason = $2 where workspace_id = $1", ...values);
    await change("update public.tickets set title = left('Now ' || $2, 200), body = 'Edited' where workspace_id = $1", ...values);
    const report = await reportOf(me, run.incidentId);
    expect(report).not.toContain("hunter22");
    expect(skeleton(report), hostile).toEqual(clean);
    for (const line of blocksOf(report).outside) {
      // This file's own marks: headings, bold labels and list items.
      const own = line.replace(/^#{1,3} |^- /, "").replace(/\*\*[^*\\`]+\*\*/g, "");
      expect(shown(own).bare, line).not.toMatch(/[\\`*_[\]<>~|#$&]|:\/\/|www\.|@/i);
      expect(line).not.toMatch(/^(\s|[=+:]|-(?! )|\d+[.)])/);
    }
  }
});
