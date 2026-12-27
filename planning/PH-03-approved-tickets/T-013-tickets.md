---
id: T-013
title: Members manage tickets as a table or a board
status: pending
kind: feature
requirements: ["R-10"]
depends_on: ["T-012"]
reads: ["docs/API.md","src/components/ui"]
writes: ["supabase/migrations","src/server/tickets","src/app/api/tickets","src/app/(console)/tickets","src/components/tickets","tests/tickets","package.json","package-lock.json","src/components/shell/nav.ts"]
resources: ["db-migrations","lockfile"]
owner: null
attempt: 0
budget: 3
base: null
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
- [ ] AC-01 R-10 Dragging a card from Open to Done, then switching to Table, shows Done. After a reload the view, status and order are unchanged. Check: `npm run test:e2e -- tickets` (planned)
- [ ] AC-02 R-10 The same move works with the keyboard alone and is announced to screen readers. At 390 px a menu offers the same moves. Check: `npm run test:e2e -- tickets` (planned)
- [ ] AC-03 R-10 (negative) When the save fails, the card returns to its previous place with a message, and a second card moved meanwhile keeps its new place. Check: `npm run test:e2e -- tickets` (planned)
- [ ] AC-04 R-10 (negative) Two tabs move the same card; the later one gets 409 and then shows the stored position. Check: `npm run test:db -- tickets` (planned)
- [ ] AC-05 R-10 (negative) Another workspace's ticket gets 404, and sending `approvalId` or `workspaceId` gets 422; nothing changes. Check: `npm run test:db -- isolation` (planned)
- [ ] AC-06 R-10 With no tickets, both views explain that tickets come from approved proposals and link to Incidents. Check: `npm run test:e2e -- tickets` (planned)
- [ ] AC-07 R-10 Editing a ticket's title and body saves and shows in both views. An empty title gets 422 and keeps the typed text. The approved text in the approval history does not change. Check: `npm run test:e2e -- tickets` (planned)

## Recovery
Revert the commit. Ticket rows remain readable by the previous version.

## Evidence
