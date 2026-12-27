# Roadmap — OpsPilot

Source documents: [discovery](../docs/DISCOVERY.md), [requirements](../docs/PRD.md), [architecture](../docs/ARCHITECTURE.md), [API](../docs/API.md), [database](../docs/DATABASE.md). Original idea: a private blueprint, not published here. Where they differ, the documents in `docs/` win.
Status lives in task headers only. For the live view, run `node .claude/skills/engineering/scripts/board.mjs planning`.

## MVP scope

The scope tree is in the [PRD](../docs/PRD.md#scope).

## Phases

```mermaid
flowchart LR
  PH01["PH-01 Detected incident (T-001 to T-005)"] --> PH02["PH-02 Cited investigation (T-006 to T-011)"]
  PH02 --> PH03["PH-03 Approved tickets (T-012 to T-014)"]
  PH02 --> PH04["PH-04 Real apps (T-015 to T-017)"]
  PH03 --> PH05["PH-05 Public demo (T-018 to T-020)"]
  PH04 --> PH05
```

Key takeaway: detection comes first, then trust in the agent. Tickets and real apps can then be done in either order before strangers are invited.

| Phase | Demonstrable result | Why it is a separate phase | Requires | Plan |
|---|---|---|---|---|
| PH-01 | A guest breaks the shop and one incident opens | First demo; retires the hosting risk | none | [PLAN](PH-01-detected-incident/PLAN.md) |
| PH-02 | An investigation survives a restart and every claim is cited | Everything later relies on trustworthy findings | PH-01 | [PLAN](PH-02-cited-investigation/PLAN.md) |
| PH-03 | An approval creates one ticket; a report is exported | First time the agent's output creates something | PH-02 | [PLAN](PH-03-approved-tickets/PLAN.md) |
| PH-04 | A deliberate failure in a real app opens an incident | Opens a public endpoint and handles real data | PH-02 | [PLAN](PH-04-real-apps/PLAN.md) |
| PH-05 | A stranger completes the demo; expired data is deleted | Irreversible deletion, cost and abuse | PH-03, PH-04 | [PLAN](PH-05-public-demo/PLAN.md) |

## Decisions that shape the plan

| ID | Decision | Status | Affects |
|---|---|---|---|
| D-01 | Guest demo plus owner sign-in | decided | R-01, R-02; T-002 |
| D-02 | Free Gemini while building; launch model chosen later | decided | T-003, T-019, T-020 |
| D-03 | Tickets inside OpsPilot | decided | R-09, R-10; T-012, T-013 |
| D-05 | Table and board, switchable | decided | T-013 |
| D-07 | Guest data deleted after 24 hours | decided | T-002, T-018 |
| D-08 | Demo shop plus real apps | decided | R-03, R-13; T-004, T-015 |
| D-09 | Vercel hosting | defaulted-reversible | T-003, T-008 |
| D-20 | Owner signs in with email and password | defaulted-reversible | T-002 |
| D-17 | Log retention chosen per real app | deferred to PH-04 | T-015 |
| D-18 | AI use on real logs is off until turned on | deferred to PH-04 | T-016 |
| D-19 | Which real app comes first | deferred to PH-04 | PH-04 exit |

The full list, including the other defaults, is in [DISCOVERY.md](../docs/DISCOVERY.md#decisions).

## Exclusions
- GitHub issues: would become another action after approval (ADR-002).
- Silent-app checks and notifications: would follow PH-04 as a new phase.
- Guest uploads, rollbacks, extra roles, PDF reports and scanned documents: see the [PRD exclusions](../docs/PRD.md#exclusions).

## Rollout and rollback
1. Local only through PH-03. T-003 and PH-04 may use a private deployment if the owner approves it.
2. Public launch after PH-05, with live runs off until the launch model is chosen.
3. Roll back by redeploying the previous version; migrations stay compatible with it. The cleanup job is the irreversible step and is enabled last.
