import "server-only";
import { adminClient } from "@/server/db/privileged";

const TIMEOUT_MS = 20_000;
/** For tidying up, which someone waits for and which can be done another time. */
const TIDY_TIMEOUT_MS = 5_000;

type Owned = { workspaceId: string; id: string };

const files = (timeoutMs = TIMEOUT_MS) => adminClient(timeoutMs).storage.from("documents");
/** From the server's own IDs only, never from the name of the file. */
const pathOf = ({ workspaceId, id }: Owned) => `${workspaceId}/${id}`;

/** Never replaces a file. */
export async function saveFile(document: Owned, bytes: Uint8Array, contentType: string): Promise<void> {
  const { error } = await files().upload(pathOf(document), bytes, { contentType, upsert: false });
  if (error) throw error;
}

/** Null when there is no such file. */
export async function readFile(document: Owned): Promise<Uint8Array | null> {
  const { data, error } = await files().download(pathOf(document));
  if (data) return new Uint8Array(await data.arrayBuffer());
  // Storage answers 400 for a missing file, and names 404 in the body.
  const { status, statusCode } = error as { status?: number; statusCode?: string };
  if (status === 404 || statusCode === "404") return null;
  throw error;
}

/** The IDs of the documents that have a file, at most 100. */
export async function listFiles(workspaceId: string): Promise<string[]> {
  const { data, error } = await files(TIDY_TIMEOUT_MS).list(workspaceId);
  if (error) throw error;
  return data.map(({ name }) => name);
}

export async function deleteFiles(workspaceId: string, ids: string[]): Promise<void> {
  const { error } = await files(TIDY_TIMEOUT_MS).remove(ids.map((id) => pathOf({ workspaceId, id })));
  if (error) throw error;
}

/** A file that is not there counts as deleted. */
export async function deleteFile(document: Owned): Promise<void> {
  const { error } = await files().remove([pathOf(document)]);
  if (error) throw error;
}
