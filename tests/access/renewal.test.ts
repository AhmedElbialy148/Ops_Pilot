import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { requireSession } from "@/server/auth/session";

const NAME = "sb-stub-auth-token";
const session = (expiresAt: number) => ({
  access_token: "old", refresh_token: "r1", token_type: "bearer", expires_in: 3600, expires_at: expiresAt, user: { id: "u1" },
});
const cookie = `base64-${Buffer.from(JSON.stringify(session(1))).toString("base64url")}`;
const written = vi.hoisted(() => vi.fn());

vi.mock("next/headers", () => ({
  cookies: async () => ({ getAll: () => [{ name: NAME, value: cookie }], set: written }),
}));

const visit = () => proxy(new NextRequest("http://app.test/overview", { headers: { cookie: `${NAME}=${cookie}` } }));

function supabaseReplies(status: number, body: unknown = {}) {
  const stub = vi.fn(async () => Response.json(body, { status }));
  vi.stubGlobal("fetch", stub);
  return stub;
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://stub.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "key");
  vi.spyOn(console, "error").mockImplementation(() => {});
  written.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("saves a renewed session", async () => {
  supabaseReplies(200, session(Math.floor(Date.now() / 1000) + 3600));
  expect((await visit()).cookies.get(NAME)?.value).toBeTruthy();
});

for (const [reason, status] of [["rate limited", 429], ["down", 503]] as const) {
  it(`keeps the session, and answers in time, when Supabase is ${reason}`, async () => {
    const stub = supabaseReplies(status);
    const start = performance.now();
    expect((await visit()).headers.getSetCookie()).toEqual([]);
    if (status === 429) expect(stub).toHaveBeenCalledTimes(1);
    await expect(requireSession()).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(written).not.toHaveBeenCalled();
    expect(performance.now() - start).toBeLessThan(12_000);
  }, 15_000);
}

it("ends the session when Supabase rejects it", async () => {
  supabaseReplies(400, { error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" });
  expect((await visit()).cookies.get(NAME)?.value).toBe("");
});
