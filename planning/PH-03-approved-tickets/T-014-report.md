---
id: T-014
title: Members export an incident report
status: pending
kind: feature
requirements: ["R-12"]
depends_on: ["T-012"]
reads: ["docs/API.md","docs/DATABASE.md"]
writes: ["src/server/reports","src/app/api/incidents/[id]/report.md","src/components/incidents/export-report.tsx","tests/reports"]
resources: []
owner: null
attempt: 0
budget: 3
base: null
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
- [ ] AC-01 R-12 The report for an approved incident contains every finding, the snippet behind each citation, the decision with its time, and the ticket number. Exporting twice gives identical text apart from the export time. Check: `npm run test:db -- reports` (planned)
- [ ] AC-02 R-12 (negative) An incident without saved findings gets 409 `report_not_ready`, and the button is disabled with the reason. Another workspace's incident gets 404. Check: `npm run test:db -- reports` (planned)
- [ ] AC-03 R-12 A partial run's report states near the top which evidence was missing. A denied proposal shows the denial and its reason. Check: `npm run test:db -- reports` (planned)
- [ ] AC-04 R-12 (negative) Markdown or HTML inside a log stays inside its quoted block and cannot add headings, links or images to the report. Check: `npm run test:db -- reports` (planned)
- [ ] AC-05 R-12 Exporting while a proposal waits works and says "decision pending". Check: `npm run test:db -- reports` (planned)

## Recovery
Revert the commit. No stored data changes.

## Evidence
