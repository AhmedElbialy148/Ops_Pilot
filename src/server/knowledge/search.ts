import "server-only";
import { z } from "zod";
import { canEmbed, EMBEDDING_MODEL, EmbeddingError, embedQuery } from "@/server/ai/embeddings";
import type { Session } from "@/server/auth/session";
import { pool } from "@/server/db/privileged";
import { parse } from "@/server/http/validate";

export const MAX_SEARCH_LENGTH = 200;
/** In the lifetime of a guest's workspace. */
const GUEST_MEANING_SEARCHES = 30;

const CANDIDATES = 20;
const RESULTS = 10;
/** Reciprocal rank fusion, with the value from Supabase's guide (ADR-003). */
const FUSION_K = 50;
/**
 * A nearest passage always exists, however unrelated. Measured with this model and library: unrelated searches stay
 * below a similarity of 0.57, and the right passages are above 0.67.
 */
const MAX_DISTANCE = 0.4;

const querySchema = z.strictObject({
  q: z.string("Enter 1 to 200 characters.").trim().min(1, "Enter 1 to 200 characters.")
    .max(MAX_SEARCH_LENGTH, "Enter 1 to 200 characters.")
    .refine((text) => !text.includes("\0"), "This text contains a character that cannot be searched."),
});

export type Passage = {
  id: string;
  documentId: string;
  title: string;
  /** Where the passage stands in the document, such as a heading. */
  location: string;
  text: string;
  /** From the shared library, not from the workspace's own documents. */
  library: boolean;
};

export type SearchResult = {
  /** Best match first. */
  items: Passage[];
  /** True when only words were compared, not meaning. */
  degraded: boolean;
};

/** `input` holds the raw query parameters. */
export async function searchKnowledge(session: Pick<Session, "workspaceId" | "role">, input: unknown): Promise<SearchResult> {
  const { q } = parse(querySchema, input);
  const embedding = await meaningOf(session, q);
  return { items: await findPassages(session.workspaceId, q, embedding), degraded: embedding === null };
}

/** Null when the search has to do without. */
async function meaningOf({ workspaceId, role }: Pick<Session, "workspaceId" | "role">, text: string) {
  if (!canEmbed()) return null;
  if (role !== "owner" && !(await countGuestSearch(workspaceId))) return null;
  try {
    return await embedQuery(text);
  } catch (error) {
    if (!(error instanceof EmbeddingError)) throw error;
    if (error.code !== "not_recorded") {
      console.warn(JSON.stringify({ level: "warn", event: "embedding_failed", reason: error.code }));
    }
    return null;
  }
}

/** Counted before the call and in one statement, so that simultaneous searches cannot pass the limit together. */
async function countGuestSearch(workspaceId: string): Promise<boolean> {
  if (process.env.GUEST_RUNS_ENABLED !== "on") return false;
  const { rowCount } = await pool().query(
    `update public.workspaces set embedded_searches_used = embedded_searches_used + 1
     where id = $1 and embedded_searches_used < $2`,
    [workspaceId, GUEST_MEANING_SEARCHES],
  );
  return rowCount === 1;
}

/** Passages of the workspace and the shared library. Without an embedding, only words are compared. */
export async function findPassages(workspaceId: string, text: string, embedding: number[] | null): Promise<Passage[]> {
  const { rows } = await pool().query(
    `with by_words as (
       select p.id, row_number() over (order by ts_rank(p.search, private.search_query($2)) desc, p.id) as place
       from public.passages p join public.documents d on d.id = p.document_id
       where (p.workspace_id = $1 or p.workspace_id is null) and d.status = 'ready'
         and p.search @@ private.search_query($2)
       order by place limit ${CANDIDATES}
     ), nearest as (
       select p.id, p.embedding operator(extensions.<=>) $3::extensions.vector as distance
       from public.passages p join public.documents d on d.id = p.document_id
       where $3::text is not null and (p.workspace_id = $1 or p.workspace_id is null) and d.status = 'ready'
         and p.embedding_model = $4
       order by distance, p.id limit ${CANDIDATES}
     ), by_meaning as (
       select id, row_number() over (order by distance, id) as place from nearest where distance < ${MAX_DISTANCE}
     ), best as (
       select id, sum(1.0 / (${FUSION_K} + place)) as score
       from (select * from by_words union all select * from by_meaning) candidates
       group by id order by score desc, id limit ${RESULTS}
     )
     select p.id, p.document_id, p.document_title, p.locator, p.body, p.workspace_id is null as library
     from best join public.passages p on p.id = best.id
     order by best.score desc, p.id`,
    [workspaceId, text, embedding && JSON.stringify(embedding), EMBEDDING_MODEL],
  );
  return rows.map(({ id, document_id, document_title, locator, body, library }) => ({
    id, documentId: document_id, title: document_title, location: locator, text: body, library,
  }));
}
