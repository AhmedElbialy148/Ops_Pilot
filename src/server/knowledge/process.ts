import "server-only";
import { pool, transaction } from "@/server/db/privileged";
import { describe } from "@/server/http/problem";
import { readFile } from "@/server/storage/documents";
import { embedPassages } from "./embed-passages";
import { readPassages, type Passage } from "./read-file";
import { DocumentFailure, type FailureCode } from "./vocabulary";

/** Leaves time to save within the 300 seconds that a request may take. */
const EMBED_MS = 220_000;
/** Vectors are large, and one statement may take 10 seconds. */
const ROWS = 25;

/** One attempt at processing a document. A later attempt takes its rights away. */
export type Attempt = { workspaceId: string; id: string; attempt: number };

/** The document was deleted, or another attempt has taken over. */
class Replaced extends Error {
  override name = "Replaced";
}

const MINE = "workspace_id = $1 and id = $2 and attempt = $3 and status = 'processing'";
const mine = ({ workspaceId, id, attempt }: Attempt) => [workspaceId, id, attempt];

/** Makes a document searchable, or marks it as failed. It can stop at any point: nothing is searchable before the end. */
export async function processDocument(attempt: Attempt): Promise<void> {
  try {
    await moveOn(attempt);
    const bytes = await readFile(attempt);
    if (!bytes) throw new DocumentFailure("file_missing");
    const { title: ownTitle, passages } = await readPassages(bytes);
    const title = ownTitle?.slice(0, 200) ?? (await titleOf(attempt));
    const { model, vectors } = await embedPassages(
      // The same form as in scripts/seed-library.mjs.
      passages.map(({ locator, body }) => `${title}\n${locator}\n\n${body}`),
      { until: Date.now() + EMBED_MS, onProgress: () => moveOn(attempt) },
    );
    await finish(attempt, title, passages, model, vectors);
  } catch (error) {
    if (error instanceof Replaced) return;
    if (!(error instanceof DocumentFailure)) {
      console.error(JSON.stringify({ level: "error", event: "document_failed", document: attempt.id, error: describe(error) }));
    }
    await fail(attempt, error instanceof DocumentFailure ? error.code : "internal");
  }
}

async function moveOn(attempt: Attempt) {
  const { rowCount } = await pool().query(`update public.documents set progress_at = clock_timestamp() where ${MINE}`, mine(attempt));
  if (!rowCount) throw new Replaced();
}

async function titleOf(attempt: Attempt): Promise<string> {
  const { rows: [row] } = await pool().query(`select title from public.documents where ${MINE}`, mine(attempt));
  if (!row) throw new Replaced();
  return row.title;
}

const finish = (attempt: Attempt, title: string, passages: Passage[], model: string, vectors: number[][]) =>
  transaction(async (db) => {
    // Locks the document first: until this transaction ends, no other attempt can start.
    const { rowCount } = await db.query(
      `update public.documents set status = 'ready', title = $4, progress_at = clock_timestamp() where ${MINE}`, [...mine(attempt), title]);
    if (!rowCount) throw new Replaced();
    for (let start = 0; start < passages.length; start += ROWS) {
      const some = passages.slice(start, start + ROWS);
      await db.query(
        `insert into public.passages (workspace_id, document_id, position, document_title, locator, body, embedding, embedding_model)
         select $1, $2, $3 + n, $4, locator, body, embedding::extensions.vector, $5
         from unnest($6::text[], $7::text[], $8::text[]) with ordinality as t (locator, body, embedding, n)`,
        [attempt.workspaceId, attempt.id, start, title, model, some.map((p) => p.locator), some.map((p) => p.body),
          vectors.slice(start, start + ROWS).map((vector) => JSON.stringify(vector))],
      );
    }
  });

const fail = (attempt: Attempt, code: FailureCode) =>
  pool().query(`update public.documents set status = 'failed', failure = $4, progress_at = clock_timestamp() where ${MINE}`, [...mine(attempt), code]);
