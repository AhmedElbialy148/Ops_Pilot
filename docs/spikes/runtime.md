# Can agent runs resume on the free hosting setup?

Task: T-003. Decision it informs: [ADR-001](../adr/ADR-001-single-deployment-resumable-runs.md). Date: 2026-12-27.

**Result so far:** yes, on Supabase's real pooler software running locally. Gemini works, but the larger free models were overloaded. The hosted Supabase project is not tested yet.

Versions: `@langchain/langgraph` 1.8.2, `@langchain/langgraph-checkpoint-postgres` 1.2.0, `pg` 8.23.1, Postgres 17, Supavisor 2.10.6 in transaction mode.

## Resuming after a killed process

Command: `node spikes/runtime/resume.mjs`. Each case kills a real process, then continues in a new one with `durability: "sync"`.

| Killed | Steps that ran, both processes | Outcome |
|---|---|---|
| In step 1 of 3 | one, one, two, three | Completed |
| In step 2 of 3 | one, two, two, three | Completed |
| In step 3 of 3 | one, two, three, three | Completed |
| Before the first checkpoint was saved | one, two, three | Completed, but only by starting from the original input. `invoke(null)` fails with `EmptyInputError` |
| In the action after an approval | one, two, three, act, act | Completed with the decision kept. Continuing once more ran nothing |

- Finished steps never ran again. The step that was cut off always did, so **every step's writes must be safe to repeat**.
- `setup()` works through the pooler and can be repeated. Tables stay in a private schema.
- 30 runs at once through 5 connections: 30 succeeded, with no prepared-statement errors.

Not yet repeated on the hosted pooler: set `SPIKE_DATABASE_URL` to its connection string. This must pass before the first deployment.

## Scheduled jobs

Command: `node spikes/runtime/schedule.mjs`. `pg_cron` 1.6.4 ran a job locally. Hosted Free plan: **not tested**.

## Guest sign-in limits

Supabase counts anonymous sign-ins by address, 30 an hour by default. When a server creates the guest, Supabase sees the server's address unless the visitor's is forwarded in `Sb-Forwarded-For` with a secret key, and the project has [IP address forwarding](https://supabase.com/docs/guides/auth/rate-limits/ip-forwarding) turned on. So without forwarding, all visitors would share one limit. Source: documentation; not tested on a hosted project.

## Gemini

Command: `node --env-file=.env.local spikes/runtime/gemini.mjs`. One realistic tool call, 4 attempts for each model, at most 45 seconds for each. Free tier, 2026-12-27, one run at one time of day:

| Model | Answered | Right tool | Median |
|---|---|---|---|
| `gemini-3.5-flash-lite` | 4 of 4 | 4 | 3.9 s |
| `gemini-3.6-flash` | 1 of 4 | 1 | 16.0 s |
| `gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-helium` | 0 of 4 | 0 | Timed out, or "high demand" |

- **Choice:** develop with `gemini-3.5-flash-lite`, as a setting. How well it reasons is measured in T-019.
- **Consequence:** overload is normal on the free tier. Calls need a time limit, bounded retries and a clear failure, as R-05 already requires.
- `gemini-embedding-001` returns 3,072 values.
- The account's request limits are shown only in Google AI Studio and are **not recorded yet**.

## Background work on Vercel

How long `after()` keeps running: **not tested**. It needs a deployment, which the owner has not approved.
