---
id: T-003
title: Decide whether runs can resume on the free hosting setup
status: completed
kind: spike
requirements: ["R-07"]
depends_on: ["T-001"]
reads: ["docs/ARCHITECTURE.md"]
writes: ["spikes/runtime","docs/spikes/runtime.md","docs/adr"]
resources: []
owner: null
attempt: 2
budget: 3
base: b2f072d
---
# T-003 — Decide whether runs can resume on the free hosting setup

## Outcome
A written answer, with recorded output, to four questions that could change the architecture. Code stays in `spikes/runtime`, with its own `package.json`, and is not shipped. It needs the owner to provide a free Supabase project and a Gemini key; deploying a test page to Vercel needs the owner's go-ahead.

```mermaid
flowchart TD
  A["Three-step test graph"] --> B{"Continues after the process is killed, through the pooler?"}
  B -->|"yes"| C["Keep ADR-001"]
  B -->|"no"| D{"Works through the session pooler?"}
  D -->|"yes"| E["Keep ADR-001 and record the connection setting"]
  D -->|"no"| F["Propose option B, one container"]
```

## Why it waits
- T-001: the project toolchain and package versions being tested.

## Acceptance
- [x] AC-01 R-07 `docs/spikes/runtime.md` records whether a LangGraph run using `PostgresSaver` in a private schema, through Supabase's transaction pooler, continues after its process is killed in step 2 of 3, and which steps ran again. Check: `node spikes/runtime/resume.mjs` output (planned)
- [x] AC-02 R-07 The record covers the case where the process is killed before the first checkpoint is saved. Check: same script (planned)
- [x] AC-03 The record lists the chosen model ID, a successful tool call, the embedding size returned, and a comparison of the free models by answers and median duration. It gives the account's request limits, or says they are not recorded. Check: `node spikes/runtime/gemini.mjs` output (planned)
- [x] AC-04 The record states whether guest creation from the server is limited per visitor or shared by everyone, and whether an hourly scheduled job runs on the Supabase Free project and, if a test deployment was allowed, how long `after()` work ran on Vercel. Anything not tested is marked "not tested". Check: recorded query output (planned)
- [x] AC-05 ADR-001 is marked accepted, or a replacement ADR is proposed, citing these results.

## Recovery
Delete `spikes/runtime`. The written record stays.

## Evidence
- Note: 2026-12-27 claimed by impl-T-003-a1 at @4d4fc8e (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-27 parallel with T-002; uses its own Supabase stack on ports 554xx
- Reason: 2026-12-27 blocked from in_progress — AC-03 needs the owner's Gemini key and AC-04 a hosted Supabase project, both in .env.spike. AC-01 and AC-02 pass on the local pooler; see docs/spikes/runtime.md
- Reason: 2026-12-27 unblocked — Gemini key provided; hosted database checks moved before the first deployment (T-020)
- Note: 2026-12-27 claimed by impl-T-003-a2 at @b2f072d (attempt 2/3) by coord-20261227-1317-afe9
- Tests: n/a @b2f072d — spike; results in docs/spikes/runtime.md
- Review: approved @b2f072d — by coordinator (self); conclusions match the recorded output
- Note: 2026-12-27 scripts and record added on main; not shipped with the app
- Integration: passed @b2f072d — record complete; hosted items marked not tested
