# OpsPilot

OpsPilot spots failures in application logs and helps you find the cause. It is in development.

- **Works today:** private demo workspaces, a simulated shop you can break, automatic detection from its logs, an AI investigation that you can watch live and that links every claim to its evidence, follow-up questions, a record of how each investigation worked, tickets that are created only after a person approves them (as a table or a board), incident reports to download, a searchable runbook library that takes your own Markdown and PDF files, incidents and AI investigations from the logs of your own apps, and automatic deletion of demo workspaces after 24 hours.

The [roadmap](planning/ROADMAP.md) has the details. Built with Next.js and Supabase as a single deployment; the investigation runs on LangGraph.js.

## Run it locally

You need Node.js 22 or later and Docker.

```sh
npm ci
npm run dev:local
```

`npm run dev` starts only the app, with the settings in `.env.local`. If a required one is missing, it lists it and stops.

Open http://localhost:3100. The first start downloads the Supabase images and can take several minutes. To stop the database, run `npx supabase stop`.

Choose "Try the demo" to enter as a guest. To use the permanent owner workspace, create its account once with `npm run create-owner`, then sign in at `/sign-in`.

## Connect your own app

Sign in as the owner, open **Integrations** and follow [Connect an app](docs/guides/connect-an-app.md). The guide uses the small client in [examples/send-logs](examples/send-logs).

## Host it

Set the values in [.env.example](.env.example) and apply the migrations. In the Supabase dashboard:

- Turn on anonymous sign-ins.
- Turn on **IP address forwarding** under Authentication > Rate Limits. Otherwise all visitors share one sign-in limit.

To create the owner account, put the hosted values in `.env.production.local`, which git ignores, and run the setup command. It prints the target before it asks for the email and password:

```sh
node --env-file=.env.production.local scripts/create-owner.mjs
```

Load the shared runbook library, and run this again whenever its files change:

```sh
node --env-file=.env.production.local scripts/seed-library.mjs
```

For search by meaning, set `GOOGLE_API_KEY`. Demo visitors can use it only when `GUEST_RUNS_ENABLED` is `on`; check the provider's terms for your visitors' regions first. `GUEST_RUNS_PER_DAY` limits the investigations of all demo visitors together (30 unless set).

### The hourly job

The migrations schedule a job with `pg_cron`. It runs at minute 7 of every hour, and **what it deletes cannot be restored**:

1. It ends abandoned investigations. An approved one still gets its ticket.
2. It deletes demo workspaces older than 24 hours, with all their data and their anonymous user.
3. It deletes anonymous users without a workspace, and records of demo starts, that are older than an hour.
4. It deletes expired logs, in small batches. What does not fit into one run follows in the next hour.

It never deletes the owner's workspace, or an account that is not anonymous. Do not use the same Supabase project for another app with anonymous sign-ins: step 3 would delete its users.

Check that this returns one row:

```sql
select jobname, schedule, active from cron.job where jobname = 'opspilot-hourly';
```

To switch the job off, and on again with `true`:

```sql
select cron.alter_job(jobid, active := false) from cron.job where jobname = 'opspilot-hourly';
```

A migration that applies this job for the first time also switches it on. While it is off, expired demos stay locked, but nothing is deleted.

To see whether it works, read its last results. No demo should be more than 2 hours past its end. The reason why one could not be deleted is in the Postgres logs, as a warning:

```sql
select status, return_message, start_time from cron.job_run_details
where command = 'call private.run_hourly_jobs()' order by start_time desc limit 5;
select id, expires_at from public.workspaces where kind = 'guest' and expires_at < now() - interval '2 hours';
```

A result that says "canceling statement due to statement timeout" means that there was more to delete than fits into one run.

If `pg_cron` is missing or could not be set up, the migrations still apply with a warning. Let another scheduler run `call private.run_hourly_jobs();` every hour, directly and not inside a transaction. This job has not been tested on a hosted Supabase project yet.

One connected app may send 50,000 logs a day. Set `PROJECT_LOGS_PER_DAY` to change that, and mind the 500 MB of a free database.

In production mode the session cookie is sent only over HTTPS. Most browsers also allow it on `http://localhost`, but Safari does not.

The hourly guest limit trusts the `x-forwarded-for` header, which Vercel sets itself. Any other host must overwrite that header with the visitor's real address.

## Checks

| Command | What it checks |
|---|---|
| `npm run lint`, `npm run typecheck` | Code style and types |
| `npm run test` | Logic that needs no services |
| `npm run test:db` | Behavior against the local database (start it with `npx supabase start`) |
| `npm run test:e2e` | The app in a browser (run `npx playwright install chromium` once) |
| `npm run perf` | Response times |

The browser tests start the development server. To test the finished build, which is faster and needs less memory, run `npm run build` first and set `USE_BUILD=1`.

On Windows, run the tests from a path with an uppercase drive letter (`C:\`, not `c:\`). Vitest fails to start otherwise.

## Try the investigator from the command line

It breaks the simulated shop in a temporary workspace, investigates with the live AI model, prints the findings with their evidence, and deletes the workspace. It needs `GOOGLE_API_KEY` in `.env.local` and the local database.

```sh
node --env-file=.env.local scripts/investigate.mjs payment-service
```

## Design

[Requirements](docs/PRD.md) · [Architecture](docs/ARCHITECTURE.md) · [API](docs/API.md) · [Data model](docs/DATABASE.md)
