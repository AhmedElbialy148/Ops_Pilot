import { afterAll, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { breakShop } from "@/server/demo-shop/shop";
import { SCENARIOS } from "@/server/demo-shop/scenarios";
import { GUEST_RUNS } from "@/server/runs/limits";
import { newGuest, removeCreatedGuests, type Guest } from "../access/helpers";
import { alone, checkpointsOf, deleteGuest, guestFor } from "../cleanup/helpers";
import { connected, countIn } from "../projects/helpers";
import { owner, proposed } from "../runs/helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

const GUESTS = 30;
/** As FAILURES_PER_GUEST in src/server/demo-shop/shop.ts. */
const FAILURES = 100;
const DAYS = 14;
/** A-02 in docs/DISCOVERY.md: lines a day, of about 500 bytes. */
const LINES = 10_000;
const LIMIT_MB = 400;

let me: Guest;
afterAll(async () => {
  await alone((client) => client.query("delete from public.log_events where workspace_id = $1", [me.workspaceId]));
  await removeCreatedGuests();
  await alone((client) => client.query("vacuum public.log_events"));
}, 120_000);

const sizeMb = async () => Number((await pool().query("select pg_database_size(current_database()) as bytes")).rows[0].bytes) / 1024 ** 2;

/** All that a guest can store: every failure opens an incident of its own, and each run keeps its saved state. */
async function fullGuest(): Promise<Guest> {
  const guest = await newGuest(undefined, { example: true });
  // As an owner meanwhile, whose runs do not count for the day.
  await pool().query("update public.workspaces set kind = 'owner', expires_at = null where id = $1", [guest.workspaceId]);
  await pool().query("update public.memberships set role = 'owner' where user_id = $1", [guest.userId]);
  for (const key of ["payment-service", "sign-in", "product-images"].slice(0, GUEST_RUNS)) await proposed(guest, key);
  for (let n = GUEST_RUNS; n < FAILURES; n++) {
    // The next failure of a service opens a new incident only after the last one was closed.
    await pool().query("update public.incidents set status = 'closed', closed_at = clock_timestamp() where workspace_id = $1 and status in ('open', 'investigating')", [guest.workspaceId]);
    // Only so many failures are allowed in a few minutes.
    if (n % 8 === 0) await pool().query("update public.intake_batches set received_at = received_at - interval '10 minutes' where workspace_id = $1", [guest.workspaceId]);
    await breakShop(guest.workspaceId, SCENARIOS[n % SCENARIOS.length]!.key);
  }
  return guest;
}

it(`stays under ${LIMIT_MB} MB with ${GUESTS} full guests and ${DAYS} days of logs, and deletes each guest quickly`, async () => {
  const before = await sizeMb();
  me = await owner();
  const app = await connected(me, { logRetentionDays: DAYS });
  await alone((client) => client.query(
    `insert into public.log_events (workspace_id, project_id, service, level, message, attributes, occurred_at, received_at)
     select $1, $2, (array['web', 'api', 'worker'])[1 + n % 3], case when n % 50 = 0 then 'error' when n % 10 = 0 then 'warn' else 'info' end,
            'GET /orders/' || n || ' answered in ' || n % 900 || ' ms ' || repeat(md5(n::text) || ' ', 7),
            jsonb_build_object('requestId', gen_random_uuid(), 'route', '/orders/:id', 'status', 200, 'userAgent', repeat(md5(n::text), 3)),
            at, at + interval '2 seconds'
     from generate_series(1, $3::int) n, lateral (select now() - n * interval '1 day' / $4::int as at) time`,
    [me.workspaceId, app.id, DAYS * LINES, LINES]));
  await alone((client) => client.query(
    `insert into public.intake_batches (workspace_id, project_id, batch_id, received_at)
     select $1, $2, gen_random_uuid(), now() - n * interval '3 minutes' from generate_series(1, 7 * 480) n`, [me.workspaceId, app.id]));
  const { rows: [{ bytes }] } = await pool().query("select avg(octet_length(message) + octet_length(attributes::text))::int as bytes from public.log_events where project_id = $1", [app.id]);
  expect(bytes).toBeGreaterThan(450);
  const withLogs = await sizeMb();

  const guests: Guest[] = [];
  for (let n = 0; n < GUESTS; n++) guests.push(await fullGuest());
  const one = guests[0]!.workspaceId;
  // The recorded example is an incident too.
  expect(await countIn("incidents", "workspace_id", one)).toBe(FAILURES + 1);
  expect(await countIn("intake_batches", "workspace_id", one)).toBe(FAILURES);
  expect(await checkpointsOf(one)).toBeGreaterThan(0);
  const full = await sizeMb();

  const times: number[] = [];
  for (const guest of guests) {
    await guestFor(guest, "-1 second");
    const start = performance.now();
    expect(await deleteGuest(guest.workspaceId)).toBe(true);
    times.push(performance.now() - start);
  }
  const slowest = Math.max(...times);
  console.log(`database: ${before.toFixed(0)} MB before, ${withLogs.toFixed(0)} MB with logs of about ${bytes} bytes, ${full.toFixed(0)} MB with the guests; `
    + `deleting a guest took at most ${slowest.toFixed(0)} ms, all of them ${(times.reduce((a, b) => a + b) / 1000).toFixed(1)} s`);
  expect(full, "of the whole database. Data of other tests counts too: npx supabase db reset").toBeLessThan(LIMIT_MB);
  // All of them have to fit into the time of the job.
  expect(slowest).toBeLessThan(1_500);
}, 600_000);
