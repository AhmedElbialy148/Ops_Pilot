/** Why Google, or the limit of this command, ended a run. */
export type Refusal = {
  /** `day` and `requests` need another start, `setup` needs the owner, and `minute` only time. */
  kind: "minute" | "day" | "requests" | "setup";
  waitSeconds: number;
};

const HOST = "generativelanguage.googleapis.com";
const USUAL_WAIT = 60;

/**
 * Counts every request to Google and sends none after `maxRequests`. It reads why a request was refused, which the app
 * does not keep. It changes nothing that the app sends or receives. Call `stop` at the end.
 */
export function watchGoogle(maxRequests: number) {
  const real = globalThis.fetch;
  const seen = { chat: 0, embedding: 0, refusedEmbeddings: 0, refusal: null as Refusal | null };
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== HOST) return real(input, init);
    const kind = url.pathname.includes(":embed") ? "embedding" : "chat";
    const refuse = (refusal: Refusal) => {
      if (kind === "chat") seen.refusal = refusal;
      else seen.refusedEmbeddings += 1;
    };
    if (seen.chat + seen.embedding >= maxRequests) {
      refuse({ kind: "requests", waitSeconds: 0 });
      return Response.json({ error: { code: 429, message: "The evaluation has reached its own limit of requests." } }, { status: 429 });
    }
    seen[kind] += 1;
    const reply = await real(input, init);
    if (reply.status >= 400 && reply.status < 500) {
      const refusal = readRefusal(reply.status, await reply.clone().text());
      if (refusal) refuse(refusal);
    }
    return reply;
  };
  return { seen, stop: () => void (globalThis.fetch = real) };
}
export type Watched = ReturnType<typeof watchGoogle>["seen"];

/** Null for a refusal of this one request, which counts as a failure of the run. */
export function readRefusal(status: number, body: string): Refusal | null {
  if (status === 429) {
    // As in src/server/knowledge/embed-passages.ts: the name of the quota tells.
    if (body.includes("PerDay")) return { kind: "day", waitSeconds: 0 };
    return { kind: "minute", waitSeconds: Number(/"retryDelay":\s*"(\d+)/.exec(body)?.[1] ?? USUAL_WAIT) + 1 };
  }
  // A wrong key or model name would otherwise look like 24 wrong answers.
  const setup = status === 401 || status === 403 || status === 404 || (status === 400 && /API[_ ]key/i.test(body));
  return setup ? { kind: "setup", waitSeconds: 0 } : null;
}
