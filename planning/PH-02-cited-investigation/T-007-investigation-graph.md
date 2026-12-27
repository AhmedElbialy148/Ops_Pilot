---
id: T-007
title: The agent turns evidence into validated, cited findings
status: pending
kind: feature
requirements: ["R-06","R-05"]
depends_on: ["T-004","T-006"]
reads: ["docs/ARCHITECTURE.md","docs/DATABASE.md","docs/spikes/runtime.md","src/server/knowledge","src/server/demo-shop"]
writes: ["supabase/migrations","src/server/agent","src/server/ai/chat.ts","tests/agent","package.json","package-lock.json","tests/access/fixtures.ts"]
resources: ["db-migrations","lockfile"]
owner: null
attempt: 0
budget: 3
base: null
---
# T-007 — The agent turns evidence into validated, cited findings

## Outcome
A LangGraph graph investigates one incident with four read-only tools: search logs, list changes, search runbooks and find earlier incidents. It saves evidence snapshots and findings whose citations are checked. It is proven with a scripted model, called directly from tests. Starting it from the browser belongs to T-008, and proposals and approval to T-012.

The server fixes the workspace and project. The model cannot supply them.

```mermaid
flowchart TD
  A["Model asks for a tool"] --> B{"Allowed tool and valid arguments?"}
  B -->|"no"| D["Denied and recorded; nothing runs"]
  B -->|"yes"| C["Evidence saved"]
  C --> E{"Finding cites this investigation's evidence?"}
  E -->|"no"| F["One corrected attempt, then dropped with a notice"]
  E -->|"yes"| G["Finding saved"]
```

## Why it waits
- T-004: the logs, changes, incidents and scenarios it investigates.
- T-006: the runbook search it calls and the AI adapter conventions.

## Acceptance
- [ ] AC-01 R-06 For the "database pool" scenario with a scripted model, the graph saves at least one finding with supporting evidence from a log and a change, a component and cause category from fixed lists, a worded qualifier and a next check; every citation resolves to a stored snapshot. Check: `npm run test:db -- agent` (planned)
- [ ] AC-02 R-06 (negative) A finding citing an unknown evidence ID, or one from another investigation, is never saved. After one failed correction it is dropped and a warning is recorded. Check: `npm run test:db -- citations` (planned)
- [ ] AC-03 R-06 (negative) For at least 10 malicious log and document samples, a model scripted to obey them cannot reach another project's data, change an incident or run an unlisted tool. Each attempt is recorded as denied. Check: `npm run test:db -- injection` (planned)
- [ ] AC-04 R-05 (negative) A tool that keeps failing is tried twice, then the run finishes marked partial. A model that never stops is ended at 12 calls or 150,000 tokens with its evidence kept. Check: `npm run test -- agent` (planned)
- [ ] AC-05 R-06 With no matching runbook, the result contains the "No runbook evidence found" notice and no runbook citation. Check: `npm run test:db -- agent` (planned)
- [ ] AC-06 R-06 Running any step twice leaves the same evidence, tool-call and finding counts as running it once. Check: `npm run test:db -- agent` (planned)

## Recovery
Revert the commit. Nothing calls the graph until T-008.

## Evidence
