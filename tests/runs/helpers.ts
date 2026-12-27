import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { pool } from "@/server/db/privileged";
import { breakShop } from "@/server/demo-shop/shop";
import type { AskedQuestion } from "@/server/runs/ask";
import { advanceRun } from "@/server/runs/execute";
import type { Run } from "@/server/runs/run";
import type { StartedRun } from "@/server/runs/start";
import { current, HOST, newGuest, type Browser, type Guest } from "../access/helpers";

const visitor = new AsyncLocalStorage<Browser>();

/** What the routes gave to Next.js to do after the reply, by visitor. Nothing runs until a test asks for it. */
const scheduled = new WeakMap<Browser, (() => unknown)[]>();

/** For vi.mock("next/headers"): the cookies of whoever `as` names, so that tests can run at the same time. */
export const headersMock = () => ({ cookies: async () => visitor.getStore() ?? current.browser });
/** For vi.mock("next/server"). */
export const serverMock = async (original: () => Promise<object>) => ({
  ...(await original()), after(work: () => unknown) {
    const browser = visitor.getStore()!;
    scheduled.set(browser, [...(scheduled.get(browser) ?? []), work]);
  },
});

let entering: Promise<unknown> = Promise.resolve();

/** One at a time, because entering the demo writes to the shared browser. */
export function guest(): Promise<Guest> {
  const next = entering.then(() => newGuest());
  entering = next.catch(() => {});
  return next;
}

/** A member without limits, so that only the tests of the limits use up the runs of the day. */
export async function owner(): Promise<Guest> {
  const member = await guest();
  await pool().query("update public.workspaces set kind = 'owner', expires_at = null where id = $1", [member.workspaceId]);
  await pool().query("update public.memberships set role = 'owner' where user_id = $1", [member.userId]);
  return member;
}

export const failure = async (member: Guest, key = "payment-service") => (await breakShop(member.workspaceId, key)).incident!.id;

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (path: string, method: string, headers: Record<string, string> = {}, body?: BodyInit, signal?: AbortSignal) =>
  new Request(`https://${HOST}${path}`, {
    method, signal, body, headers: { host: HOST, ...(method === "POST" && { origin: `https://${HOST}` }), ...headers },
  });

/** Does `work` with the cookies of this visitor. */
export const visitorOf = <T>({ browser }: Pick<Guest, "browser">, work: () => Promise<T>) => visitor.run(browser, work);

export function as({ browser }: Pick<Guest, "browser">) {
  const act = <T>(work: () => Promise<T>) => visitor.run(browser, work);
  return {
    /** Work that waits for the end of a reply. */
    scheduled: () => scheduled.get(browser) ?? [],
    session: () => act(async () => (await import("@/app/api/session/route")).GET()),
    start: (incidentId: string, body?: BodyInit, headers?: Record<string, string>) =>
      act(async () => (await import("@/app/api/incidents/[id]/runs/route"))
        .POST(request(`/api/incidents/${encodeURIComponent(incidentId)}/runs`, "POST", headers, body), params(incidentId))),
    ask: (investigationId: string, question: unknown, headers?: Record<string, string>) =>
      act(async () => (await import("@/app/api/investigations/[id]/questions/route"))
        .POST(request("/api/investigations/x/questions", "POST", headers, JSON.stringify({ question })), params(investigationId))),
    read: (runId: string) =>
      act(async () => (await import("@/app/api/runs/[id]/route")).GET(request(`/api/runs/x`, "GET"), params(runId))),
    cancel: (runId: string, headers?: Record<string, string>) =>
      act(async () => (await import("@/app/api/runs/[id]/cancel/route")).POST(request(`/api/runs/x/cancel`, "POST", headers), params(runId))),
    events: (runId: string, lastEventId?: string, signal?: AbortSignal) =>
      act(async () => (await import("@/app/api/runs/[id]/events/route"))
        .GET(request(`/api/runs/x/events`, "GET", lastEventId === undefined ? {} : { "last-event-id": lastEventId }, undefined, signal), params(runId))),
  };
}

/** Starts a run of a new incident. */
export async function started(member: Guest, key?: string, body?: BodyInit): Promise<StartedRun> {
  const reply = await as(member).start(await failure(member, key), body);
  if (reply.status !== 202) throw new Error(`Not started: ${reply.status} ${await reply.text()}`);
  return reply.json();
}

/** An incident with a finished investigation by the recorded model. */
export async function investigated(member: Guest, key?: string): Promise<StartedRun> {
  const run = await started(member, key);
  await advanceRun({ workspaceId: member.workspaceId, runId: run.id });
  return run;
}

/** A question that waits for a server. */
export async function asked(member: Guest, investigationId: string, question: string): Promise<AskedQuestion> {
  const reply = await as(member).ask(investigationId, question);
  if (reply.status !== 202) throw new Error(`Not asked: ${reply.status} ${await reply.text()}`);
  return reply.json();
}

export type Received = { id: number; event: string; data: Record<string, unknown> };

/** Reads a stream to its end, or until `enough`. */
export async function received(reply: Response, enough: (event: Received) => boolean = () => false): Promise<Received[]> {
  const events: Received[] = [];
  const reader = reply.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) return events;
    text += value;
    const parts = text.split("\n\n");
    text = parts.pop()!;
    for (const part of parts) {
      const [, id, event, data] = /^id: (\d+)\nevent: (\w+)\ndata: (.*)$/.exec(part) ?? [];
      if (!id) continue;
      events.push({ id: Number(id), event: event!, data: JSON.parse(data!) });
      if (enough(events.at(-1)!)) {
        await reader.cancel();
        return events;
      }
    }
  }
}

export const readRun = async (member: Guest, runId: string): Promise<Run> => (await as(member).read(runId)).json();

export const stored = async (runId: string) =>
  (await pool().query("select status, segment, failure, lease_until, finished_at from public.runs where id = $1", [runId])).rows[0];

/** As if the server that holds the run had been silent for long. */
export const expireLease = (runId: string) =>
  pool().query("update public.runs set lease_until = clock_timestamp() - interval '1 second' where id = $1", [runId]);

export const savedStates = async (runId: string): Promise<number> =>
  (await pool().query(
    `select (select count(*) from langgraph.checkpoints where thread_id like $1)
          + (select count(*) from langgraph.checkpoint_blobs where thread_id like $1)
          + (select count(*) from langgraph.checkpoint_writes where thread_id like $1) as n`, [`%/run:${runId}`])).rows[0].n * 1;

/** Kills the server just before the given request to the database, counted from 1. */
export type Kill = { before: "save a step" | "save the state" | "save a tool call" | "end the run"; nth: number };

/** Advances the run in a server process of its own. Resolves with "killed", or with what the process printed. */
export function inOwnProcess(run: { workspaceId: string; runId: string }, kill?: Kill): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url)), JSON.stringify({ run, kill })], {
      env: process.env, stdio: ["ignore", "pipe", "pipe"],
    });
    let printed = "";
    child.stdout.on("data", (data) => (printed += data));
    child.stderr.on("data", (data) => (printed += data));
    child.on("error", reject);
    // Windows reports a killed process with exit code 1 and no signal, so the process says what it is about to do.
    child.on("exit", () => resolve(printed.trim()));
  });
}

const today = "(clock_timestamp() at time zone 'utc')::date";
export const runsToday = async (): Promise<number> =>
  (await pool().query(`select coalesce(max(guest_runs), 0) as n from public.usage_counters where day = ${today}`)).rows[0].n;
export const setRunsToday = (n: number) =>
  pool().query(`insert into public.usage_counters (day, guest_runs) values (${today}, $1)
                on conflict (day) do update set guest_runs = excluded.guest_runs`, [n]);

/**
 * The count of the day belongs to the whole database. Test files that use it take turns, and leave it as it was.
 * Call the returned function at the end.
 */
export async function borrowDailyCount(): Promise<() => Promise<void>> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query("select pg_advisory_lock(hashtext('tests:usage_counters'))");
  const before = await runsToday();
  return async () => {
    await setRunsToday(before);
    await client.end();
  };
}

export async function until(check: () => Promise<boolean> | boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("It did not happen in time.");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
