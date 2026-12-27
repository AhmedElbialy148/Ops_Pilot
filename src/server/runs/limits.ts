import "server-only";
import type { PoolClient } from "pg";
import { ProblemError } from "@/server/http/problem";

/** In the lifetime of a guest's workspace. */
export const GUEST_RUNS = 3;
/** Of all guests together, in one UTC day, unless GUEST_RUNS_PER_DAY says otherwise. */
const GUEST_RUNS_PER_DAY = 30;

const dailyLimit = () => {
  const set = process.env.GUEST_RUNS_PER_DAY ?? "";
  return /^\d{1,6}$/.test(set) ? Number(set) : GUEST_RUNS_PER_DAY;
};

export const runsLeft = (role: "guest" | "owner", used: number) => (role === "guest" ? Math.max(0, GUEST_RUNS - used) : null);

/**
 * Counts one guest run, or refuses it. Call it in the transaction that adds the run, with the workspace locked for
 * update, so that simultaneous starts cannot pass a limit together and a run that is not added is not counted.
 */
export async function countGuestRun(db: Pick<PoolClient, "query">, workspaceId: string, used: number): Promise<void> {
  if (process.env.GUEST_RUNS_ENABLED !== "on") {
    throw new ProblemError("guest_runs_disabled", "Live runs are off. You can still open the sample investigation.");
  }
  // No Retry-After: waiting does not help.
  if (used >= GUEST_RUNS) throw new ProblemError("run_limit_reached", `You have used all ${GUEST_RUNS} demo runs.`);
  await db.query("update public.workspaces set runs_used = runs_used + 1 where id = $1", [workspaceId]);
  // Last, because all guests wait for each other here.
  const { rowCount } = await db.query(
    `insert into public.usage_counters as counter (day, guest_runs)
     select (clock_timestamp() at time zone 'utc')::date, 1 where $1::int > 0
     on conflict (day) do update set guest_runs = counter.guest_runs + 1 where counter.guest_runs < $1::int`,
    [dailyLimit()],
  );
  if (rowCount) return;
  const { rows: [{ wait }] } = await db.query(
    `select ceil(extract(epoch from date_trunc('day', now) + interval '1 day' - now))::int as wait
     from (select clock_timestamp() at time zone 'utc' as now) clock`);
  throw new ProblemError("daily_limit_reached", "Today's demo runs are used up.", { retryAfterSeconds: Math.max(1, wait) });
}
