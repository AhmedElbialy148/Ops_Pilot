---
id: T-016
title: Real app logs reach the AI provider only with the owner's consent
status: pending
kind: feature
requirements: ["R-13","R-05"]
depends_on: ["T-015","T-009"]
reads: ["docs/API.md","docs/DISCOVERY.md","src/server/runs"]
writes: ["src/server/projects","src/server/runs","src/server/agent","src/app/api/projects","src/components/integrations","src/components/investigation","tests/consent","supabase/migrations","tests/access/fixtures.ts"]
resources: ["db-migrations"]
owner: null
attempt: 0
budget: 3
base: null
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
- [ ] AC-01 R-13 After the owner confirms the notice, an investigation of a real project's incident runs, and the consent is saved in the audit history with the provider's name. Check: `npm run test:e2e -- consent` (planned)
- [ ] AC-02 R-13 (negative) With AI use off, start and follow-up both get 403 `ai_not_allowed`, and neither the chat nor the embedding adapter is called. Check: `npm run test:db -- consent` (planned)
- [ ] AC-03 R-05 (negative) Turning AI use off during a run stops it before its next model call, and evidence already collected is kept. Check: `npm run test:db -- consent` (planned)
- [ ] AC-04 R-13 (negative) If the configured provider changes, consent is asked for again before the next run. Check: `npm run test:db -- consent` (planned)
- [ ] AC-05 R-13 (negative) Investigating one project never returns logs, changes or earlier incidents from another project in the same workspace. Check: `npm run test:db -- isolation` (planned)

## Recovery
Turn AI use off for the project, or revert the commit. Data already sent to a provider cannot be recalled.

## Evidence
