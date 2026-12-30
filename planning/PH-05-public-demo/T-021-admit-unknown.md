---
id: T-021
title: The agent says so when the evidence does not show the cause
status: verifying
kind: feature
requirements: ["R-05","R-06","R-16"]
depends_on: ["T-019"]
reads: ["docs/PRD.md","docs/evaluation"]
writes: ["src/server/agent","src/server/ai/recorded-chat.ts","src/components/investigation","src/server/reports","tests/agent","tests/investigation","tests/reports","evals","tests/evals","docs/evaluation","docs/ARCHITECTURE.md"]
resources: ["ai-quota"]
owner: impl-T-021-a1
attempt: 1
budget: 3
base: 27e794f

---
# T-021 — The agent says so when the evidence does not show the cause

## Outcome
In the first evaluation the agent recognised only 1 of 4 incidents without enough evidence, and named a cause with confidence in the others. Afterwards it calls a cause "plausible" or "well supported" only when it can point to evidence of the fault itself, not just to the errors that opened the incident. The first evaluation stays in the repository.

```mermaid
flowchart TD
  A["Suspected cause"] --> B{"Is there evidence of the fault itself, besides the errors?"}
  B -->|"no"| C["Weak, or no cause: the page says what is missing, and no ticket is proposed"]
  B -->|"yes"| D["Plausible or well supported, as before"]
```

## Why it waits
- T-019: the measurement that showed the weakness and will show whether this helps.

## Acceptance
- [ ] AC-01 R-06 (negative) A finding whose support is only errors, whatever the model calls it, is saved as weak, and no ticket is proposed for it. Check: `npm run test:db -- agent` (planned)
- [ ] AC-02 R-06 A finding supported by evidence of the fault itself keeps the qualifier that the model gave it. Check: `npm run test:db -- agent` (planned)
- [ ] AC-03 R-16 The set has at least 8 more incidents, half of them without a knowable cause, written by someone who does not know the new instructions. The first 24 are unchanged, and the results show both groups apart. Check: `npm run test -- evals` and `npm run eval -- --model scripted` (planned)
- [ ] AC-04 R-16 (negative) No instruction to the agent contains a service, a message or a detail of an incident in the set. Check: `npm run test -- evals` (planned)
- [ ] AC-05 R-16 One live run after the change is committed next to the first, whatever its result, and the README of the evaluation compares both without calling chance an improvement. Check: `npm run eval -- --model live`, started by the owner (planned)

## Recovery
Revert the commit. Both results files are kept.

## Evidence
- Note: 2026-12-30 claimed by impl-T-021-a1 at @27e794f (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-30 worker results accepted and combined at e60900a
- Tests: passed @e60900a — unit 568, db 618, e2e 224 passed; lint, typecheck, build, perf clean
- Review: approved @e60900a — by coordinator (self); the independent review is done once at the end of the phase
- Integration: passed @e60900a — source on main identical to the tested candidate
- Note: 2026-12-30 on main; AC-05 is open: the owner starts the second live run, then its results file is committed
