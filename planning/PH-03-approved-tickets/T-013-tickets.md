---
id: T-013
title: Members manage tickets as a table or a board
status: completed
kind: feature
requirements: ["R-10"]
depends_on: ["T-012"]
reads: ["docs/API.md","src/components/ui"]
writes: ["src/server/tickets","src/app/api/tickets","src/app/(console)/tickets","src/components/tickets","tests/tickets","package.json","package-lock.json","src/components/shell/nav.ts","src/components/approvals","src/components/traces/trace-view.tsx","tests/approvals","tests/traces","tests/access/isolation.db.test.ts"]
resources: ["lockfile"]
owner: null
attempt: 1
budget: 3
base: 103e83c
---
# T-013 — Members manage tickets as a table or a board

## Outcome
The Tickets tab shows the same tickets as a table or as a board with Open, In progress and Done columns. Tickets move by drag, keyboard or a menu. Each links back to its incident and evidence.

```mermaid
flowchart TD
  A["Card dropped in a column"] --> B{"Copy up to date and saved?"}
  B -->|"no"| D["Card returns, or shows its latest place, with a message"]
  B -->|"yes"| C["Same status and order in both views"]
```

## Why it waits
- T-012: the tickets table and the only way tickets are created.

## Acceptance
- [x] AC-01 R-10 Dragging a card from Open to Done, then switching to Table, shows Done. After a reload the view, status and order are unchanged. Check: `npm run test:e2e -- tickets` (planned)
- [x] AC-02 R-10 The same move works with the keyboard alone and is announced to screen readers. At 390 px a menu offers the same moves. Check: `npm run test:e2e -- tickets` (planned)
- [x] AC-03 R-10 (negative) When the save fails, the card returns to its previous place with a message, and a second card moved meanwhile keeps its new place. Check: `npm run test:e2e -- tickets` (planned)
- [x] AC-04 R-10 (negative) Two tabs move the same card; the later one gets 409 and then shows the stored position. Check: `npm run test:db -- tickets` (planned)
- [x] AC-05 R-10 (negative) Another workspace's ticket gets 404, and sending `approvalId` or `workspaceId` gets 422; nothing changes. Check: `npm run test:db -- isolation` (planned)
- [x] AC-06 R-10 With no tickets, both views explain that tickets come from approved proposals and link to Incidents. Check: `npm run test:e2e -- tickets` (planned)
- [x] AC-07 R-10 Editing a ticket's title and body saves and shows in both views. An empty title gets 422 and keeps the typed text. The approved text in the approval history does not change. Check: `npm run test:e2e -- tickets` (planned)

## Recovery
Revert the commit. Ticket rows remain readable by the previous version.

## Evidence
- Note: 2026-12-28 claimed by impl-T-013-a1 at @103e83c (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-28 T-013 and T-014 in parallel on the test stack opspilot-t012, no resets
- Note: 2026-12-28 worker result accepted at b18d262
- Tests: passed @b18d262 — unit 283 passed, db 463 passed, e2e 192 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @b18d262 — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-28 squashed onto main; source equals the candidate
- Integration: passed @b18d262 — source on main identical to the tested candidate
