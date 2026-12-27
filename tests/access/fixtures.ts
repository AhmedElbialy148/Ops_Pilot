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
];

/** Tables that may exist without a workspace_id column. */
export const WITHOUT_WORKSPACE_ID = ["guest_creation_attempts", "workspaces"];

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
