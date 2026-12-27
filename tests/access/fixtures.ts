/**
 * What the isolation test needs to know about the database. A later task that adds a table edits only this file.
 *
 * A normal table has a workspace_id column and the policy
 *   using (workspace_id in (select private.my_workspace_ids()))
 * and needs only a row in ROWS, unless private.create_workspace() already adds one.
 */

/** SQL run for each test guest, with their workspace ID as $1. Every table members can read needs a row. */
export const ROWS: string[] = [];

/** Tables that may exist without a workspace_id column. */
export const WITHOUT_WORKSPACE_ID = ["guest_creation_attempts", "workspaces"];

/** Policies that differ from the normal one, exactly as Postgres prints them. Explain each. */
export const OTHER_POLICIES: Record<string, string[]> = {
  // The workspace is its own scope.
  workspaces: ["(id IN ( SELECT private.my_workspace_ids() AS my_workspace_ids))"],
};
