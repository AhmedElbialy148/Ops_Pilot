/**
 * What the isolation test needs to know about the database. A later task that adds a table edits only this file.
 *
 * A normal table has a workspace_id column and the policy
 *   using (workspace_id in (select private.my_workspace_ids()))
 * and needs only a row in ROWS, unless private.create_workspace() already adds one.
 */

/** SQL run for each test guest, with their workspace ID as $1. Every table members can read needs a row. */
export const ROWS: string[] = [
  // Ten errors and a change: fills log_events, change_events, incidents and incident_events.
  `select private.store_batch(
     id, 'isolation-fixture',
     (select jsonb_agg(jsonb_build_object('timestamp', now(), 'level', 'error', 'service', 'web', 'message', 'Failed'))
      from generate_series(1, 10)),
     jsonb_build_array(jsonb_build_object(
       'timestamp', now(), 'service', 'web', 'kind', 'deploy', 'reference', '1.0.0', 'summary', 'First version')))
   from public.projects where workspace_id = $1`,
  // A private document with one passage.
  `with document as (
     insert into public.documents (workspace_id, title, source_name, status)
     values ($1, 'Private notes', 'private.md', 'ready') returning id, workspace_id, title)
   insert into public.passages (document_id, workspace_id, position, document_title, locator, body, embedding, embedding_model)
   select id, workspace_id, 1, title, 'Summary', 'Only for this workspace.',
          array_fill(1, array[3072])::extensions.vector, 'fixture'
   from document`,
  // An investigation of that incident, with one row in each of its tables. The recorded example has one already.
  `with investigation as (
     insert into public.investigations (workspace_id, incident_id)
     select workspace_id, id from public.incidents where workspace_id = $1 and service = 'web' returning id, workspace_id
   ), run as (
     insert into public.runs (workspace_id, investigation_id, kind)
     select workspace_id, id, 'initial' from investigation returning id, workspace_id, investigation_id
   ), event as (
     insert into public.run_events (run_id, seq, workspace_id, event_key, type)
     select id, 1, workspace_id, 'step:1:started', 'step_started' from run
   ), call as (
     insert into public.tool_calls (workspace_id, run_id, call_key, attempt, tool, status, summary, duration_ms)
     select workspace_id, id, '1.1', 1, 'search_logs', 'ok', '1 log.', 5 from run
   ), item as (
     insert into public.evidence (workspace_id, investigation_id, run_id, label, kind, source, locator, snapshot)
     select workspace_id, investigation_id, id, 'L1', 'log', 'log:1', 'web / error', 'Failed' from run
     returning id, workspace_id, investigation_id
   ), finding as (
     insert into public.findings (workspace_id, investigation_id, run_id, position, title, component, cause_category,
       qualifier, explanation, next_check)
     select workspace_id, investigation_id, id, 1, 'A cause', 'web', 'code_defect', 'weak', 'It failed.', 'Look again.' from run
     returning id
   )
   insert into public.finding_evidence (workspace_id, investigation_id, finding_id, evidence_id, relation)
   select item.workspace_id, item.investigation_id, finding.id, item.id, 'supports' from item, finding`,
  // A question about that investigation, whose answer cites its evidence.
  `with question as (
     insert into public.runs (workspace_id, investigation_id, kind, status, question, answer)
     select r.workspace_id, r.investigation_id, 'follow_up', 'completed', 'Why?', 'It failed.' from public.runs r
     join public.evidence e on e.run_id = r.id where r.workspace_id = $1 and e.source = 'log:1' and e.label = 'L1'
     returning id, workspace_id, investigation_id
   )
   insert into public.answer_evidence (workspace_id, investigation_id, run_id, evidence_id)
   select q.workspace_id, q.investigation_id, q.id, e.id
   from question q join public.evidence e on e.investigation_id = q.investigation_id`,
  // The approved proposal of that investigation, with its ticket.
  `with approval as (
     insert into public.approvals (workspace_id, investigation_id, run_id, status, title, body, payload_hash, decided_by, decided_at)
     select r.workspace_id, r.investigation_id, r.id, 'approved', 'Fix it', 'It failed.', 'sha256:' || repeat('0', 64), m.user_id, now()
     from public.runs r join public.evidence e on e.run_id = r.id
     join public.memberships m on m.workspace_id = r.workspace_id
     where r.workspace_id = $1 and e.source = 'log:1' and e.locator = 'web / error' and e.snapshot = 'Failed'
     returning id, workspace_id, investigation_id
   )
   insert into public.tickets (workspace_id, incident_id, approval_id, number, title, body, position)
   select a.workspace_id, v.incident_id, a.id, 1, 'Fix it', 'It failed.', 1
   from approval a join public.investigations v on v.id = a.investigation_id`,
];

/** Tables that may exist without a workspace_id column. */
export const WITHOUT_WORKSPACE_ID = ["guest_creation_attempts", "usage_counters", "workspaces"];

/**
 * Own rows, and rows without a workspace: the shared library. The second half still needs an active workspace, so an
 * expired guest sees nothing. tests/knowledge/isolation.db.test.ts proves both.
 */
const OWN_OR_LIBRARY =
  "((workspace_id IN ( SELECT private.my_workspace_ids() AS my_workspace_ids)) OR ((workspace_id IS NULL) AND (EXISTS ( SELECT private.my_workspace_ids() AS my_workspace_ids))))";

/** Policies that differ from the normal one, exactly as Postgres prints them. Explain each. */
export const OTHER_POLICIES: Record<string, string[]> = {
  // The workspace is its own scope.
  workspaces: ["(id IN ( SELECT private.my_workspace_ids() AS my_workspace_ids))"],
  documents: [OWN_OR_LIBRARY],
  passages: [OWN_OR_LIBRARY],
};
