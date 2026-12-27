# OpsPilot

OpsPilot spots failures in application logs, investigates them with an AI agent, and links every claim to its evidence. Nothing is created until a person approves it.

**Status:** in development. The [roadmap](planning/ROADMAP.md) shows what is planned, and the task files under `planning/` show what is done.

Built with Next.js, LangGraph.js and Supabase as a single deployment.

## Run it locally

You need Node.js 22 or later and Docker.

```sh
npm ci
npm run dev:local
```

Open http://localhost:3100. The first start downloads the Supabase images and can take several minutes. To stop the database, run `npx supabase stop`.

Choose "Try the demo" to enter as a guest. To use the permanent owner workspace, create its account once with `npm run create-owner`, then sign in at `/sign-in`.

## Host it

Set the values in [.env.example](.env.example) and apply the migrations. In the Supabase dashboard:

- Turn on anonymous sign-ins.
- Turn on **IP address forwarding** under Authentication > Rate Limits. Otherwise all visitors share one sign-in limit.

To create the owner account, put the hosted values in `.env.production.local`, which git ignores, and run the setup command. It prints the target before it asks for the email and password:

```sh
node --env-file=.env.production.local scripts/create-owner.mjs
```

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

## Design

[Requirements](docs/PRD.md) · [Architecture](docs/ARCHITECTURE.md) · [API](docs/API.md) · [Data model](docs/DATABASE.md)
