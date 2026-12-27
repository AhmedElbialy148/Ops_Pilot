---
id: T-009
title: Members watch a run and open its evidence
status: completed
kind: feature
requirements: ["R-05","R-06","R-01"]
depends_on: ["T-005","T-008"]
reads: ["docs/API.md","src/server/runs","src/components/incidents","Project_Blueprint/ui/OpsPilot.html"]
writes: ["src/app/(console)/incidents/[id]","src/app/api/evidence","src/components/investigation","src/server/auth/guest-seed.ts","content/sample-investigation.json","tests/workbench","src/server/auth/guest.ts","src/server/evidence","src/components/incidents","tests/incidents","tests/access","tests/detection","scripts/record-sample.mjs"]
resources: []
owner: null
attempt: 1
budget: 3
base: d02c1f2
---
# T-009 — Members watch a run and open its evidence

## Outcome
On the incident page, a member starts an investigation, watches the step diagram fill in, reads finding cards and opens the exact cited snippet in a side panel. The existing status button "Start investigating" is renamed to "Mark as investigating", so that it is not mistaken for starting the AI. Each new guest workspace also contains one completed sample investigation of a closed incident, labelled as recorded, so the demo has something to show when live runs are off.

```mermaid
flowchart TD
  A["Person opens a citation"] --> B{"Evidence in this workspace?"}
  B -->|"no"| D["Not found; no source named"]
  B -->|"yes"| C["Exact snippet, source and location"]
```

## Why it waits
- T-005: the incident page it extends.
- T-008: the start, cancel and event operations.

## Acceptance
- [x] AC-01 R-05 A guest starts a run and sees steps appear in order without reloading, then findings. Reloading mid-run shows the same steps and continues. Check: `npm run test:e2e -- workbench` (planned)
- [x] AC-02 R-06 Every citation on the finished run opens a panel whose snippet matches the stored text. Supporting and contradicting evidence are labelled in words, and no percentage appears. Check: `npm run test:e2e -- workbench` (planned)
- [x] AC-03 R-05 (negative) Each of these shows its own message and next action: no runs left, live runs off, provider failure, partial evidence, lost connection, cancelled. Check: `npm run test:e2e -- workbench` (planned)
- [x] AC-04 R-06 (negative) Another workspace's evidence ID gets 404. HTML or Markdown inside a log is shown as plain text and does not run. Check: `npm run test:e2e -- workbench` (planned)
- [x] AC-05 R-01 A new guest workspace contains the recorded sample, labelled as recorded, and creating it makes no AI call. Breaking the same service in that workspace still opens a new incident. Check: `npm run test:db -- access` (planned)
- [x] AC-06 R-05 The page passes axe, announces new steps to screen readers, returns focus when the panel closes, and works at 390 px and 1440 px. Check: `npm run test:e2e -- workbench` (planned)
- [x] AC-07 R-05 On a demo incident, "Make the log search fail once" shows the failed attempt, the retry and then findings. The option is absent for real projects. Check: `npm run test:e2e -- workbench` (planned)

## Recovery
Revert the commit. Runs remain available through the API.

## Evidence
- Note: 2026-12-27 claimed by impl-T-009-a1 at @d02c1f2 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-27 T-009 and T-011 in parallel; shared local database without resets, own ports
- Note: 2026-12-27 worker result accepted at f5e90e4
- Tests: passed @f5e90e4 — unit 184 passed, db 329 passed, e2e 112 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @f5e90e4 — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-27 squashed onto main; source equals the candidate
- Integration: passed @f5e90e4 — source on main identical to the tested candidate
