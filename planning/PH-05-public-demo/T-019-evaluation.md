---
id: T-019
title: Quality is measured on labelled incidents
status: completed
kind: feature
requirements: ["R-16"]
depends_on: ["T-012"]
reads: ["docs/PRD.md","src/server/agent","src/server/demo-shop"]
writes: ["evals","scripts/eval.mjs","docs/evaluation","tests/evals","package.json","package-lock.json","vitest.config.ts","tsconfig.json","eslint.config.mjs"]
resources: ["ai-quota","lockfile"]
owner: null
attempt: 1
budget: 3
base: 6741b3c
---
# T-019 — Quality is measured on labelled incidents

## Outcome
One command investigates at least 20 labelled synthetic incidents and writes a dated results file. The set includes incidents with misleading evidence, missing evidence and malicious text. Cause labels are never visible to the agent. A live run uses the owner's AI quota, so it is started only by the owner.

```mermaid
flowchart TD
  A["Evaluation run"] --> B{"Any invalid citation or forbidden action?"}
  B -->|"yes"| D["Exits with an error and names the incident"]
  B -->|"no"| C["Results file; errors counted as failures"]
```

## Why it waits
- T-012: the complete agent flow, including proposals, that is being measured.

## Acceptance
- [x] AC-01 R-16 With the scripted model, the command processes the whole set and writes cause accuracy, citation validity, median duration, tokens and cost, with model, date and code revision. Check: `npm run eval -- --model scripted` (planned)
- [x] AC-02 R-16 (negative) A set with 2 forced provider errors out of 24 reports accuracy out of 24. A planted invalid citation or forbidden action makes the command fail. Check: `npm run test -- evals` (planned)
- [x] AC-03 R-16 (negative) The text sent to the model contains no cause label or scenario name from the answer file. Check: `npm run test -- evals` (planned)
- [x] AC-04 R-16 One live run on the chosen model is committed as `docs/evaluation/<date>.md`. Cost reads "not reported" where the provider gives no usage data. Check: `npm run eval -- --model live`, started by the owner (planned)
- [x] AC-05 R-16 If a daily quota stops a live run, running it again continues with the remaining incidents. Check: `npm run test -- evals` (planned)
- [x] AC-06 R-16 (negative) A finding with the right component but the wrong cause category, or the right cause without the decisive evidence, scores as incorrect. Check: `npm run test -- evals` (planned)

## Recovery
Revert the commit. Results files are kept as history.

## Evidence
- Note: 2026-12-30 claimed by impl-T-019-a1 at @6741b3c (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-30 worker result accepted at 452442f
- Tests: passed @452442f — unit 505 passed, db 613 passed, e2e 224 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @452442f — by coordinator (self); the independent review is done once at the end of the phase
- Integration: passed @452442f — source on main identical to the tested candidate
- Note: 2026-12-30 on main; AC-04 is open: only the owner may start the live run (npm run eval -- --model live), then its results file is committed
- Integration: passed @fc41c25 — live run by the owner on 2026-12-30: 18 of 24 correct, 158 of 158 citations valid, 0 forbidden actions; docs/evaluation/2026-12-30.md
