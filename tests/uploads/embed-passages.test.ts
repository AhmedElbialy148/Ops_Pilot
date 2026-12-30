import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { embedPassages } from "@/server/knowledge/embed-passages";
import { fakeGoogle } from "../knowledge/helpers";
import { batchReply, textsOf } from "./helpers";

beforeEach(() => vi.stubEnv("GOOGLE_API_KEY", "test-key"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const limit = (id: string) => Response.json({ error: { code: 429, details: [{ violations: [{ quotaId: id }] }] } }, { status: 429 });
const embed = (count: number, options: object = {}) =>
  embedPassages(Array.from({ length: count }, (_, n) => `text ${n}`), {
    until: Date.now() + 5_000, onProgress: async () => {}, limitPauseMs: 10, faultPauseMs: 10, ...options,
  });

describe("the embeddings of a document", () => {
  it("are asked for in batches and come back in order", async () => {
    let progress = 0;
    const requests = fakeGoogle((attempt, init) => batchReply(init, attempt));
    const { model, vectors } = await embed(120, { onProgress: async () => void progress++ });
    expect(model).toBe("gemini-embedding-001");
    expect(vectors.map(([first]) => first)).toEqual([...Array(50).fill(1), ...Array(50).fill(2), ...Array(20).fill(3)]);
    expect(requests.flatMap(({ init }) => textsOf(init))).toEqual(Array.from({ length: 120 }, (_, n) => `text ${n}`));
    expect(progress).toBe(3);
    // The key belongs in a header: addresses end up in logs.
    expect(requests[0]!.url).not.toContain("test-key");
    expect(JSON.parse(String(requests[0]!.init!.body)).requests[0]).toMatchObject({ model: "models/gemini-embedding-001", taskType: "RETRIEVAL_DOCUMENT" });
  });

  it("wait for the limit of the minute, and keep what is done", async () => {
    const requests = fakeGoogle((attempt, init) => (attempt === 2 ? limit("EmbedContentRequestsPerMinutePerProject") : batchReply(init)));
    expect((await embed(60)).vectors).toHaveLength(60);
    expect(requests.map(({ init }) => textsOf(init).length)).toEqual([50, 10, 10]);
  });

  it("give up at once at the limit of the day, and when waiting would take too long", async () => {
    const requests = fakeGoogle((attempt) => limit(attempt === 1 ? "EmbedContentRequestsPerDayPerProject" : "EmbedContentRequestsPerMinutePerProject"));
    await expect(embed(1)).rejects.toMatchObject({ code: "rate_limited" });
    await expect(embed(1, { limitPauseMs: 60_000 })).rejects.toMatchObject({ code: "rate_limited" });
    expect(requests).toHaveLength(2);
  });

  it("survive a short disturbance, but not a lasting one", async () => {
    let requests = fakeGoogle((attempt, init) => (attempt < 3 ? new Response(null, { status: 503 }) : batchReply(init)));
    expect((await embed(1)).vectors).toHaveLength(1);
    expect(requests).toHaveLength(3);
    vi.restoreAllMocks();
    requests = fakeGoogle(() => Response.json({ embeddings: [] }));
    await expect(embed(1)).rejects.toMatchObject({ code: "provider" });
    expect(requests).toHaveLength(3);
    vi.restoreAllMocks();
    requests = fakeGoogle(() => new Response(null, { status: 400 }));
    await expect(embed(1)).rejects.toMatchObject({ code: "provider" });
    expect(requests).toHaveLength(1);
  });

  it("need a key", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "");
    await expect(embed(1)).rejects.toMatchObject({ code: "no_key" });
  });

  it("stop when the document has gone to someone else", async () => {
    const requests = fakeGoogle((_, init) => batchReply(init));
    await expect(embed(1, { onProgress: () => Promise.reject(new Error("gone")) })).rejects.toThrow("gone");
    expect(requests).toHaveLength(0);
  });
});
