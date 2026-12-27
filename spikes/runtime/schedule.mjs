// Does a scheduled job run on this Supabase project? Creates one harmless job, then removes it.
// Usage: node --env-file=../../.env.local schedule.mjs
import pg from "pg";

const url = process.env.SPIKE_DATABASE_URL ?? "postgresql://postgres.pooler-dev:postgres@127.0.0.1:55429/postgres";
const pool = new pg.Pool({ connectionString: url, max: 1 });
const job = "opspilot_spike_probe";
await pool.query("create extension if not exists pg_cron");
await pool.query("select cron.schedule($1, '5 seconds', 'select 1')", [job]);
try {
  let runs = [];
  for (let i = 0; i < 10 && runs.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    ({ rows: runs } = await pool.query(
      "select d.status from cron.job_run_details d join cron.job j using (jobid) where j.jobname = $1 and d.status = 'succeeded'", [job]));
  }
  const { rows } = await pool.query("select extversion from pg_extension where extname = 'pg_cron'");
  console.log(`pg_cron ${rows[0].extversion}: ${runs.length} successful runs`);
} finally {
  await pool.query("select cron.unschedule($1)", [job]);
  await pool.end();
}
