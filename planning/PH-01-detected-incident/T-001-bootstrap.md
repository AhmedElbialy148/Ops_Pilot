---
id: T-001
title: The empty app starts, and its checks run
status: pending
kind: bootstrap
requirements: ["R-01"]
depends_on: []
reads: ["docs/ARCHITECTURE.md","Project_Blueprint/ui/OpsPilot.html"]
writes: ["package.json","package-lock.json","tsconfig.json","next.config.ts","eslint.config.mjs","vitest.config.ts","playwright.config.ts",".gitignore",".env.example",".github","README.md","supabase/config.toml","src/app/layout.tsx","src/app/globals.css","src/app/page.tsx","src/app/api/health","src/server/http","src/server/db","src/components/ui","tests/smoke","scripts/dev.mjs"]
resources: ["lockfile"]
owner: null
attempt: 0
budget: 3
base: null
---
# T-001 — The empty app starts, and its checks run

## Outcome
A developer with Node.js and Docker runs one command and sees the OpsPilot landing page in the dark terminal style. The build, lint, type, unit, database and browser test commands exist and run in CI. Shared pieces that later tasks reuse are in place: the problem-details error helper, request validation, database clients (user-scoped and privileged) and the color and type tokens taken from the prototype. No product behaviour is included.

`.claude/` and `Project_Blueprint/` are not modified.

```mermaid
flowchart TD
  A["npm run dev:local"] --> B{"Docker and settings available?"}
  B -->|"no"| D["Stops and names what is missing"]
  B -->|"yes"| C["Local Supabase and the app start; health is 200"]
```

## Why it waits
Nothing: this is the first task.

## Acceptance
- [ ] AC-01 R-01 On a clean checkout, `npm ci` then `npm run dev:local` starts local Supabase and the app; `/` shows the product name and `GET /api/health` returns 200. Check: `npm run test:e2e -- smoke` (planned)
- [ ] AC-02 R-01 `npm run lint`, `npm run typecheck`, `npm run test`, `npm run test:db`, `npm run test:e2e`, `npm run perf` and `npm run build` all exist and pass locally and in CI. Check: CI run (planned)
- [ ] AC-03 R-01 (negative) With the database stopped, `GET /api/health` returns 503 problem details with code `provider_unavailable` and no connection details; a deliberately failing smoke test makes CI fail. Check: `npm run test:e2e -- smoke` (planned)

## Recovery
Revert the commit. No data exists.

## Evidence
