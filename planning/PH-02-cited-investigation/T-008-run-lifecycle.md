---
id: T-008
title: Runs start once, stream progress and survive a stopped server
status: completed
kind: feature
requirements: ["R-05","R-07","R-14"]
depends_on: ["T-007"]
reads: ["docs/API.md","docs/adr/ADR-001-single-deployment-resumable-runs.md","docs/spikes/runtime.md","src/server/agent"]
writes: ["supabase/migrations","src/server/runs","src/app/api/runs/[id]/route.ts","src/app/api/runs/[id]/events","src/app/api/runs/[id]/cancel","src/app/api/incidents/[id]/runs","tests/runs","src/app/api/session","src/server/auth","scripts/dev.mjs",".env.example","tests/access/fixtures.ts","next.config.ts","package.json","package-lock.json","docs/API.md","docs/ARCHITECTURE.md","docs/DATABASE.md"]
resources: ["db-migrations"]
owner: null
attempt: 1
budget: 3
base: 5986738
---
# T-008 — Runs start once, stream progress and survive a stopped server

## Outcome
A member starts an investigation through the API and receives ordered progress events. If the server stops, the next viewer continues the run from its last saved step. Guest limits are applied before any AI call. The screen comes in T-009.

```mermaid
flowchart TD
  A["Start request"] --> B{"Run already active?"}
  B -->|"yes"| E["200 with the active run; nothing counted"]
  B -->|"no"| C{"Live runs allowed and runs left?"}
  C -->|"no"| D["403 or 429; no run, no AI call"]
  C -->|"yes"| F["Run and usage saved together, then work starts"]
```

## Why it waits
- T-007: the graph that a run executes.

## Acceptance
- [x] AC-01 R-05 Starting returns 202 within 1 second. The first step event arrives within 5 seconds with the scripted model, and events end with `run_status: completed`. Check: `npm run test:db -- runs` (planned)
- [x] AC-02 R-05 (negative) Two simultaneous starts create one run and count one use; both replies name the same run. Check: `npm run test:db -- runs` (planned)
- [x] AC-03 R-07 The process is killed in each step in turn, including before the first checkpoint. Each time, a new event request completes the run, and every event and evidence item appears once. Check: `npm run test:db -- resume` (planned)
- [x] AC-04 R-07 (negative) Two servers compete for one run: one advances it. A server that wakes after its lease expired cannot write an event, evidence or status. Check: `npm run test:db -- resume` (planned)
- [x] AC-05 R-07 Reconnecting with `Last-Event-ID: 7` delivers event 8 onwards, without gaps or repeats. Check: `npm run test:db -- runs` (planned)
- [x] AC-06 R-14 (negative) With one run left, two simultaneous starts on two incidents give one 202 and one 429. The 31st guest run of the day gets `daily_limit_reached`, and with `GUEST_RUNS_ENABLED` off a guest gets `guest_runs_disabled`. The model is not called in any refused case. Check: `npm run test:db -- limits` (planned)
- [x] AC-07 R-05 (negative) After Cancel, no further step starts and the run stays cancelled. When the AI provider returns 429 or fails after two retries, the run is marked failed and its evidence is kept. Check: `npm run test:db -- runs` (planned)
- [x] AC-08 R-05 (negative) Another workspace's run gets 404 for reading, streaming and cancelling. Check: `npm run test:db -- isolation` (planned)
- [x] AC-09 R-05 Retrying after a failed or cancelled run starts from the beginning with fresh call and token counts, and never continues the older run. Check: `npm run test:db -- resume` (planned)
- [x] AC-10 R-05 With the demo-only option to make the log search fail once, the run records one failed and one successful attempt and completes. The option is refused with 422 for real projects. Check: `npm run test:db -- runs` (planned)
- [x] AC-11 R-14 (negative) A guest who uses 3 runs before midnight UTC still has none after it. `GET /api/session` reports the runs left. Check: `npm run test:db -- limits` (planned)
- [x] AC-12 R-05 After `npm run dev:local` on a clean checkout with no AI key, a guest's run completes with the scripted model. That command turns guest runs on for local use only; the setting is off when it is missing, as in production. Check: `npm run test:db -- local-setup` (planned)

## Recovery
Set `GUEST_RUNS_ENABLED` to off to stop guest runs, or revert the commit. Unfinished runs can be marked failed; evidence is kept.

## Evidence
- Note: 2026-12-27 claimed by impl-T-008-a1 at @5986738 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-27 runs alone; T-009 and T-011 follow in parallel
- Note: 2026-12-27 worker result accepted at 3035da2
- Tests: passed @3035da2 — unit 172 passed, db 310 passed, e2e 70 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @3035da2 — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-27 squashed onto main; source equals the candidate
- Integration: passed @3035da2 — source on main identical to the tested candidate
