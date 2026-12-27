import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canEmbed, embedQuery } from "@/server/ai/embeddings";
import { aiSettings } from "../../scripts/dev.mjs";

const googleSays = (...answers: ((init?: RequestInit) => Response | Promise<Response>)[]) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => answers.shift()!(init));
const good = () => Response.json({ embedding: { values: Array(3072).fill(0.5) } });
/** Never answers, until the caller gives up. */
const silent = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("asking Google", () => {
  const live = () => {
    vi.stubEnv("AI_MODE", "live");
    vi.stubEnv("GOOGLE_API_KEY", "secret-key");
  };

  it("sends the text once and keeps the key out of the address", async () => {
    live();
    const google = googleSays(good);
    expect(await embedQuery("pool size")).toHaveLength(3072);
    expect(google).toHaveBeenCalledTimes(1);
    const [url, init] = google.mock.calls[0]!;
    expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent");
    expect(new Headers(init!.headers).get("x-goog-api-key")).toBe("secret-key");
    expect(JSON.parse(String(init!.body))).toEqual({ content: { parts: [{ text: "pool size" }] }, taskType: "RETRIEVAL_QUERY" });
  });

  it("tries once more after a short disturbance, and not a third time", async () => {
    live();
    const google = googleSays(() => new Response("", { status: 503 }), good);
    expect(await embedQuery("x")).toHaveLength(3072);
    expect(google).toHaveBeenCalledTimes(2);
    google.mockClear().mockImplementation(async () => { throw new TypeError("fetch failed"); });
    await expect(embedQuery("x")).rejects.toMatchObject({ name: "EmbeddingError", code: "network" });
    expect(google).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a used-up allowance", () => new Response("", { status: 429 }), "refused"],
    ["a wrong key", () => new Response("secret-key is wrong", { status: 400 }), "refused"],
    ["text that is not JSON", () => new Response("<html>"), "invalid_reply"],
    ["a vector of another size", () => Response.json({ embedding: { values: [1, 2] } }), "invalid_reply"],
  ])("does not repeat after %s", async (_, answer, code) => {
    live();
    const google = googleSays(answer);
    const error = await embedQuery("x").catch((cause: unknown) => cause);
    expect(error).toMatchObject({ name: "EmbeddingError", code });
    expect(String(error)).not.toContain("secret-key");
    expect(google).toHaveBeenCalledTimes(1);
  });

  it("gives up within a few seconds when Google never answers", async () => {
    live();
    const google = googleSays(silent, silent);
    const start = performance.now();
    await expect(embedQuery("x")).rejects.toMatchObject({ code: "timeout" });
    expect(performance.now() - start).toBeLessThan(4_500);
    expect(google).toHaveBeenCalledTimes(2);
  }, 10_000);
});

describe("without a key", () => {
  it("says so, or uses recorded searches when told to", async () => {
    const google = googleSays();
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("AI_MODE", "");
    expect(canEmbed()).toBe(false);
    await expect(embedQuery("pool-size")).rejects.toMatchObject({ code: "no_key" });
    vi.stubEnv("AI_MODE", "recorded");
    expect(canEmbed()).toBe(true);
    expect(await embedQuery("  Pool-Size ")).toHaveLength(3072);
    await expect(embedQuery("something new")).rejects.toMatchObject({ code: "not_recorded" });
    expect(google).not.toHaveBeenCalled();
  });
});

it("chooses local AI settings: the process environment first, then the files, then what works without a key", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "opspilot-"));
  try {
    expect(aiSettings({}, folder)).toEqual({ AI_MODE: "recorded", GUEST_RUNS_ENABLED: "on" });
    writeFileSync(path.join(folder, ".env.local"), "GOOGLE_API_KEY=x\nGUEST_RUNS_ENABLED=off\nAI_MODE=\n");
    expect(aiSettings({}, folder)).toEqual({ AI_MODE: "live", GUEST_RUNS_ENABLED: "off" });
    expect(aiSettings({ AI_MODE: "recorded", GUEST_RUNS_ENABLED: "on" }, folder))
      .toEqual({ AI_MODE: "recorded", GUEST_RUNS_ENABLED: "on" });
  } finally {
    rmSync(folder, { recursive: true });
  }
});
