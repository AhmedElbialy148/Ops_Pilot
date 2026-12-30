---
id: T-018
title: Expired guest data is deleted automatically
status: completed
kind: feature
requirements: ["R-14","R-07","R-09"]
depends_on: ["T-012","T-015","T-017"]
reads: ["docs/DATABASE.md","docs/spikes/runtime.md","src/server/auth"]
writes: ["supabase/migrations","src/server/cleanup","src/server/knowledge","src/server/storage","src/server/auth","src/server/runs","src/server/db","src/components/shell","src/components/investigation","src/app/(console)","tests/cleanup","tests/access","tests/uploads","tests/approvals","tests/projects","tests/runs","tests/shell","tests/perf","README.md","docs/API.md","docs/DATABASE.md","docs/ARCHITECTURE.md"]
resources: ["db-migrations"]
owner: null
attempt: 1
budget: 3
base: 3aa7420
---
# T-018 — Expired guest data is deleted automatically

## Outcome
An hourly job deletes guest workspaces older than 24 hours, including agent checkpoints and the anonymous user. In every workspace, including the owner's, it also closes abandoned runs as defined in the architecture document, using the closing function from T-012 so that an approved ticket is never lost. Guests see their expiry time and remaining runs. This is the project's only irreversible automatic action.

```mermaid
flowchart TD
  A["Hourly job"] --> E["Abandoned runs closed in every workspace"]
  A --> B{"Guest workspace past its expiry?"}
  B -->|"no, or an owner workspace"| D["No workspace data deleted"]
  B -->|"yes"| C["Rows, checkpoints and anonymous user deleted together"]
```

## Why it waits
- T-012: approvals and tickets, the last guest-owned tables to be added, and the function that closes abandoned runs.
- T-015: the hourly job and its scheduling.
- T-017: the stored files that can be left over.

## Acceptance
- [x] AC-01 R-14 After the job runs, an expired guest that has incidents, runs, approvals and tickets leaves 0 rows in every workspace-owned table, 0 checkpoints and no anonymous user. The test lists tables from the database. Check: `npm run test:db -- cleanup` (planned)
- [x] AC-02 R-14 (negative) A guest with one minute left, the owner's workspace, real projects and the shared library lose no rows; only abandoned runs in them change status. Check: `npm run test:db -- cleanup` (planned)
- [x] AC-03 R-14 (negative) If deletion fails for one workspace, nothing of it is half deleted, the others are still cleaned, and the next run retries it. Check: `npm run test:db -- cleanup` (planned)
- [x] AC-04 R-14 (negative) A run in progress when its workspace is deleted stops without creating new rows. Check: `npm run test:db -- cleanup` (planned)
- [x] AC-05 R-14 With 30 full guest workspaces and 14 days of real app logs at the assumed volume, the database is under 400 MB. Check: `npm run perf -- size` (planned)
- [x] AC-06 R-14 The guest's header shows runs left and time left. Starting a run lowers the count without a reload. Check: `npm run test:e2e -- guest-limits` (planned)
- [x] AC-07 R-07 R-09 The scheduled job runs on an owner workspace with four runs. The approved one, stalled for over an hour, gets its ticket. The plain one, stalled for over 24 hours, is marked failed with its evidence kept. A proposal made 23 hours ago in a run that started 30 hours ago is untouched, and one made 25 hours ago is expired. Check: `npm run test:db -- cleanup` (planned)
- [x] AC-08 R-14 Guest creation attempts older than an hour are deleted by the job even when no new guest arrives. Anonymous users with no workspace, older than an hour, are deleted too. Check: `npm run test:db -- cleanup` (planned)
- [x] AC-09 R-09 Before the job is scheduled, the closing function completes a run whose proposal was denied and that stalled for an hour, without a ticket. It is not marked failed, and no new try is offered. Check: `npm run test:db -- closing` (planned)
- [x] AC-10 R-14 (negative) A stored file whose document row is gone, because its deletion failed, is removed the next time the owner uploads or deletes a document. A file that belongs to a row, or is still being uploaded, stays. SQL cannot delete stored files, so this is not part of the hourly job. Check: `npm run test:db -- uploads` (planned)
- [x] AC-11 R-14 (negative) A large backlog of expired logs does not keep guests from being deleted or abandoned runs from being closed, also when the database stops the job after its time limit (about 2 minutes on hosted Supabase, none locally). What was deleted before the limit stays deleted. The test sets a short limit. Check: `npm run test:db -- cleanup` (planned)

## Recovery
Disable the scheduled job. Data already deleted cannot be restored, so AC-02 must pass before the job is enabled in production.

## Evidence
- Note: 2026-12-30 claimed by impl-T-018-a1 at @3aa7420 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-30 worker result accepted at 931dc67
- Tests: passed @931dc67 — unit 414 passed, db 597 passed, e2e 224 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @931dc67 — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-30 squashed onto main; source equals the candidate
- Integration: passed @931dc67 — source on main identical to the tested candidate
