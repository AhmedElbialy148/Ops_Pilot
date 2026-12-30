---
id: T-020
title: A stranger can try, run and understand the project
status: pending
kind: integration
requirements: ["R-01","R-05","R-14","R-16"]
depends_on: ["T-011","T-013","T-014","T-018","T-019","T-021"]
reads: ["docs","src"]
writes: ["README.md","docs/threat-model.md","docs/release-checklist.md","tests/journey","src/app/page.tsx","src/components/tour"]
resources: []
owner: null
attempt: 0
budget: 3
base: null
---
# T-020 — A stranger can try, run and understand the project

## Outcome
A visitor understands OpsPilot from the landing page and completes the whole story with a short guided path. The README explains the design with measured figures, screenshots, an architecture diagram, the threat model and known limits. A release checklist is ready for the owner. This task does not deploy, and it does not turn on public live runs.

```mermaid
flowchart TD
  A["Owner wants public live runs"] --> B{"Launch model chosen and its terms checked?"}
  B -->|"no"| D["Live runs stay off; guests see the recorded sample"]
  B -->|"yes"| C["Checklist allows the setting to be turned on"]
```

## Why it waits
- PH-04's exit check, with the example app in place of a real one. The board does not check this.
- T-011: the trace screen that the guided path visits.
- T-013: the ticket views at the end of the journey.
- T-014: the exported report shown in the README.
- T-018: automatic deletion, required before strangers are invited.
- T-019: the measurement that the README quotes.
- T-021: the final behaviour and its figures.

## Acceptance
- [ ] AC-01 R-01 R-05 One browser test enters as a guest, breaks the shop, investigates, opens a citation, approves, moves the ticket on the board and exports the report. Check: `npm run test:e2e -- journey` (planned)
- [ ] AC-02 R-14 (negative) With live runs off, the same visitor is told why, can open the recorded sample from start to finish and search the knowledge base by keyword, and no AI call of any kind is made. Check: `npm run test:e2e -- journey` (planned)
- [ ] AC-03 R-16 (negative) Every quality figure in the README matches a committed results file; the check fails when a figure is edited. Check: `npm run test -- readme-figures` (planned)
- [ ] AC-04 R-01 On a clean checkout with no AI key, following only the README starts the app with sample data and the scripted model. Check: `npm run test:e2e -- smoke` from a fresh clone (planned)
- [ ] AC-05 R-14 The release checklist covers the launch model decision (D-02), the provider's regional terms, the spending cap, bot protection on guest creation, the owner's own deployment steps, the resume experiment repeated on the hosted database (`spikes/runtime/resume.mjs`), a passing CI run, live progress that survives four quick reloads during a run on the hosted app (turn on request cancellation for the events route if it does not), and how to roll back. Check: reviewed by the owner

## Recovery
Turn `GUEST_RUNS_ENABLED` off, or redeploy the previous version.

## Evidence
