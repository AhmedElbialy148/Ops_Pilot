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
