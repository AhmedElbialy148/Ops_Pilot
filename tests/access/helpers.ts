import { randomInt } from "node:crypto";
import { vi } from "vitest";
import { hashAddress } from "@/server/auth/client-address";
import { adminClient, pool } from "@/server/db/privileged";

/** Stands in for the browser's cookies. Test files mock `next/headers` to use the current one. */
export class Browser {
  readonly cookies = new Map<string, string>();
  getAll = () => [...this.cookies].map(([name, value]) => ({ name, value }));
  set = (name: string, value: string, options?: { maxAge?: number }) => {
    if (options?.maxAge === 0) this.cookies.delete(name);
    else this.cookies.set(name, value);
  };
  delete = (name: string) => this.cookies.delete(name);
}

export const current = { browser: new Browser() };

export const HOST = "opspilot.test";

/** A fresh address per test, so that limits from other tests and earlier runs do not interfere. */
export const newAddress = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

export async function enterDemo(address: string, headers: Record<string, string> = { origin: `https://${HOST}` }) {
  const { POST } = await import("@/app/api/session/guest/route");
  return POST(
    new Request(`https://${HOST}/api/session/guest`, {
      method: "POST",
      headers: { host: HOST, "x-forwarded-for": address, ...headers },
    }),
  );
}

export const readSession = async () => (await import("@/app/api/session/route")).GET();

export type Guest = { browser: Browser; userId: string; workspaceId: string; token: string };

const created = new Set<string>();

/**
 * Enters the demo as a new visitor and returns what an attacker could take from that browser. The recorded example is
 * taken out of the workspace, so that it is as empty as the owner's, unless the test says that it needs the example.
 */
export async function newGuest(address = newAddress(), { example = false } = {}): Promise<Guest> {
  const browser = new Browser();
  current.browser = browser;
  const reply = await enterDemo(address);
  if (reply.status !== 201) throw new Error(`Guest not created: ${reply.status}`);
  // Another test that switches the shared browser now would give this guest the cookies of someone else.
  if (current.browser !== browser) throw new Error("The browser was switched while a guest entered. Use visitorOf().");
  const token = tokenOf(browser);
  const userId = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub as string;
  created.add(userId);
  const { rows } = await pool().query("select workspace_id from public.memberships where user_id = $1", [userId]);
  const workspaceId: string = rows[0].workspace_id;
  if (!example) {
    for (const table of ["incidents", "log_events", "change_events"]) {
      await pool().query(`delete from public.${table} where workspace_id = $1`, [workspaceId]);
    }
  }
  return { browser, userId, workspaceId, token };
}

export function tokenOf(browser: Browser): string {
  const parts = browser.getAll().sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  const value = parts.map((part) => part.value).join("").replace(/^base64-/, "");
  return JSON.parse(Buffer.from(value, "base64url").toString()).access_token;
}

export async function removeCreatedGuests() {
  for (const id of created) {
    await pool().query(
      "delete from public.workspaces where id in (select workspace_id from public.memberships where user_id = $1)",
      [id],
    );
    await adminClient().auth.admin.deleteUser(id);
  }
  created.clear();
}

export async function attemptsFrom(address: string): Promise<number> {
  const { rows } = await pool().query(
    "select count(*)::int as n from public.guest_creation_attempts where address_hash = $1",
    [hashAddress(address)],
  );
  return rows[0].n;
}

/** Watches requests to Supabase Auth's sign-up, optionally changing what follows. */
export function watchSignups(after?: (userId: string) => Promise<void>, failSetSession = false) {
  const real = globalThis.fetch;
  const signups: { headers: Headers; userId?: string }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (failSetSession && url.endsWith("/auth/v1/user")) return Response.json({ msg: "down" }, { status: 500 });
    const reply = await real(input, init);
    if (url.includes("/auth/v1/signup")) {
      const { user } = (await reply.clone().json()) as { user?: { id: string } };
      signups.push({ headers: new Headers(init?.headers), userId: user?.id });
      if (user) await after?.(user.id);
    }
    return reply;
  });
  return signups;
}
