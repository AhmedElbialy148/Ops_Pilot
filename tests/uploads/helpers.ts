import { adminClient, pool } from "@/server/db/privileged";
import type { DocumentItem } from "@/server/knowledge/documents";
import { HOST, type Guest } from "../access/helpers";
import { as, visitorOf } from "../runs/helpers";

export const textsOf = (init?: RequestInit): string[] =>
  JSON.parse(String(init?.body)).requests.map((one: { content: { parts: { text: string }[] } }) => one.content.parts[0]!.text);

/** What Google answers to a batch, with the same number everywhere. */
export const batchReply = (init?: RequestInit, value = 0.01) =>
  Response.json({ embeddings: textsOf(init).map(() => ({ values: Array(3072).fill(value) })) });

const address = `https://${HOST}/api/documents`;
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const headers = { host: HOST, origin: `https://${HOST}` };

/** The documents API, as this person's browser uses it. */
export function documentsOf(member: Pick<Guest, "browser">) {
  const act = <T>(work: () => Promise<T>) => visitorOf(member, work);
  const all = () => import("@/app/api/documents/route");
  return {
    list: async (): Promise<DocumentItem[]> => (await (await act(async () => (await all()).GET())).json()).items,
    own: async () => (await documentsOf(member).list()).filter(({ library }) => !library),
    /** Only stores the file. What comes after the reply waits in `finish`. */
    upload: (name: string, file: BodyInit | Buffer, more: Record<string, string> = {}) =>
      act(async () => (await all()).POST(new Request(`${address}?${new URLSearchParams({ name })}`, {
        method: "POST", headers: { ...headers, ...more }, body: file as BodyInit, duplex: "half",
      } as RequestInit))),
    retry: (id: string, more: Record<string, string> = {}) =>
      act(async () => (await import("@/app/api/documents/[id]/retry/route")).POST(new Request(address, { method: "POST", headers: { ...headers, ...more } }), params(id))),
    remove: (id: string, more: Record<string, string> = {}) =>
      act(async () => (await import("@/app/api/documents/[id]/route")).DELETE(new Request(address, { method: "DELETE", headers: { ...headers, ...more } }), params(id))),
    search: async (q: string) =>
      (await (await act(async () => (await import("@/app/api/knowledge/search/route")).GET(new Request(`https://${HOST}/api/knowledge/search?${new URLSearchParams({ q })}`)))).json())
        .items as { documentId: string; title: string; location: string; text: string; library: boolean }[],
    /** The work that waits for the end of a reply, in order. */
    scheduled: () => as(member).scheduled(),
  };
}

/** Uploads and processes a file. */
export async function added(member: Guest, name: string, file: string | Buffer): Promise<DocumentItem> {
  const documents = documentsOf(member);
  const reply = await documents.upload(name, file);
  if (reply.status !== 202) throw new Error(`Not stored: ${reply.status} ${await reply.text()}`);
  const { id } = await reply.json();
  await documents.scheduled().at(-1)!();
  return (await documents.own()).find((one) => one.id === id)!;
}

/** Everything that is stored for a workspace: rows, passages by document, and files. */
export async function storedFor(workspaceId: string) {
  const { rows: documents } = await pool().query("select id, status, attempt, failure from public.documents where workspace_id = $1 order by id", [workspaceId]);
  const { rows: passages } = await pool().query("select document_id, position, locator from public.passages where workspace_id = $1 order by 1, 2", [workspaceId]);
  const { data, error } = await adminClient().storage.from("documents").list(workspaceId);
  if (error) throw error;
  return { documents, passages, files: data.map(({ name }) => name).sort() };
}
