---
id: T-012
title: A person's approval creates exactly one ticket
status: completed
kind: feature
requirements: ["R-09"]
depends_on: ["T-009"]
reads: ["docs/API.md","docs/adr/ADR-002-approval-boundary.md"]
writes: ["supabase/migrations","src/server/agent","src/server/runs","src/server/approvals","src/app/api/approvals","src/app/(console)/approvals","src/components/approvals","src/components/investigation","tests/approvals","src/components/shell/nav.ts","tests/access/fixtures.ts","src/server/ai/recorded-chat.ts","src/server/evidence","src/server/tickets","src/server/traces","src/components/traces","src/app/api/runs","src/server/http/problem.ts","tests/agent","tests/runs","tests/workbench","tests/traces","tests/follow-up","docs/API.md","docs/DATABASE.md","docs/ARCHITECTURE.md"]
resources: ["db-migrations"]
owner: null
attempt: 1
budget: 3
base: ec0d7c2
---
# T-012 — A person's approval creates exactly one ticket

## Outcome
A finished analysis pauses with a proposed ticket. The person sees the exact text, then approves or denies it with a reason. Approval creates that ticket once. The Approvals screen lists pending and past decisions. The ticket screens come in T-013.

```mermaid
flowchart TD
  A["Decision with the hash of the text shown"] --> B{"Pending, under 24 hours old, same text?"}
  B -->|"no"| D["409 with the current state; no ticket"]
  B -->|"yes"| C{"Approve?"}
  C -->|"no, reason given"| E["Denial saved; run finishes without a ticket"]
  C -->|"yes"| F["Approval saved; one ticket created"]
```

## Why it waits
- T-009: the finished investigation screen on which the proposal appears.

## Acceptance
- [x] AC-01 R-09 Approving creates one ticket whose title and body equal the approved text and which links to the incident. Person and time appear in the history. Check: `npm run test:e2e -- approvals` (planned)
- [x] AC-02 R-09 (negative) Approve and deny sent together on separate connections: one succeeds, the other gets 409 `already_decided`, and the ticket count matches the winner. Check: `npm run test:db -- approvals` (planned)
- [x] AC-03 R-09 (negative) The server is killed after the ticket is inserted but before the step is saved; continuing leaves one ticket. If it is killed right after the decision is saved, opening the run creates the ticket. Check: `npm run test:db -- approvals` (planned)
- [x] AC-04 R-09 (negative) Denying without a reason gets 422. A decision after 24 hours gets `approval_expired`, and one with a different hash gets `payload_changed`. No ticket is created. Check: `npm run test:db -- approvals` (planned)
- [x] AC-05 R-09 (negative) The agent's `create_ticket` step, called without an approved record or with a forged resume value, creates nothing. Another workspace's approval gets 404. Check: `npm run test:db -- approvals` (planned)
- [x] AC-06 R-09 An expired proposal no longer blocks a new investigation of the same incident. Check: `npm run test:db -- approvals` (planned)
- [x] AC-07 R-09 (negative) Cancel and approve sent together: either the run is cancelled and no ticket exists, or the approval wins and one ticket exists. Approving a cancelled run gets 409 `state_conflict`. Check: `npm run test:db -- approvals` (planned)
- [x] AC-08 R-09 After an approval, the server stops and nobody opens the run. The closing function used by the hourly job creates the ticket and completes the run. Check: `npm run test:db -- approvals` (planned)
- [x] AC-09 R-09 While the proposal waits, a follow-up question is answered and the proposal can still be approved, including while that answer is being written. Check: `npm run test:db -- approvals` (planned)
- [x] AC-10 R-09 The tests for isolation and direct writes cover the approvals and tickets tables, and deleting an incident's project leaves no approval or ticket behind. Check: `npm run test:db -- isolation` (planned)
- [x] AC-11 R-09 The browser follows a run through its pause without a reload: the stream shows `waiting_approval`, then `running` after the decision, then `completed`, each once and in order. The page stops showing the paused state. The approval step runs once for each time the run continues, and never loops while it waits. Check: `npm run test:db -- approvals` and `npm run test:e2e -- approvals` (planned)

## Recovery
Revert the commit. Paused runs can be marked failed, and created tickets remain valid.

## Evidence
- Note: 2026-12-28 claimed by impl-T-012-a1 at @ec0d7c2 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-28 runs alone; T-013 and T-014 follow in parallel
- Note: 2026-12-28 worker result accepted at fca8372
- Tests: passed @fca8372 — unit 237 passed, db 435 passed, e2e 152 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @fca8372 — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-28 squashed onto main; source equals the candidate
- Integration: passed @fca8372 — source on main identical to the tested candidate
