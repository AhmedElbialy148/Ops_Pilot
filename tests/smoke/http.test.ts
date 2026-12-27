import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ProblemError, route } from "@/server/http/problem";
import { parse, readJson } from "@/server/http/validate";

const post = (body: string) => new Request("http://test.local", { method: "POST", body });

afterEach(() => vi.restoreAllMocks());

describe("problem details", () => {
  it("turns a known problem into its documented status and body", async () => {
    const reply = await route(async () => {
      throw new ProblemError("rate_limited", "Try again in 12 seconds.", { retryAfterSeconds: 12 });
    })();
    expect(reply.status).toBe(429);
    expect(reply.headers.get("content-type")).toBe("application/problem+json");
    expect(reply.headers.get("retry-after")).toBe("12");
    expect(await reply.json()).toMatchObject({ code: "rate_limited", status: 429 });
  });

  it("keeps replies out of shared caches unless the handler decides", async () => {
    const plain = await route(async () => Response.json({}))();
    expect(plain.headers.get("cache-control")).toBe("private, no-store");
    const chosen = await route(async () => new Response("", { headers: { "cache-control": "max-age=60" } }))();
    expect(chosen.headers.get("cache-control")).toBe("max-age=60");
  });

  it("hides the message of an unexpected error from the reply and the log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const reply = await route(async () => {
      throw new Error("password=hunter2 at db.internal");
    })();
    expect(reply.status).toBe(500);
    expect(await reply.text()).not.toContain("hunter2");
    expect(log.mock.calls.flat().join()).not.toContain("hunter2");
  });
});

describe("request validation", () => {
  const schema = z.strictObject({ title: z.string().min(1) });

  it("names each unknown field", () => {
    expect(() => parse(schema, { title: "x", workspaceId: "other" })).toThrowError(
      expect.objectContaining({
        code: "validation",
        extra: { errors: [{ field: "workspaceId", message: "This field is not accepted." }] },
      }),
    );
  });

  it("accepts a body at the size limit and refuses one byte more", async () => {
    await expect(readJson(post('"12345678"'), 10)).resolves.toBe("12345678");
    await expect(readJson(post('"123456789"'), 10)).rejects.toMatchObject({ code: "too_large" });
  });

  it("refuses malformed JSON", async () => {
    await expect(readJson(post("{"))).rejects.toMatchObject({ code: "bad_request" });
  });
});
