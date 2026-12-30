---
id: T-015
title: The owner connects a real app and its failures open incidents
status: completed
kind: feature
requirements: ["R-13"]
depends_on: ["T-004","T-008"]
reads: ["docs/API.md","docs/adr/ADR-004-push-intake-and-detection.md","docs/spikes/runtime.md"]
writes: ["supabase/migrations","src/server/projects","src/server/intake","src/app/api/projects","src/app/api/ingest","src/app/(console)/integrations","src/components/integrations","docs/guides/connect-an-app.md","examples/send-logs","tests/intake","src/components/shell/nav.ts","tests/access/fixtures.ts","src/server/runs/limits.ts","src/server/incidents","src/components/incidents","src/server/http","src/server/db/env.ts","src/proxy.ts","tests/detection","tests/access","tests/projects","tests/smoke/local-stack.ts","scripts/dev.mjs",".env.example","README.md","docs/API.md","docs/DATABASE.md","docs/ARCHITECTURE.md","src/app/(console)/incidents","src/app/(console)/overview","tests/incidents","src/components/investigation/start-form.tsx","src/components/investigation/questions.tsx","src/server/runs/start.ts","src/server/runs/ask.ts","docs/PRD.md"]
resources: ["db-migrations"]
owner: null
attempt: 1
budget: 3
base: 41fa0a0
---
# T-015 — The owner connects a real app and its failures open incidents

## Outcome
The owner creates a project, chooses how long its logs are kept (1–30 days), sets the error rule and copies a key shown once. A small, dependency-free example shows how a Node.js app sends its logs in batches without slowing down or failing when OpsPilot is unreachable. Expired logs are removed by an hourly job. AI use for the project stays off until T-016.

The Integrations screen states that an app which sends nothing looks healthy.

```mermaid
flowchart TD
  A["Batch with a project key"] --> B{"Key valid, size and rate allowed?"}
  B -->|"no"| D["401, 413, 422 or 429; nothing stored"]
  B -->|"yes"| C{"Batch seen before?"}
  C -->|"yes"| E["202 duplicate; nothing added"]
  C -->|"no"| F["Secrets masked, logs stored, rule applied"]
```

## Why it waits
- T-004: the shared intake function and detection rule.
- T-008: runs and agent checkpoints, which deleting a project must stop and remove.

## Acceptance
- [x] AC-01 R-13 The owner creates a project and sends 10 errors with the example client; "Last log received" updates and one incident opens under that project. Check: `npm run test:e2e -- integrations` (planned)
- [x] AC-02 R-13 (negative) Missing, wrong, revoked and rotated-out keys all get the same 401 and store nothing. The key is not in the database, logs or any later API reply. Check: `npm run test:db -- intake` (planned)
- [x] AC-03 R-13 (negative) The same batch sent twice at once is stored once. A body with 501 logs or over 1 MB gets 413, one invalid log rejects the whole batch with 422, and the 61st request in a minute gets 429. Check: `npm run test:db -- intake` (planned)
- [x] AC-04 R-13 (negative) Creating a project without a retention choice gets 422. A guest gets 403 on every project operation. A key cannot read anything or name another project. Check: `npm run test:db -- projects` (planned)
- [x] AC-05 R-13 With 3-day retention, the hourly job removes a log older than 3 days and keeps a newer one, and evidence snapshots remain. Demo shop logs in the owner workspace are removed after 7 days, and so are batch IDs of real projects; those of guest workspaces stay. Check: `npm run test:db -- retention` (planned)
- [x] AC-06 R-13 (negative) With OpsPilot unreachable, the example app keeps serving requests, keeps at most 1,000 unsent logs, and drops the oldest with a count. Check: `npm run test -- send-logs` (planned)
- [x] AC-07 R-13 A change record sent by the app appears on that project's incident page and to the agent's change tool. Sending the batch twice stores it once, and an unknown `kind` gets 422. Check: `npm run test:db -- intake` (planned)
- [x] AC-08 R-13 (negative) Deleting a project, even while one of its runs is active, leaves 0 rows in every project-owned table and 0 agent checkpoints for it (the test lists tables from the database), and the stopped run writes nothing more. Other projects are unchanged. Check: `npm run test:db -- projects` (planned)
- [x] AC-09 R-13 (negative) Secrets printed as text inside a list or object are masked, such as `'set-cookie': [ 'sid=...' ]`, `{"cookies":{"sid":"..."}}` and `{"tokens":["..."]}`, and so are attribute names with a space, such as `DB password`. Ordinary text stays readable: `missingFields: ["password","email"]` and "Too many cookies: 12 found". Check: `npm run test -- mask` (planned)

## Recovery
Revoke the project's key to stop intake at once, or revert the commit. Deleting a project removes its logs permanently.

## Evidence
- Note: 2026-12-28 claimed by impl-T-015-a1 at @41fa0a0 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-28 PH-04 needs PH-02 only; runs beside the PH-03 review
- Note: 2026-12-28 worker result accepted at 1af0f9a
- Tests: passed @1af0f9a — unit 389 passed, db 530 passed, e2e 208 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @1af0f9a — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-28 squashed onto main; source equals the candidate
- Integration: passed @1af0f9a — source on main identical to the tested candidate
