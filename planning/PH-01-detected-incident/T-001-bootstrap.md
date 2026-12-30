---
id: T-001
title: The empty app starts, and its checks run
status: completed
kind: bootstrap
requirements: ["R-01"]
depends_on: []
reads: ["docs/ARCHITECTURE.md","docs/API.md","Project_Blueprint/ui/OpsPilot.html"]
writes: ["package.json","package-lock.json","tsconfig.json","next.config.ts","eslint.config.mjs","vitest.config.ts","playwright.config.ts",".gitignore",".gitattributes",".env.example",".github","README.md","supabase/config.toml","src/app/layout.tsx","src/app/globals.css","src/app/page.tsx","src/app/api/health","src/server/http","src/server/db","src/components/ui","tests/smoke","scripts/dev.mjs"]
resources: ["lockfile"]
owner: null
attempt: 1
budget: 3
base: 6abf423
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
- [x] AC-01 R-01 On a clean checkout, `npm ci` then `npm run dev:local` starts local Supabase and the app; `/` shows the product name and `GET /api/health` returns 200. Check: `npm run test:e2e -- smoke` (planned)
- [x] AC-02 R-01 `npm run lint`, `npm run typecheck`, `npm run test`, `npm run test:db`, `npm run test:e2e`, `npm run perf` and `npm run build` all exist and pass locally, and the CI workflow runs each of them. The first run on GitHub needs a push, so it is checked at the PH-01 exit. Check: each command, and reading `.github/workflows/ci.yml`
- [x] AC-03 R-01 (negative) With the database stopped, `GET /api/health` returns 503 problem details with code `provider_unavailable` and no connection details; a deliberately failing test makes the test command exit with an error. Check: `npm run test:e2e -- smoke` (planned)

## Recovery
Revert the commit. No data exists.

## Evidence
- Note: 2026-12-27 claimed by impl-T-001-a1 at @6abf423 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-27 built in the main checkout; runs alone
- Note: 2026-12-27 candidate 4a3570c; fresh clone of 7d582e5 installed and started
- Tests: passed @4a3570c — lint, typecheck, build; test 6 passed; test:db 5 passed; perf 1 passed; test:e2e 4 passed; 0 failed, 0 skipped
- Review: approved @4a3570c — by reviewer (independent), 5 findings fixed, 0 open
- Note: 2026-12-27 squashed onto main; tree equals the candidate apart from planning files
- Integration: passed @4a3570c — squashed onto main unchanged; test 6 passed, test:db 5 passed; GitHub CI not run yet
