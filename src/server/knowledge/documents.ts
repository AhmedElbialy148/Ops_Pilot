import "server-only";
import { pool } from "@/server/db/privileged";
import { FAILURES, type FailureCode } from "./vocabulary";

export type DocumentItem = {
  id: string;
  title: string;
  /** Part of the shared library, which nobody can change. */
  library: boolean;
  /** Null for the library. */
  fileName: string | null;
  status: "processing" | "ready" | "failed";
  /** Only for a failed document. `again` is false when a retry cannot help. */
  failure: { code: FailureCode; text: string; again: boolean } | null;
  createdAt: string;
};

/** Processing that has not moved on for this long has stopped. Decided when read, so it needs no job. */
export const STALLED = "(status = 'processing' and progress_at <= clock_timestamp() - interval '10 minutes')";

const COLUMNS = `id, title, workspace_id is null as library, source_name, created_at,
  case when ${STALLED} then 'failed' else status end as status,
  case when ${STALLED} then 'stalled' else failure end as failure`;

type Row = Pick<DocumentItem, "id" | "title" | "library" | "status"> & { source_name: string; failure: string | null; created_at: Date };

function itemOf({ id, title, library, source_name, status, failure, created_at }: Row): DocumentItem {
  const code = failure && failure in FAILURES ? (failure as FailureCode) : "internal";
  return {
    id, title, library, fileName: library ? null : source_name, status,
    failure: status === "failed" ? { code, ...FAILURES[code] } : null,
    createdAt: created_at.toISOString(),
  };
}

/** The shared library and the workspace's own documents, by title. */
export async function listDocuments(workspaceId: string): Promise<DocumentItem[]> {
  const { rows } = await pool().query(
    `select ${COLUMNS} from public.documents where workspace_id = $1 or workspace_id is null order by library, title, id`,
    [workspaceId],
  );
  return rows.map(itemOf);
}

/** One of the workspace's own documents. */
export async function readDocument(workspaceId: string, id: string): Promise<DocumentItem | null> {
  const { rows: [row] } = await pool().query(
    `select ${COLUMNS} from public.documents where workspace_id = $1 and id = $2`, [workspaceId, id]);
  return row ? itemOf(row) : null;
}

export type LibraryDocument = { id: string; title: string; passages: { location: string; text: string }[] };

/** The shared library with its full text. It is the same for every member. */
export async function readLibrary(): Promise<LibraryDocument[]> {
  const { rows } = await pool().query(
    `select d.id, d.title,
            jsonb_agg(jsonb_build_object('location', p.locator, 'text', p.body) order by p.position) as passages
     from public.documents d join public.passages p on p.document_id = d.id
     where d.workspace_id is null and d.status = 'ready'
     group by d.id order by d.title`,
  );
  return rows;
}
