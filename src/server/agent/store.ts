import "server-only";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { payloadHash, type Payload } from "@/server/approvals/payload";
import type { ApprovalStatus } from "@/server/approvals/vocabulary";
import { transaction } from "@/server/db/privileged";
import type { Notice } from "./events";
import type { Finding } from "./findings";

type Db = Pick<PoolClient, "query">;

/**
 * Runs `work` in a transaction in which the run is locked. The caller of the graph supplies it, and must make it fail
 * when this server may no longer write for the run.
 */
export type Write = <T>(work: (db: Db) => Promise<T>) => Promise<T>;

/** For a run that only this process advances, such as in tests. */
export const writeAlone = (runId: string): Write => (work) =>
  transaction(async (db) => {
    await db.query("select private.lock_run($1)", [runId]);
    return work(db);
  });

const PREFIX = { log: "L", change: "C", passage: "R", incident: "I" } as const;
export type EvidenceKind = keyof typeof PREFIX;

export type NewEvidence = {
  kind: EvidenceKind;
  /** The row it is copied from. The model never sees it. */
  source: string;
  locator: string;
  snapshot: string;
  at: string | null;
};
export type Evidence = NewEvidence & { id: string; label: string };

export type CallStatus = "ok" | "failed" | "denied";
export type NewCall = {
  callKey: string;
  attempt: number;
  tool: string;
  arguments: Record<string, unknown>;
  status: CallStatus;
  summary: string;
  durationMs: number;
};
export type Call = NewCall & { evidence: Evidence[] };

export type PlacedFinding = Finding & { position: number };

export type Usage = {
  calls: number;
  /** For the limit: reported, or estimated where the provider said nothing. */
  tokens: number;
  /** Reported only. */
  input: number;
  output: number;
  callsWithoutUsage: number;
};
export type Progress = { usage: Usage; partial: boolean; notices: Notice[] };

/** The proposal of a run, with its state as it is saved now. */
export type Proposal = { id: string; title: string; status: ApprovalStatus };

/** Everything the graph saves. Repeating any call changes nothing and gives the same answer. */
export interface Store {
  /** The saved attempts of one call, first attempt first. */
  attempts(callKey: string): Promise<Call[]>;
  saveCall(call: NewCall, items?: NewEvidence[]): Promise<Call>;
  /** What may be cited, in the order of collection: what this run collected or, for a question, its whole investigation. */
  evidence(): Promise<Evidence[]>;
  /** `supporting` and `contradicting` hold labels from evidence(). Returns the IDs in the same order. */
  saveFindings(findings: PlacedFinding[]): Promise<string[]>;
  /** The answer to this run's question. `labels` are from evidence(). */
  saveAnswer(text: string, labels: string[]): Promise<void>;
  /** The only source for what a person decided. Null when nothing was proposed. */
  proposal(): Promise<Proposal | null>;
  /** The first proposal of a run stays. */
  saveProposal(payload: Payload): Promise<Proposal>;
  /** Creates the ticket of the approved proposal, once. Fails without an approval. Returns the ticket's number. */
  createTicket(): Promise<number>;
  saveProgress(progress: Progress): Promise<void>;
}

const EVIDENCE = "e.id, e.label, e.kind, e.source, e.locator, e.snapshot, e.occurred_at";

type EvidenceRow = Omit<Evidence, "at"> & { occurred_at: Date | null };
const toEvidence = ({ occurred_at, ...row }: EvidenceRow): Evidence => ({ ...row, at: occurred_at?.toISOString() ?? null });

export function postgresStore(
  run: { id: string; workspaceId: string; investigationId: string; kind?: "initial" | "follow_up" }, write: Write,
): Store {
  const scope = [run.workspaceId, run.id];
  /** A question builds on what earlier runs collected. An investigation starts from nothing, also when it is repeated. */
  const shared = run.kind === "follow_up";

  async function attempts(db: Db, callKey: string): Promise<Call[]> {
    const { rows } = await db.query(
      `select c.call_key as "callKey", c.attempt, c.tool, c.arguments, c.status, c.summary, c.duration_ms as "durationMs",
              c.evidence_ids
       from public.tool_calls c where c.workspace_id = $1 and c.run_id = $2 and c.call_key = $3 order by c.attempt`,
      [...scope, callKey],
    );
    const { rows: found } = await db.query(
      `select ${EVIDENCE} from public.evidence e where e.workspace_id = $1 and e.investigation_id = $2 and e.id = any ($3)`,
      [run.workspaceId, run.investigationId, rows.flatMap((row) => row.evidence_ids)],
    );
    const byId = new Map(found.map((row) => [row.id, toEvidence(row)]));
    return rows.map(({ evidence_ids, ...call }) => ({
      ...call, evidence: evidence_ids.flatMap((id: string) => byId.get(id) ?? []),
    }));
  }

  /** Saves what is new and gives it the next free labels. A question finds unchanged items under the labels they have. */
  async function collect(db: Db, items: NewEvidence[]): Promise<string[]> {
    // A follow-up can collect for the same investigation at the same time, and labels are shared.
    await db.query("select 1 from public.investigations where workspace_id = $1 and id = $2 for no key update",
      [run.workspaceId, run.investigationId]);
    const { rows: known } = await db.query(
      `select e.id, e.source from public.evidence e
       join jsonb_to_recordset($4) as item (source text, locator text, snapshot text) on item.source = e.source
       where e.workspace_id = $1 and e.investigation_id = $2
         and (e.run_id = $3 or $5 and e.locator = item.locator and e.snapshot = item.snapshot)
       -- For the same source, the last one counts: the oldest label, unless this run has one of its own.
       order by e.run_id = $3, substr(e.label, 2)::int desc`,
      [run.workspaceId, run.investigationId, run.id, JSON.stringify(items), shared],
    );
    const ids = new Map<string, string>(known.map((row) => [row.source, row.id]));
    const { rows: used } = await db.query(
      `select kind, max(substr(label, 2)::int) as last from public.evidence
       where workspace_id = $1 and investigation_id = $2 group by kind`,
      [run.workspaceId, run.investigationId],
    );
    const last = new Map<EvidenceKind, number>(used.map((row) => [row.kind, row.last]));
    for (const item of items) {
      if (ids.has(item.source)) continue;
      const number = (last.get(item.kind) ?? 0) + 1;
      last.set(item.kind, number);
      const id = randomUUID();
      ids.set(item.source, id);
      await db.query(
        `insert into public.evidence
           (id, workspace_id, investigation_id, run_id, label, kind, source, locator, snapshot, occurred_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [id, run.workspaceId, run.investigationId, run.id, PREFIX[item.kind] + number, item.kind, item.source,
          item.locator, item.snapshot, item.at],
      );
    }
    return items.map((item) => ids.get(item.source)!);
  }

  async function evidence(db: Db): Promise<Evidence[]> {
    const { rows } = await db.query(
      `select ${EVIDENCE} from public.evidence e
       where e.workspace_id = $1 and e.investigation_id = $2 and ($4 or e.run_id = $3)
       order by e.kind, substr(e.label, 2)::int`,
      [run.workspaceId, run.investigationId, run.id, shared],
    );
    return rows.map(toEvidence);
  }

  const proposal = async (db: Db): Promise<Proposal | null> =>
    (await db.query("select id, title, status from public.approvals where workspace_id = $1 and run_id = $2", scope)).rows[0] ?? null;

  return {
    attempts: (callKey) => write((db) => attempts(db, callKey)),

    saveCall: (call, items = []) =>
      write(async (db) => {
        const saved = async () => (await attempts(db, call.callKey)).find((one) => one.attempt === call.attempt);
        // The run is locked, so nothing can be added between this check and the insert.
        const before = await saved();
        if (before) return before;
        const evidenceIds = items.length ? await collect(db, items) : [];
        await db.query(
          `insert into public.tool_calls
             (workspace_id, run_id, call_key, attempt, tool, arguments, status, summary, duration_ms, evidence_ids)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [...scope, call.callKey, call.attempt, call.tool, JSON.stringify(call.arguments), call.status, call.summary,
            call.durationMs, evidenceIds],
        );
        return (await saved())!;
      }),

    evidence: () => write(evidence),

    saveFindings: (findings) =>
      write(async (db) => {
        const byLabel = new Map((await evidence(db)).map((item) => [item.label, item.id]));
        const ids: string[] = [];
        for (const { position, supporting, contradicting, ...finding } of findings) {
          await db.query(
            `insert into public.findings
               (workspace_id, investigation_id, run_id, position, title, component, cause_category, qualifier, explanation, next_check)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict (run_id, position) do nothing`,
            [run.workspaceId, run.investigationId, run.id, position, finding.title, finding.component,
              finding.causeCategory, finding.qualifier, finding.explanation, finding.nextCheck],
          );
          const { rows } = await db.query(
            "select id from public.findings where workspace_id = $1 and run_id = $2 and position = $3", [...scope, position],
          );
          ids.push(rows[0].id);
          for (const [relation, labels] of [["supports", supporting], ["contradicts", contradicting]] as const) {
            for (const label of labels) {
              // An unknown label gives null, which the table refuses. validate_citations comes first; this is the net.
              await db.query(
                `insert into public.finding_evidence (workspace_id, investigation_id, finding_id, evidence_id, relation)
                 values ($1, $2, $3, $4, $5) on conflict (finding_id, evidence_id) do nothing`,
                [run.workspaceId, run.investigationId, rows[0].id, byLabel.get(label) ?? null, relation],
              );
            }
          }
        }
        return ids;
      }),

    saveAnswer: (text, labels) =>
      write(async (db) => {
        const byLabel = new Map((await evidence(db)).map((item) => [item.label, item.id]));
        const { rowCount } = await db.query(
          "update public.runs set answer = $3 where workspace_id = $1 and id = $2 and answer is null", [...scope, text]);
        if (!rowCount) return;
        for (const label of labels) {
          // As in saveFindings, the table refuses an unknown label.
          await db.query(
            "insert into public.answer_evidence (workspace_id, investigation_id, run_id, evidence_id) values ($1, $2, $3, $4)",
            [run.workspaceId, run.investigationId, run.id, byLabel.get(label) ?? null],
          );
        }
      }),

    proposal: () => write(proposal),

    saveProposal: (payload) =>
      write(async (db) => {
        await db.query(
          `insert into public.approvals (workspace_id, investigation_id, run_id, title, body, payload_hash)
           values ($1, $2, $3, $4, $5, $6) on conflict (run_id) do nothing`,
          [run.workspaceId, run.investigationId, run.id, payload.title, payload.body, payloadHash(payload)]);
        return (await proposal(db))!;
      }),

    createTicket: () => write(async (db) => (await db.query("select number from private.create_ticket($1)", [run.id])).rows[0].number),

    saveProgress: ({ usage, partial, notices }) =>
      write(async (db) => {
        const reported = usage.calls > 0 && usage.input + usage.output > 0;
        await db.query(
          `update public.runs set partial = $3, notices = $4, model_calls = $5, input_tokens = $6, output_tokens = $7,
             calls_without_usage = $8, progress_at = clock_timestamp()
           where workspace_id = $1 and id = $2`,
          [...scope, partial, JSON.stringify(notices), usage.calls, reported ? usage.input : null,
            reported ? usage.output : null, usage.callsWithoutUsage],
        );
      }),
  };
}
