---
id: T-011
title: Members inspect how a run worked
status: pending
kind: feature
requirements: ["R-15"]
depends_on: ["T-008"]
reads: ["docs/API.md","src/server/runs","Project_Blueprint/ui/OpsPilot.html"]
writes: ["src/app/(console)/investigations","src/app/api/runs/route.ts","src/server/traces","src/components/traces","tests/traces","src/components/shell/nav.ts"]
resources: []
owner: null
attempt: 0
budget: 3
base: null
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
- [ ] AC-01 R-15 A run whose log search failed once shows both attempts with status and duration, in the order they happened. Check: `npm run test:e2e -- traces` (planned)
- [ ] AC-02 R-15 (negative) A denied tool call is marked as denied with no result. A secret planted in a tool argument is absent from both the page and the API reply. Check: `npm run test:db -- traces` (planned)
- [ ] AC-03 R-15 A model reply without a token count shows "not reported", and the total is labelled incomplete. Check: `npm run test:e2e -- traces` (planned)
- [ ] AC-04 R-15 (negative) The run list never includes another workspace's runs. Check: `npm run test:db -- isolation` (planned)

## Recovery
Revert the commit. This task only reads data.

## Evidence
