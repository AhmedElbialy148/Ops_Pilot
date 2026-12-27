// Compares free Gemini models on one realistic tool call, and checks the embedding size.
// Uses CALLS requests for each model.
// Usage: node --env-file=../../.env.local gemini.mjs
import { ChatGoogle } from "@langchain/google/node";
import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { tool } from "@langchain/core/tools";
import { z } from "zod";

const key = process.env.GOOGLE_API_KEY;
if (!key) throw new Error("Set GOOGLE_API_KEY in .env.local");
const MODELS = (process.env.SPIKE_MODELS ?? "gemini-3.8-flash,gemini-3.6-flash,gemini-4-hydrogen,gemini-helium,gemini-3.5-flash-lite").split(",");
const CALLS = Number(process.env.SPIKE_CALLS ?? 4);
const LIMIT_MS = 45_000; // for all calls to one model

const searchLogs = tool(async () => "ok", {
  name: "search_logs",
  description: "Search application logs of one service.",
  schema: z.object({ service: z.string(), query: z.string() }),
});

async function measure(id) {
  const model = new ChatGoogle({ model: id, apiKey: key, maxRetries: 0 }).bindTools([searchLogs]);
  const times = [];
  const errors = [];
  let tools = 0;
  let tokens;
  const end = Date.now() + LIMIT_MS;
  for (let i = 0; i < CALLS && Date.now() < end; i++) {
    const start = performance.now();
    try {
      const reply = await model.invoke("payment-service returns errors since 09:10. Search its logs for connection problems.", { signal: AbortSignal.timeout(end - Date.now()) });
      times.push(Math.round(performance.now() - start));
      if (reply.tool_calls?.[0]?.name === "search_logs") tools++;
      tokens ??= reply.usage_metadata?.total_tokens;
    } catch (error) {
      errors.push(String(error.message).replaceAll(key, "***").slice(0, 110));
    }
  }
  times.sort((a, b) => a - b);
  return { model: id, answered: `${times.length}/${CALLS}`, rightTool: tools, medianMs: times[Math.floor(times.length / 2)] ?? "-", slowestMs: times.at(-1) ?? "-", tokens: tokens ?? "-", errors: [...new Set(errors)].join(" | ") };
}

for (const result of await Promise.all(MODELS.map(measure))) console.log(JSON.stringify(result));

const vector = await new GoogleGenerativeAIEmbeddings({ model: "gemini-embedding-001", apiKey: key }).embedQuery("connection pool exhausted");
console.log(`embedding size: ${vector.length}`);
process.exit(0); // Aborted calls keep retrying inside the library.
