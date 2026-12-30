---
id: T-011
title: Members inspect how a run worked
status: completed
kind: feature
requirements: ["R-15"]
depends_on: ["T-008"]
reads: ["docs/API.md","src/server/runs","Project_Blueprint/ui/OpsPilot.html"]
writes: ["src/app/(console)/investigations","src/app/api/runs/route.ts","src/server/traces","src/components/traces","tests/traces","src/components/shell/nav.ts"]
resources: []
owner: null
attempt: 1
budget: 3
base: c29bdec
---
# T-011 — Members inspect how a run worked

## Outcome
The Investigations screen lists runs and shows each one as an ordered terminal-style trace: steps, tool calls, attempts, durations, redacted inputs and token counts.

```mermaid
flowchart TD
  A["Open a run's trace"] --> B{"Run in this workspace?"}
  B -->|"no"| D["Not found"]
  B -->|"yes"| C["Ordered trace; denied tools are marked, secrets are masked"]
```

## Why it waits
- T-008: saved runs, events and tool calls.

## Acceptance
- [x] AC-01 R-15 A run whose log search failed once shows both attempts with status and duration, in the order they happened. Check: `npm run test:e2e -- traces` (planned)
- [x] AC-02 R-15 (negative) A denied tool call is marked as denied with no result. A secret planted in a tool argument is absent from both the page and the API reply. Check: `npm run test:db -- traces` (planned)
- [x] AC-03 R-15 A model reply without a token count shows "not reported", and the total is labelled incomplete. Check: `npm run test:e2e -- traces` (planned)
- [x] AC-04 R-15 (negative) The run list never includes another workspace's runs. Check: `npm run test:db -- isolation` (planned)

## Recovery
Revert the commit. This task only reads data.

## Evidence
- Note: 2026-12-27 claimed by impl-T-011-a1 at @c29bdec (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-27 in parallel with T-009; shared local database without resets, own ports
- Note: 2026-12-27 worker result accepted at 6655ef7
- Tests: passed @6655ef7 — unit 178 passed, db 318 passed, e2e 84 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @6655ef7 — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-27 squashed onto main; source equals the candidate
- Integration: passed @6655ef7 — source on main identical to the tested candidate
