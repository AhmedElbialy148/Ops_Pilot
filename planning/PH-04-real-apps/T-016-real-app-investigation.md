---
id: T-016
title: Real app logs reach the AI provider only with the owner's consent
status: completed
kind: feature
requirements: ["R-13","R-05"]
depends_on: ["T-015","T-009"]
reads: ["docs/DISCOVERY.md","docs/PRD.md"]
writes: ["src/server/projects","src/server/runs","src/server/agent","src/server/ai","src/app/api/projects","src/app/api/investigations","src/app/api/incidents","src/app/(console)/integrations","src/components/integrations","src/components/investigation","tests/consent","tests/projects","tests/workbench","tests/follow-up","tests/runs","tests/agent","docs/guides/connect-an-app.md"]
resources: []
owner: null
attempt: 1
budget: 3
base: 93b3daa
---
# T-016 — Real app logs reach the AI provider only with the owner's consent

## Outcome
The owner can turn on AI use for one real project after reading which provider receives the data and that the free Gemini tier may use it to improve Google's products. Until then, detection works and starting an investigation explains why it is unavailable.

```mermaid
flowchart TD
  A["Start or question on a real project's incident"] --> B{"AI use on for this project?"}
  B -->|"no"| D["403 ai_not_allowed; nothing sent"]
  B -->|"yes"| C["Redacted evidence sent; run proceeds"]
```

## Why it waits
- T-015: real projects and their AI setting.
- T-009: the investigation screen that shows the refusal.

## Acceptance
- [x] AC-01 R-13 After the owner confirms the notice, an investigation of a real project's incident runs, and the consent is saved in the audit history with the provider's name. Check: `npm run test:e2e -- consent` (planned)
- [x] AC-02 R-13 (negative) With AI use off, start and follow-up both get 403 `ai_not_allowed`, and neither the chat nor the embedding adapter is called. Check: `npm run test:db -- consent` (planned)
- [x] AC-03 R-05 (negative) Turning AI use off during a run stops it before its next model call, and evidence already collected is kept. Check: `npm run test:db -- consent` (planned)
- [x] AC-04 R-13 (negative) If the configured provider changes, consent is asked for again before the next run. Check: `npm run test:db -- consent` (planned)
- [x] AC-05 R-13 (negative) Investigating one project never returns logs, changes or earlier incidents from another project in the same workspace. Check: `npm run test:db -- isolation` (planned)

## Recovery
Turn AI use off for the project, or revert the commit. Data already sent to a provider cannot be recalled.

## Evidence
- Note: 2026-12-28 claimed by impl-T-016-a1 at @93b3daa (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-30 worker result accepted at e4958e9
- Tests: passed @e4958e9 — unit 389 passed, db 548 passed, e2e 212 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @e4958e9 — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-30 squashed onto main; source equals the candidate
- Integration: passed @e4958e9 — source on main identical to the tested candidate
