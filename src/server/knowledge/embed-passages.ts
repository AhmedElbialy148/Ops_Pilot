import "server-only";
import { z } from "zod";
import { EMBEDDING_MODEL } from "@/server/ai/embeddings";
import { DocumentFailure } from "./vocabulary";

const DIMENSIONS = 3072;
const URL = `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:batchEmbedContents`;
/** Full passages of one batch stay below what the free tier allows in a minute. */
const BATCH = 50;
const ATTEMPT_MS = 30_000;

export type Embedded = { model: string; vectors: number[][] };
type Options = {
  /** When to give up, in the time of Date.now(). */
  until: number;
  /** Called before each request. Stops the work by failing. */
  onProgress: () => Promise<void>;
  /** The free tier counts by the minute, so waiting helps. */
  limitPauseMs?: number;
  faultPauseMs?: number;
};

const replySchema = z.object({ embeddings: z.array(z.object({ values: z.array(z.number()).length(DIMENSIONS) })) });

/** The meaning of each text as numbers, in the same order. Fails with a DocumentFailure. */
export async function embedPassages(texts: string[], { until, onProgress, limitPauseMs = 30_000, faultPauseMs = 2_000 }: Options): Promise<Embedded> {
  if (process.env.AI_MODE === "recorded") {
    await onProgress();
    // Nothing is recorded for a new text. No search compares the numbers of another model, so it is found by its words.
    return { model: "recorded", vectors: texts.map(() => Array(DIMENSIONS).fill(1)) };
  }
  const key = process.env.GOOGLE_API_KEY;
  if (!key) throw new DocumentFailure("no_key");
  const vectors: number[][] = [];
  let faults = 0;
  while (vectors.length < texts.length) {
    await onProgress();
    const batch = texts.slice(vectors.length, vectors.length + BATCH);
    const answer = await ask(batch, key);
    if (Array.isArray(answer)) {
      vectors.push(...answer);
      continue;
    }
    const pause = answer === "limit" ? limitPauseMs : faultPauseMs;
    if (answer === "limit_of_the_day" || (answer === "limit" && Date.now() + pause > until)) throw new DocumentFailure("rate_limited");
    if (answer === "refused" || (answer === "fault" && (++faults > 2 || Date.now() + pause > until))) throw new DocumentFailure("provider");
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
  return { model: EMBEDDING_MODEL, vectors };
}

async function ask(texts: string[], key: string): Promise<number[][] | "limit" | "limit_of_the_day" | "refused" | "fault"> {
  let status: number;
  let body: string;
  try {
    const reply = await fetch(URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        requests: texts.map((text) => ({ model: `models/${EMBEDDING_MODEL}`, content: { parts: [{ text }] }, taskType: "RETRIEVAL_DOCUMENT" })),
      }),
      signal: AbortSignal.timeout(ATTEMPT_MS),
      cache: "no-store",
    });
    status = reply.status;
    body = await reply.text();
  } catch {
    return "fault";
  }
  if (status === 429) return body.includes("PerDay") ? "limit_of_the_day" : "limit";
  if (status >= 500) return "fault";
  if (status !== 200) return "refused";
  try {
    const { embeddings } = replySchema.parse(JSON.parse(body));
    return embeddings.length === texts.length ? embeddings.map(({ values }) => values) : "fault";
  } catch {
    return "fault";
  }
}
