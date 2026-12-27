import "server-only";
import { pool } from "@/server/db/privileged";

export type DocumentItem = {
  id: string;
  title: string;
  /** Part of the shared library, which nobody can change. */
  library: boolean;
  status: "processing" | "ready" | "failed";
  createdAt: string;
};

/** The shared library and the workspace's own documents, by title. */
export async function listDocuments(workspaceId: string): Promise<DocumentItem[]> {
  const { rows } = await pool().query(
    `select id, title, workspace_id is null as library, status, created_at
     from public.documents where workspace_id = $1 or workspace_id is null
     order by library, title, id`,
    [workspaceId],
  );
  return rows.map(({ id, title, library, status, created_at }) => ({
    id, title, library, status, createdAt: created_at.toISOString(),
  }));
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
