---
id: T-005
title: Members browse incidents and change their status
status: completed
kind: feature
requirements: ["R-04","R-03"]
depends_on: ["T-004"]
reads: ["docs/API.md","src/server/auth","src/components/ui","Project_Blueprint/ui/OpsPilot.html"]
writes: ["src/server/incidents","src/app/api/incidents/route.ts","src/app/api/incidents/[id]/route.ts","src/app/(console)/overview/page.tsx","src/app/(console)/incidents/page.tsx","src/app/(console)/incidents/[id]/page.tsx","src/components/incidents","tests/incidents","src/components/shell/nav.ts","src/app/(console)/demo-shop/shop-part.tsx","tests/detection/detection.e2e.ts","tests/access/isolation.db.test.ts","playwright.config.ts"]
resources: []
owner: null
attempt: 1
budget: 3
base: 054b905
---
# T-005 — Members browse incidents and change their status

## Outcome
The command center (`/overview`, where people land after entering) and the incident queue show real data from the workspace, in the prototype's style. The detail page shows the timeline, related logs and recent changes. Figures that cannot be calculated yet are left out, not invented. The investigation panel is added in T-009.

```mermaid
flowchart TD
  A["Status change with the status the person saw"] --> B{"Still the stored status, and allowed?"}
  B -->|"no"| D["409 with the current status; nothing changed"]
  B -->|"yes"| C["Status saved and added to the timeline"]
```

## Why it waits
- T-004: the incident, log and change tables, and incidents to show.

## Acceptance
- [x] AC-01 R-04 With incidents of mixed severity, service and status, each filter returns exactly the matching ones, and paging through 120 incidents while new ones arrive returns each original once. Check: `npm run test:db -- incidents` (planned)
- [x] AC-02 R-04 The detail page shows timeline, logs and changes for that incident; closing it adds a timeline entry with person and time. Check: `npm run test:e2e -- incidents` (planned)
- [x] AC-03 R-04 (negative) Two people change the same incident from `open`; the second gets 409 with the current status, and one timeline entry exists. Check: `npm run test:db -- incidents` (planned)
- [x] AC-04 R-04 (negative) Another workspace's incident ID gives the same 404 as a random ID, on the page and in the API. Check: `npm run test:db -- isolation` (planned)
- [x] AC-05 R-04 Loading, empty, no-match and error states each render; the screens pass axe and a keyboard walk at 390 px and 1440 px. Check: `npm run test:e2e -- incidents` (planned)
- [x] AC-06 R-04 With 200 incidents and 50,000 logs, the list's p95 over 100 requests is under 500 ms. Check: `npm run perf -- incidents` (planned)
- [x] AC-07 R-04 (negative) Changing a closed incident gets 409. Reopening a resolved incident while a newer one for the same failure is active gets 409 `state_conflict` naming the newer one; both keep their status. A reopen that overlaps an arriving batch neither fails the batch nor leaves two active incidents, because every status change takes the lock described in the detection migration. Check: `npm run test:db -- incidents` (planned)
- [x] AC-08 R-03 After breaking the demo shop, the incident named on its card links to that incident's page. Check: `npm run test:e2e -- detection` (planned)

## Recovery
Revert the commit. Stored incidents are unaffected.

## Evidence
- Note: 2026-12-27 claimed by impl-T-005-a1 at @054b905 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-27 last build task in PH-01
- Note: 2026-12-27 result accepted; 3 review findings fixed and browser workers capped at 4 in 21f2bd5
- Tests: passed @21f2bd5 — test 108, test:db 132, test:e2e 56, perf 2 passed; lint, typecheck, build clean; 0 failed, 0 skipped
- Review: approved @21f2bd5 — by reviewer (independent) at 9844301, 0 blocking; the last delta (3 fixes, test settings) reviewed by coordinator (self)
- Note: 2026-12-27 squashed onto main; source tree equals the candidate
- Integration: passed @21f2bd5 — squashed onto main, source identical to the tested candidate
