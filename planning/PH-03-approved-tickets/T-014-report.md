---
id: T-014
title: Members export an incident report
status: completed
kind: feature
requirements: ["R-12"]
depends_on: ["T-012"]
reads: ["docs/API.md","docs/DATABASE.md"]
writes: ["src/server/reports","src/app/api/incidents/[id]/report.md","src/components/incidents/export-report.tsx","tests/reports","src/app/(console)/incidents/[id]/page.tsx","src/components/incidents/incident-view.tsx","src/components/incidents/incidents.module.css","tests/incidents"]
resources: []
owner: null
attempt: 1
budget: 3
base: 103e83c
---
# T-014 — Members export an incident report

## Outcome
A member downloads one Markdown file that explains the incident to someone who never opened OpsPilot: timeline, findings, quoted evidence, what remains uncertain, decisions and the ticket. It is built from saved data and makes no AI call.

```mermaid
flowchart TD
  A["Export request"] --> B{"Own incident with saved findings?"}
  B -->|"no"| D["404, or 409 report_not_ready"]
  B -->|"yes"| C["Markdown built from saved records"]
```

## Why it waits
- T-012: the decisions and ticket reference that the report includes.

## Acceptance
- [x] AC-01 R-12 The report for an approved incident contains every finding, the snippet behind each citation, the decision with its time, and the ticket number. Exporting twice gives identical text apart from the export time. Check: `npm run test:db -- reports` (planned)
- [x] AC-02 R-12 (negative) An incident without saved findings gets 409 `report_not_ready`, and the button is disabled with the reason. Another workspace's incident gets 404. Check: `npm run test:db -- reports` (planned)
- [x] AC-03 R-12 A partial run's report states near the top which evidence was missing. A denied proposal shows the denial and its reason. Check: `npm run test:db -- reports` (planned)
- [x] AC-04 R-12 (negative) Markdown or HTML inside a log stays inside its quoted block and cannot add headings, links or images to the report. Check: `npm run test:db -- reports` (planned)
- [x] AC-05 R-12 Exporting while a proposal waits works and says "decision pending". Check: `npm run test:db -- reports` (planned)

## Recovery
Revert the commit. No stored data changes.

## Evidence
- Note: 2026-12-28 claimed by impl-T-014-a1 at @103e83c (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-28 T-013 and T-014 in parallel on the test stack opspilot-t012, no resets
- Note: 2026-12-28 worker result accepted at a89431a
- Tests: passed @a89431a — unit 268 passed, db 449 passed, e2e 158 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @a89431a — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-28 squashed onto main; source equals the candidate
- Integration: passed @a89431a — source on main identical to the tested candidate
