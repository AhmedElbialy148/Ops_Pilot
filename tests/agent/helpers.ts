import { randomUUID } from "node:crypto";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatModel, ChatReply, ChatRequest } from "@/server/ai/chat";
import type { Answer } from "@/server/agent/answer";
import type { AgentEvent, Emit } from "@/server/agent/events";
import { writeAlone, type Call, type Evidence, type NewEvidence, type PlacedFinding, type Progress, type Proposal, type Store } from "@/server/agent/store";
import type { Payload } from "@/server/approvals/payload";
import { pool } from "@/server/db/privileged";
import { breakShop } from "@/server/demo-shop/shop";
import { storeBatch } from "@/server/intake/intake";

export type Asked = { name: string; args: unknown };
type Reply = AIMessage | Partial<ChatReply> | Error;
type Turn = (request: ChatRequest) => Reply | Promise<Reply>;

/** Plays one turn for each request and repeats the last one. `requests` holds what it was sent. */
export function scripted(...turns: Turn[]) {
  const requests: ChatRequest[] = [];
  const model: ChatModel = {
    async ask(request) {
      // Copied, because the graph adds to the same messages later.
      requests.push({ ...request, messages: [...request.messages] });
      const reply = await turns[Math.min(requests.length, turns.length) - 1]!(request);
      if (reply instanceof Error) throw reply;
      return AIMessage.isInstance(reply) ? { message: reply, usage: { input: 100, output: 10 } }
        : { message: new AIMessage("done"), usage: null, ...reply };
    },
  };
  return { model, requests };
}

export const searches = (...calls: Asked[]) =>
  new AIMessage({ content: "", tool_calls: calls.map((call) => ({ ...call, args: call.args as Record<string, unknown>, id: randomUUID() })) });
export const done = () => new AIMessage("done");
export const conclude = (...findings: object[]) => new AIMessage(JSON.stringify({ findings }));

export const answer = (text: string, ...citations: string[]) => new AIMessage(JSON.stringify({ citations, covered: true, answer: text }));
export const notCovered = () => new AIMessage(JSON.stringify({ citations: [], covered: false, answer: "Nothing was found." }));

export const everything = () => searches(
  { name: "search_logs", args: {} }, { name: "list_changes", args: {} }, { name: "search_runbooks", args: { query: "timeout acquiring a client" } });

export const finding = (changes: object = {}) => ({
  title: "The pool is too small", component: "payment-service", cause_category: "wrong_configuration", qualifier: "well_supported",
  explanation: "Requests wait for a connection.", supporting: ["L1"], contradicting: [], next_check: "Restore the pool size.", ...changes,
});

export const ticket = (body: string, title = "Restore the pool size of payment-service") => new AIMessage(JSON.stringify({ title, body }));

export const textOf = (messages: BaseMessage[]) => messages.map((message) => message.text).join("\n");

/** The label under which the model was shown the evidence that contains `text`. */
export function labelOf({ messages }: ChatRequest, text: string): string {
  const line = textOf(messages).split("\n").find((one) => /^[LCRI]\d+ /.test(one) && one.includes(text));
  if (!line) throw new Error(`Not shown to the model: ${text}`);
  return line.split(" ")[0]!;
}

/** Keeps everything in memory, with the same promises as the real one. */
export function memoryStore() {
  const calls: Call[] = [];
  const evidence: Evidence[] = [];
  const findings: PlacedFinding[] = [];
  const answers: Answer[] = [];
  const progress: Progress[] = [];
  const proposed: (Proposal & Payload)[] = [];
  let tickets = 0;
  const store: Store = {
    attempts: async (callKey) => calls.filter((call) => call.callKey === callKey),
    async saveCall(call, items: NewEvidence[] = []) {
      const saved = { ...call, evidence: items.map((item) => ({ ...item, id: randomUUID(), label: `L${evidence.length + 1}` })) };
      evidence.push(...saved.evidence);
      calls.push(saved);
      return saved;
    },
    evidence: async () => evidence,
    async saveFindings(all) {
      findings.push(...all);
      return all.map(() => randomUUID());
    },
    saveAnswer: async (text, labels) => void answers.push({ text, labels }),
    proposal: async () => proposed[0] ?? null,
    async saveProposal(payload) {
      if (!proposed.length) proposed.push({ ...payload, id: randomUUID(), status: "pending" });
      return proposed[0]!;
    },
    async createTicket() {
      if (proposed[0]?.status !== "approved") throw new Error("no approval for this ticket");
      return (tickets = 1);
    },
    saveProgress: async (one) => void progress.push(one),
  };
  return { store, calls, evidence, findings, answers, progress, proposed, ticketCount: () => tickets };
}

const workspaces: string[] = [];

/** A workspace with an empty project, without a person. */
export async function newWorkspace(kind: "demo" | "real" = "demo") {
  const { rows } = await pool().query(
    `with workspace as (
       insert into public.workspaces (kind, expires_at) values ('guest', now() + interval '1 hour') returning id)
     insert into public.projects (workspace_id, name, kind, log_retention_days, ai_allowed, ai_consent_provider)
     select id, 'Project', $1, case when $1 = 'real' then 7 end, $1 = 'real', case when $1 = 'real' then 'google' end from workspace
     returning id as "projectId", workspace_id as "workspaceId"`,
    [kind],
  );
  workspaces.push(rows[0].workspaceId);
  return rows[0] as { workspaceId: string; projectId: string };
}

export async function removeWorkspaces() {
  await pool().query("delete from public.workspaces where id = any ($1)", [workspaces.splice(0)]);
}

/** What a person decided about the proposal of a run that only this process advances. */
export const answerProposal = (runId: string, status: "approved" | "denied" = "approved") =>
  pool().query(
    `update public.approvals set status = $2, decided_by = gen_random_uuid(), decided_at = now(), reason = case $2 when 'denied' then 'Not now.' end
     where run_id = $1 and status = 'pending'`, [runId, status]);

export type TestRun = { workspaceId: string; projectId: string; incidentId: string; investigationId: string; runId: string };

/** A queued run for an incident. */
export async function newRun(workspaceId: string, incidentId: string): Promise<TestRun> {
  await pool().query(
    "insert into public.investigations (workspace_id, incident_id) values ($1, $2) on conflict do nothing", [workspaceId, incidentId]);
  const { rows } = await pool().query(
    `insert into public.runs (workspace_id, investigation_id, kind)
     select v.workspace_id, v.id, 'initial' from public.investigations v where v.workspace_id = $1 and v.incident_id = $2
     returning id as "runId", investigation_id as "investigationId",
       (select project_id from public.incidents where id = $2) as "projectId"`,
    [workspaceId, incidentId],
  );
  return { workspaceId, incidentId, ...rows[0] };
}

/** A run for a failure of the demo shop, in a workspace of its own. */
export async function scenarioRun(key: string): Promise<TestRun> {
  const { workspaceId } = await newWorkspace();
  const { incident } = await breakShop(workspaceId, key);
  return newRun(workspaceId, incident!.id);
}

type Extra = { logs?: object[]; changes?: object[] };

/** Ten errors of one service and anything else, with a run for the incident they open. */
export async function failingRun(service: string, { logs = [], changes = [] }: Extra = {}, kind: "demo" | "real" = "demo") {
  const project = await newWorkspace(kind);
  const timestamp = new Date().toISOString();
  const errors = Array.from({ length: 10 }, (_, n) => ({ timestamp, level: "error", service, message: `Request ${n} failed` }));
  const { opened } = await storeBatch(pool(), project.projectId, {
    batchId: randomUUID(),
    logs: [...errors, ...logs.map((log) => ({ timestamp, level: "warn", service, ...log }))],
    ...(changes.length && { changes: changes.map((change) => ({ timestamp, kind: "deploy", service, reference: "1.0.0", summary: "x", ...change })) }),
  });
  return newRun(project.workspaceId, opened[0]!);
}

/** Stores events as T-008 will, and fails the first time that `failAt` agrees. */
export function storingEmit(runId: string, failAt?: (event: AgentEvent) => boolean): Emit {
  let failed = false;
  return async (event) => {
    if (!failed && failAt?.(event)) {
      failed = true;
      throw new Error("server stopped");
    }
    await writeAlone(runId)((db) =>
      db.query("select private.add_run_event($1, $2, $3, $4)", [runId, event.key, event.type, JSON.stringify(event.data)]));
  };
}

const list = async (sql: string, values: unknown[]) => (await pool().query(sql, values)).rows;

/** The times of the evidence, in the text of a ticket. */
const untimed = (column: string) => `regexp_replace(${column}, '\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d UTC', 'TIME', 'g')`;

/** Everything saved for a run, without IDs and times, so that two runs can be compared. */
export async function savedFor({ workspaceId, runId }: TestRun) {
  const values = [workspaceId, runId];
  return {
    evidence: await list("select label, kind, locator, snapshot from public.evidence where workspace_id = $1 and run_id = $2 order by kind, substr(label, 2)::int", values),
    calls: await list("select call_key, attempt, tool, arguments, status, summary, cardinality(evidence_ids) as items from public.tool_calls where workspace_id = $1 and run_id = $2 order by call_key, attempt", values),
    findings: await list(
      `select f.position, f.title, f.component, f.cause_category, f.qualifier, f.explanation, f.next_check,
              coalesce(jsonb_agg(jsonb_build_object('relation', l.relation, 'kind', e.kind, 'label', e.label, 'snapshot', e.snapshot)
                order by l.relation, e.kind, e.label) filter (where e.id is not null), '[]') as cites
       from public.findings f left join public.finding_evidence l on l.finding_id = f.id
       left join public.evidence e on e.id = l.evidence_id and e.investigation_id = f.investigation_id
       where f.workspace_id = $1 and f.run_id = $2 group by f.id order by f.position`, values),
    events: await list("select seq, event_key, type, data - 'durationMs' - 'evidenceIds' - 'id' as data from public.run_events where workspace_id = $1 and run_id = $2 order by seq", values),
    proposals: await list(`select status, title, ${untimed("body")} as body, reason from public.approvals where workspace_id = $1 and run_id = $2`, values),
    tickets: await list(
      `select t.number, t.title, ${untimed("t.body")} as body, t.status, t.position, t.version from public.tickets t join public.approvals a on a.id = t.approval_id
       where t.workspace_id = $1 and a.run_id = $2`, values),
    run: (await list("select status, segment, partial, notices, model_calls, input_tokens, output_tokens, calls_without_usage from public.runs where workspace_id = $1 and id = $2", values))[0],
  };
}
