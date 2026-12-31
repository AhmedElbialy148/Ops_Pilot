import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGuest } from "@/server/auth/guest";
import { signInOwner } from "@/server/auth/owner";

vi.mock("@/server/db/privileged", () => {
  const query = async () => ({ rows: [{ id: "attempt", used: 0 }] });
  return { pool: () => ({ query }), transaction: (work: (db: object) => unknown) => work({ query }), adminClient: vi.fn() };
});

function supabaseReplies(status: number, body: object) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  return () => log.mock.calls.map(([line]) => JSON.parse(line));
}

beforeEach(() => {
  for (const name of ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "ADDRESS_HASH_SECRET"]) vi.stubEnv(name, "stub");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://stub.test");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("logs that anonymous sign-ins are off, and does not ask the visitor to try again", async () => {
  const logged = supabaseReplies(422, { code: 422, error_code: "anonymous_provider_disabled", msg: "Anonymous sign-ins are disabled" });
  await expect(createGuest(new Headers())).rejects.toMatchObject({ code: "provider_unavailable", detail: "The demo is turned off right now." });
  expect(logged()).toEqual([
    { level: "error", event: "sign_in_failed", step: "guest", status: 422, error: { name: "AuthApiError", code: "anonymous_provider_disabled" } },
  ]);
});

it("logs another failure of a guest's sign-in, without its message", async () => {
  const logged = supabaseReplies(500, { code: 500, error_code: "unexpected_failure", msg: "private detail" });
  await expect(createGuest(new Headers())).rejects.toMatchObject({ detail: "Sign-in is not available right now. Try again shortly." });
  expect(logged()).toMatchObject([{ event: "sign_in_failed", step: "guest", status: 500 }]);
  expect(JSON.stringify(logged())).not.toContain("private detail");
});

it("logs an owner's sign-in that Supabase could not check, but not a wrong password", async () => {
  const logged = supabaseReplies(500, { code: 500, error_code: "unexpected_failure", msg: "down" });
  await expect(signInOwner("a@b.test", "x", new Headers())).rejects.toMatchObject({ code: "provider_unavailable" });
  expect(logged()).toMatchObject([{ event: "sign_in_failed", step: "owner", status: 500 }]);
  expect(JSON.stringify(logged())).not.toContain("a@b.test");
  vi.restoreAllMocks();
  const quiet = supabaseReplies(400, { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" });
  await expect(signInOwner("a@b.test", "x", new Headers())).rejects.toMatchObject({ code: "unauthenticated" });
  expect(quiet()).toEqual([]);
});
