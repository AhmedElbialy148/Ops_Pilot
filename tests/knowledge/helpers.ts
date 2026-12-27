import { vi } from "vitest";
import { pool } from "@/server/db/privileged";
import type { SearchResult } from "@/server/knowledge/search";
import { HOST } from "../access/helpers";

export async function search(query: Record<string, string> | string) {
  const { GET } = await import("@/app/api/knowledge/search/route");
  return GET(new Request(`https://${HOST}/api/knowledge/search?${new URLSearchParams(query)}`));
}

export async function find(q: string): Promise<SearchResult> {
  const reply = await search({ q });
  if (reply.status !== 200) throw new Error(`Search answered ${reply.status}`);
  return reply.json() as Promise<SearchResult>;
}

/** Uses the real adapter with a stand-in for Google. Returns the requests it received. */
export function fakeGoogle(answer: (attempt: number, init?: RequestInit) => Response | Promise<Response>) {
  vi.stubEnv("AI_MODE", "live");
  vi.stubEnv("GOOGLE_API_KEY", "test-key");
  const real = globalThis.fetch;
  const requests: { url: string; init?: RequestInit }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!new URL(url).hostname.endsWith("googleapis.com")) return real(input, init);
    requests.push({ url, init });
    return answer(requests.length, init);
  });
  return requests;
}

export const embeddingReply = (value = 0.01) => Response.json({ embedding: { values: Array(3072).fill(value) } });

export async function meaningSearchesUsed(workspaceId: string): Promise<number> {
  const { rows } = await pool().query("select embedded_searches_used as n from public.workspaces where id = $1", [workspaceId]);
  return rows[0].n;
}

/** A private document whose only passage has the given text. Returns the document's ID. */
export async function addDocument(workspaceId: string, body: string, status = "ready"): Promise<string> {
  const { rows } = await pool().query(
    `with document as (
       insert into public.documents (workspace_id, title, source_name, status)
       values ($1, 'Private notes', 'notes.md', $3) returning id, workspace_id, title
     ), passage as (
       insert into public.passages (document_id, workspace_id, position, document_title, locator, body, embedding, embedding_model)
       select id, workspace_id, 1, title, 'Summary', $2, array_fill(1, array[3072])::extensions.vector, 'gemini-embedding-001'
       from document
     ) select id from document`,
    [workspaceId, body, status],
  );
  return rows[0].id;
}
