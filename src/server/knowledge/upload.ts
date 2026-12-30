import "server-only";
import path from "node:path";
import { z } from "zod";
import type { Session } from "@/server/auth/session";
import { pool, transaction } from "@/server/db/privileged";
import { describe, ProblemError } from "@/server/http/problem";
import { parse } from "@/server/http/validate";
import { deleteFile, deleteFiles, listFiles, saveFile } from "@/server/storage/documents";
import { readDocument, STALLED, type DocumentItem } from "./documents";
import type { Attempt } from "./process";
import { kindOf } from "./read-file";
import { MAX_DOCUMENTS, MAX_FILE_BYTES } from "./vocabulary";

type Owner = Pick<Session, "workspaceId">;
type Started = { document: DocumentItem; attempt: Attempt };

const NAME = "The file needs a name of 1 to 200 characters.";
const querySchema = z.strictObject({
  name: z.string(NAME).trim().min(1, NAME).max(200, NAME).refine((name) => !/[\0-\x1f\x7f]/.test(name), NAME),
});

/** Stores the file that is the body of this request. The caller then processes it. */
export async function uploadDocument({ workspaceId }: Owner, request: Request): Promise<Started> {
  const { name } = parse(querySchema, Object.fromEntries(new URL(request.url).searchParams));
  const bytes = await readBytes(request);
  const kind = bytes.length > 0 && kindOf(bytes);
  if (!kind) {
    const message = bytes.length === 0 ? "This file is empty." : "Only PDF files and Markdown files with UTF-8 text are supported.";
    throw new ProblemError("validation", message, { errors: [{ field: "file", message }] });
  }

  // The row first: every file then has a row that names it, and a row without its file can only fail.
  const title = path.parse(name).name || name;
  const id = await transaction(async (db) => {
    // Locked, so that uploads at the same time cannot pass the limit together.
    await db.query("select 1 from public.workspaces where id = $1 for no key update", [workspaceId]);
    const { rows: [row] } = await db.query(
      `insert into public.documents (workspace_id, title, source_name, status)
       select $1, $2, $3, 'processing' where (select count(*) from public.documents where workspace_id = $1) < ${MAX_DOCUMENTS}
       returning id`,
      [workspaceId, title, name],
    );
    if (!row) throw new ProblemError("storage_full", `There is room for ${MAX_DOCUMENTS} documents. Delete one first.`);
    return row.id as string;
  });
  const document = { workspaceId, id };
  try {
    await saveFile(document, bytes, kind === "pdf" ? "application/pdf" : "text/markdown");
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "document_not_stored", document: id, error: describe(error) }));
    await deleteDocument({ workspaceId }, id);
    throw new ProblemError("provider_unavailable", "The file could not be stored. Try again in a few minutes.");
  }
  const item = await readDocument(workspaceId, id);
  if (!item) {
    // Deleted while the file was on its way.
    await removeFile(document);
    throw notFound();
  }
  await removeLeftFiles(workspaceId);
  return { document: item, attempt: { ...document, attempt: 1 } };
}

/** Starts again with a document that failed or stalled. The caller then processes it. */
export async function retryDocument({ workspaceId }: Owner, id: string): Promise<Started> {
  requireId(id);
  // Of two retries at once, the second waits for the first and then finds the document in progress.
  const { rows: [row] } = await pool().query(
    `update public.documents set status = 'processing', failure = null, attempt = attempt + 1, progress_at = clock_timestamp()
     where workspace_id = $1 and id = $2 and (status = 'failed' or ${STALLED}) returning attempt`,
    [workspaceId, id],
  );
  const document = await readDocument(workspaceId, id);
  if (!document) throw notFound();
  if (!row) {
    throw new ProblemError("state_conflict",
      document.status === "ready" ? "This document is already searchable." : "This document is still being processed.", { current: document });
  }
  return { document, attempt: { workspaceId, id, attempt: row.attempt } };
}

/** The passages go with the row. Evidence keeps its own copy of the text. */
export async function deleteDocument({ workspaceId }: Owner, id: string): Promise<void> {
  requireId(id);
  const { rowCount } = await pool().query("delete from public.documents where workspace_id = $1 and id = $2", [workspaceId, id]);
  if (!rowCount) throw notFound();
  // Last: a file without a row is out of reach, but a searchable document without its file would be wrong.
  await removeFile({ workspaceId, id });
  await removeLeftFiles(workspaceId);
}

/**
 * Removes the files whose deletion failed earlier: they have no row any more. The files are listed before the rows are
 * read, because the row of an upload is made before its file. The other way round, a new file could look left over.
 * Never fails: the next upload or deletion tries again.
 */
async function removeLeftFiles(workspaceId: string) {
  try {
    const stored = await listFiles(workspaceId);
    const { rows } = await pool().query("select id from public.documents where workspace_id = $1", [workspaceId]);
    const left = stored.filter((name) => z.guid().safeParse(name).success && !rows.some(({ id }) => id === name));
    if (left.length) await deleteFiles(workspaceId, left);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "left_files_not_removed", error: describe(error) }));
  }
}

/** A file that stays behind has no row any more, which is how removeLeftFiles() recognises it. */
async function removeFile(document: { workspaceId: string; id: string }) {
  await deleteFile(document).catch((error: unknown) => {
    console.error(JSON.stringify({ level: "error", event: "document_file_left", document: document.id, error: describe(error) }));
  });
}

const notFound = () => new ProblemError("not_found", "Document not found.");

function requireId(id: string) {
  if (!z.guid().safeParse(id).success) throw notFound();
}

/** Counts the real bytes and stops at the limit, whatever Content-Length says. */
async function readBytes(request: Request): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_FILE_BYTES) {
      await reader.cancel();
      throw new ProblemError("too_large", "This file is larger than 4 MB.");
    }
    chunks.push(value);
  }
  return Uint8Array.from(Buffer.concat(chunks));
}
