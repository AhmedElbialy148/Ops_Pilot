---
id: T-010
title: Members ask follow-up questions about an incident
status: completed
kind: feature
requirements: ["R-08","R-14"]
depends_on: ["T-009"]
reads: ["docs/API.md","docs/ARCHITECTURE.md"]
writes: ["src/server/agent","src/server/runs","src/app/api/investigations","src/components/investigation","tests/follow-up","supabase/migrations","tests/access/fixtures.ts","src/server/evidence","src/server/traces","src/components/traces","src/server/ai/recorded-chat.ts","tests/agent","tests/runs","tests/workbench","tests/traces","docs/API.md","docs/ARCHITECTURE.md","docs/DATABASE.md"]
resources: ["db-migrations"]
owner: null
attempt: 1
budget: 3
base: d2792c5
---
# T-010 — Members ask follow-up questions about an incident

## Outcome
Once findings are saved, a member asks a question and receives a cited answer based on the evidence already collected, with more gathered when needed. Each question is a run on the same investigation and counts towards the guest limit. Follow-ups never propose tickets.

```mermaid
flowchart TD
  A["Question"] --> B{"1 to 2,000 characters, findings saved, no other question running, runs left?"}
  B -->|"no"| D["Refused with the reason; text kept"]
  B -->|"yes"| C["Cited answer, or says the evidence does not cover it"]
```

## Why it waits
- T-009: the investigation panel the question box belongs to, with its stream display.

## Acceptance
- [x] AC-01 R-08 With a scripted model, "Did this happen before the last change?" returns an answer citing evidence from the first run, without repeating its log search. Check: `npm run test:db -- follow-up` (planned)
- [x] AC-02 R-08 (negative) An empty question or one of 2,001 characters gets 422, and one sent before findings exist or while another question is running gets 409. The typed text stays in the box and no use is counted. Check: `npm run test:e2e -- follow-up` (planned)
- [x] AC-03 R-08 (negative) A question about a service with no evidence gets a reply saying so, with no citation. Check: `npm run test:db -- follow-up` (planned)
- [x] AC-04 R-08 After 10 long exchanges, the text sent to the model stays within the run's token limit, and evidence from the first run can still be cited. Check: `npm run test:db -- follow-up` (planned)
- [x] AC-05 R-14 (negative) With no runs left, or live runs off, a guest's question gets 429 or 403 and neither AI adapter is called. Check: `npm run test:db -- limits` (planned)
- [x] AC-06 R-08 If the server stops before the follow-up's first saved step, reopening it answers the question once, and the earlier run is unchanged. Check: `npm run test:db -- resume` (planned)

## Recovery
Revert the commit. Saved answers remain as completed runs.

## Evidence
- Note: 2026-12-27 claimed by impl-T-010-a1 at @d2792c5 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-27 last task in PH-02
- Note: 2026-12-27 worker result accepted at efba375
- Tests: passed @efba375 — unit 195 passed, db 354 passed, e2e 126 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @efba375 — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-27 squashed onto main; source equals the candidate
- Integration: passed @efba375 — source on main identical to the tested candidate
