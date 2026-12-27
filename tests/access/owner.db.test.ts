import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signIn, signOut } from "@/app/(auth)/actions";
import { signInOwner } from "@/server/auth/owner";
import { adminClient, pool } from "@/server/db/privileged";
import { Browser, current, HOST, newGuest, readSession, removeCreatedGuests } from "./helpers";

const sent = { headers: new Headers() };

vi.mock("next/headers", async () => {
  const { current } = await import("./helpers");
  return { cookies: async () => current.browser, headers: async () => sent.headers };
});

const owner = { id: "", email: `owner-${randomUUID()}@opspilot.test`, password: "correct horse battery" };
const sameSite = { host: HOST, origin: `https://${HOST}` };
const otherSites: [string, Record<string, string>][] = [
  ["another site's Origin", { host: HOST, origin: "https://evil.test" }],
  ["no Origin", { host: HOST }],
];

beforeAll(async () => {
  const { data, error } = await adminClient().auth.admin.createUser({ ...owner, id: undefined, email_confirm: true });
  if (error) throw error;
  owner.id = data.user.id;
  await pool().query("select private.create_workspace($1, 'owner')", [owner.id]);
});
beforeEach(() => {
  current.browser = new Browser();
  sent.headers = new Headers(sameSite);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await pool().query(
    "delete from public.workspaces where id in (select workspace_id from public.memberships where user_id = $1)",
    [owner.id],
  );
  await adminClient().auth.admin.deleteUser(owner.id);
  await removeCreatedGuests();
});

function submit() {
  const form = new FormData();
  form.set("email", owner.email);
  form.set("password", owner.password);
  return signIn({}, form);
}

const signInsRecorded = async () =>
  (await pool().query("select 1 from public.audit_events where actor_id = $1 and action = 'owner_signed_in'", [owner.id]))
    .rowCount;

describe("the sign-in action", () => {
  it("signs the owner in from this site", async () => {
    // Next.js redirects by throwing.
    await expect(submit()).rejects.toMatchObject({ digest: expect.stringContaining("/overview") });
    expect(await (await readSession()).json()).toEqual({ role: "owner", expiresAt: null, runsLeft: null });
  });

  it.each(otherSites)("refuses the right password sent with %s", async (_name, headers) => {
    const before = await signInsRecorded();
    sent.headers = new Headers(headers);
    expect(await submit()).toMatchObject({ error: "This request did not come from OpsPilot." });
    expect(current.browser.cookies.size).toBe(0);
    expect(await signInsRecorded()).toBe(before);
  });
});

describe("the sign-out action", () => {
  it.each(otherSites)("keeps the session when sent with %s", async (_name, headers) => {
    await newGuest();
    sent.headers = new Headers(headers);
    await expect(signOut()).rejects.toMatchObject({ code: "forbidden" });
    expect((await readSession()).status).toBe(200);
  });

  it("still ends it in this browser, in time, when Supabase does not answer", async () => {
    await newGuest();
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      String(input instanceof Request ? input.url : input).includes("/logout") ? new Promise(() => {}) : real(input, init));
    const start = performance.now();
    await expect(signOut()).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
    expect(performance.now() - start).toBeLessThan(8_000);
    expect(current.browser.cookies.size).toBe(0);
  });

  it("ends the session from this site", async () => {
    await newGuest();
    await expect(signOut()).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
    expect(current.browser.cookies.size).toBe(0);
    expect((await readSession()).status).toBe(401);
  });
});

it("does not leave the browser signed in when the sign-in cannot be recorded", async () => {
  const database = pool();
  const query = database.query.bind(database) as (...args: unknown[]) => unknown;
  vi.spyOn(database, "query").mockImplementation(((...args: unknown[]) =>
    String(args[0]).includes("insert into public.audit_events")
      ? Promise.reject(new Error("write failed"))
      : query(...args)) as never);
  await expect(signInOwner(owner.email, owner.password, sent.headers)).rejects.toThrow("write failed");
  expect(current.browser.cookies.size).toBe(0);
});
