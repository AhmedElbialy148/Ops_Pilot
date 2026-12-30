import "server-only";
import { z } from "zod";
import { maskText } from "@/server/intake/mask";

/** Stored with each passage. Must match scripts/seed-library.mjs. */
export const EMBEDDING_MODEL = "gemini-embedding-001";
const DIMENSIONS = 3072;

const URL = `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:embedContent`;
/** For everything, including the second attempt: someone is waiting for the results. */
const TOTAL_MS = 4_000;
const ATTEMPT_MS = 2_500;
const PAUSE_MS = 200;

export type EmbeddingFailure = "timeout" | "network" | "refused" | "overloaded" | "invalid_reply" | "not_recorded" | "no_key";

/** The search still works without it, by words only. */
export class EmbeddingError extends Error {
  override name = "EmbeddingError";
  constructor(readonly code: EmbeddingFailure) {
    super(`No embedding: ${code}`);
  }
}

const replySchema = z.object({ embedding: z.object({ values: z.array(z.number()).length(DIMENSIONS) }) });

const isRecorded = () => process.env.AI_MODE === "recorded";

/** Whether asking makes sense at all. Check it before counting a guest's search. */
export const canEmbed = () => isRecorded() || Boolean(process.env.GOOGLE_API_KEY);

/** The meaning of a search text as numbers. Secrets that it contains are masked first. Fails with an EmbeddingError within TOTAL_MS. */
export async function embedQuery(typed: string): Promise<number[]> {
  const text = maskText(typed);
  if (isRecorded()) return recorded(text);
  const key = process.env.GOOGLE_API_KEY;
  if (!key) throw new EmbeddingError("no_key");

  const total = AbortSignal.timeout(TOTAL_MS);
  try {
    return await ask(text, key, total);
  } catch (error) {
    // Asking again helps with a short disturbance only. A used-up allowance (refused) lasts longer than that.
    if (!(error instanceof EmbeddingError) || !["timeout", "network", "overloaded"].includes(error.code)) throw error;
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    if (total.aborted) throw error;
    return ask(text, key, total);
  }
}

async function ask(text: string, key: string, total: AbortSignal): Promise<number[]> {
  let status: number;
  let body: string;
  try {
    const reply = await fetch(URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ content: { parts: [{ text }] }, taskType: "RETRIEVAL_QUERY" }),
      signal: AbortSignal.any([total, AbortSignal.timeout(ATTEMPT_MS)]),
      cache: "no-store",
    });
    status = reply.status;
    body = await reply.text();
  } catch (error) {
    throw new EmbeddingError(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network");
  }
  if (status >= 500) throw new EmbeddingError("overloaded");
  if (status !== 200) throw new EmbeddingError("refused");
  try {
    return replySchema.parse(JSON.parse(body)).embedding.values;
  } catch {
    throw new EmbeddingError("invalid_reply");
  }
}

/** Searches recorded with scripts/seed-library.mjs, so that the app and its tests run without a key. */
async function recorded(text: string): Promise<number[]> {
  const { queries } = (await import("../../../content/library/queries.json")).default;
  const known = new Map<string, string>(Object.entries(queries)).get(text.toLowerCase().replace(/\s+/g, " ").trim());
  if (!known) throw new EmbeddingError("not_recorded");
  const bytes = Uint8Array.from(Buffer.from(known, "base64"));
  return [...new Float32Array(bytes.buffer)];
}
