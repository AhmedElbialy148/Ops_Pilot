import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashAddress } from "@/server/auth/client-address";
import { requireOwner } from "@/server/auth/session";
import { pool } from "@/server/db/privileged";
import {
  attemptsFrom, Browser, current, enterDemo, HOST, newAddress, newGuest, readSession, removeCreatedGuests, tokenOf,
  watchSignups,
} from "./helpers";

vi.mock("next/headers", async () => {
  const { current } = await import("./helpers");
  return { cookies: async () => current.browser };
});

beforeEach(() => {
  current.browser = new Browser();
});
afterEach(() => vi.restoreAllMocks());
afterAll(removeCreatedGuests);

const userExists = async (id: string) =>
  (await pool().query("select 1 from auth.users where id = $1", [id])).rowCount === 1;

describe("entering the demo", () => {
  it("creates one anonymous user, one 24-hour workspace, one membership and one demo project", async () => {
    const signups = watchSignups();
    const { userId, workspaceId } = await newGuest();
    expect(signups).toHaveLength(1);
    const { rows } = await pool().query(
      `select u.is_anonymous, w.kind, m.role, w.runs_used,
              extract(epoch from w.expires_at - w.created_at)::int as lifetime,
              (select count(*)::int from public.memberships where user_id = u.id) as memberships,
              (select json_agg(json_build_object('name', name, 'kind', kind)) from public.projects
                where workspace_id = w.id) as projects
       from auth.users u join public.memberships m on m.user_id = u.id
       join public.workspaces w on w.id = m.workspace_id where u.id = $1 and w.id = $2`,
      [userId, workspaceId],
    );
    expect(rows).toEqual([{
      is_anonymous: true, kind: "guest", role: "guest", runs_used: 0, lifetime: 24 * 60 * 60, memberships: 1,
      projects: [{ name: "Demo shop", kind: "demo" }],
    }]);
  });

  it("replies with the role, expiry and remaining runs, and the new session answers the same", async () => {
    const reply = await enterDemo(newAddress());
    const body = await reply.json();
    expect(reply.status).toBe(201);
    expect(reply.headers.get("cache-control")).toContain("no-store");
    expect(body).toEqual({ role: "guest", expiresAt: expect.any(String), runsLeft: 3 });
    const session = await readSession();
    expect(session.status).toBe(200);
    expect(await session.json()).toEqual(body);
  });

  it.each([
    ["no Origin", {}],
    ["another site's Origin", { origin: "https://evil.test" }],
    ["an opaque Origin", { origin: "null" }],
    ["an Origin that only starts the same", { origin: `https://${HOST}.evil.test` }],
  ])("refuses a request with %s and changes nothing", async (_name, headers) => {
    const signups = watchSignups();
    const address = newAddress();
    const reply = await enterDemo(address, headers as Record<string, string>);
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject({ code: "forbidden" });
    expect(signups).toHaveLength(0);
    expect(await attemptsFrom(address)).toBe(0);
    expect(current.browser.cookies.size).toBe(0);
  });
});

describe("the hourly limit", () => {
  it("lets 5 of 8 simultaneous requests from one address through, and another address still succeeds", async () => {
    const signups = watchSignups();
    const address = newAddress();
    const replies = await Promise.all(Array.from({ length: 8 }, () => enterDemo(address)));
    expect(replies.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 201, 429, 429, 429]);
    // Refused requests never reached Supabase, and each accepted one has exactly one workspace.
    expect(signups).toHaveLength(5);
    const { rows } = await pool().query("select user_id from public.memberships where user_id = any($1)", [
      signups.map((s) => s.userId),
    ]);
    expect(rows).toHaveLength(5);

    const refused = replies.find((r) => r.status === 429)!;
    expect(await refused.json()).toMatchObject({ code: "rate_limited" });
    const wait = Number(refused.headers.get("retry-after"));
    expect(wait).toBeGreaterThan(3500);
    expect(wait).toBeLessThanOrEqual(3600);

    expect((await enterDemo(newAddress())).status).toBe(201);
  });

  it("stores a keyed hash instead of the address, and deletes rows older than an hour", async () => {
    const address = newAddress();
    const old = `old-${address}`;
    const recent = `recent-${address}`;
    await pool().query(
      `insert into public.guest_creation_attempts (address_hash, created_at)
       values ($1, now() - interval '61 minutes'), ($2, now() - interval '59 minutes')`,
      [old, recent],
    );
    await newGuest(address);
    const { rows } = await pool().query("select * from public.guest_creation_attempts");
    const hashes = rows.map((row) => row.address_hash);
    expect(hashes).toContain(hashAddress(address));
    expect(hashes).toContain(recent);
    expect(hashes).not.toContain(old);
    expect(JSON.stringify(rows.filter((row) => row.address_hash !== recent))).not.toContain(address);

    const before = hashAddress(address);
    vi.stubEnv("ADDRESS_HASH_SECRET", "another key");
    expect(hashAddress(address)).not.toBe(before);
    vi.unstubAllEnvs();
    await pool().query("delete from public.guest_creation_attempts where address_hash = $1", [recent]);
  });
});

describe("Supabase Auth", () => {
  it("receives the visitor's address with the secret key, while the browser gets the guest's own session", async () => {
    const signups = watchSignups();
    const address = newAddress();
    const guest = await newGuest(address);
    expect(signups[0]!.headers.get("sb-forwarded-for")).toBe(address);
    expect(signups[0]!.headers.get("apikey")).toBe(process.env.SUPABASE_SECRET_KEY);
    expect(JSON.parse(Buffer.from(tokenOf(guest.browser).split(".")[1]!, "base64url").toString())).toMatchObject({
      role: "authenticated", is_anonymous: true, sub: signups[0]!.userId,
    });
    const cookies = JSON.stringify(guest.browser.getAll().map((c) => Buffer.from(c.value.replace("base64-", ""), "base64url").toString()));
    expect(cookies).not.toContain(process.env.SUPABASE_SECRET_KEY);
  });
});

describe("a failure while entering", () => {
  it("leaves no user or workspace when the workspace cannot be created", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The user already has a membership, so the workspace step breaks a unique rule and rolls back.
    const signups = watchSignups(async (id) => {
      await pool().query("select private.create_workspace($1, 'guest')", [id]);
    });
    const reply = await enterDemo(newAddress());
    expect(reply.status).toBe(500);
    await expectNothingLeft(signups[0]!.userId!);
  });

  it("leaves no user or workspace when the session cannot be saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const signups = watchSignups(undefined, true);
    const reply = await enterDemo(newAddress());
    expect(reply.status).toBe(503);
    await expectNothingLeft(signups[0]!.userId!);
  });

  it("does not use up the hourly limit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const address = newAddress();
    watchSignups(undefined, true);
    for (let i = 0; i < 5; i++) expect((await enterDemo(address)).status).toBe(503);
    vi.restoreAllMocks();
    expect(await attemptsFrom(address)).toBe(0);
    expect((await enterDemo(address)).status).toBe(201);
    expect(await attemptsFrom(address)).toBe(1);
  });

  async function expectNothingLeft(userId: string) {
    expect(await userExists(userId)).toBe(false);
    const { rowCount } = await pool().query(
      "select 1 from public.workspaces w join public.audit_events a on a.workspace_id = w.id where a.actor_id = $1",
      [userId],
    );
    expect(rowCount).toBe(0);
    expect(current.browser.cookies.size).toBe(0);
  }
});

describe("the current session", () => {
  it("is refused when there is none, or when the cookie is invented", async () => {
    expect((await readSession()).status).toBe(401);
    const { browser } = await newGuest();
    const forged = new Browser();
    for (const { name, value } of browser.getAll()) {
      const session = Buffer.from(value.replace(/^base64-/, ""), "base64url").toString();
      const broken = session.replace(/("access_token":"[^".]+\.[^".]+\.)[^"]+/, "$1AAAA");
      expect(broken).not.toBe(session);
      forged.cookies.set(name, `base64-${Buffer.from(broken).toString("base64url")}`);
    }
    current.browser = forged;
    const reply = await readSession();
    expect(reply.status).toBe(401);
    expect(await reply.json()).toMatchObject({ code: "unauthenticated" });
  });

  it("does not let a guest use owner-only operations", async () => {
    const guest = await newGuest();
    await expect(requireOwner()).rejects.toMatchObject({ code: "forbidden" });
    await pool().query("update public.memberships set role = 'owner' where user_id = $1", [guest.userId]);
    await expect(requireOwner()).resolves.toMatchObject({ workspaceId: guest.workspaceId, role: "owner" });
  });
});
