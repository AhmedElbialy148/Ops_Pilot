---
id: T-006
title: Members find runbook passages by words or meaning
status: completed
kind: feature
requirements: ["R-11","R-14"]
depends_on: ["T-002","T-003"]
reads: ["docs/adr/ADR-003-hybrid-search-in-postgres.md","docs/spikes/runtime.md","src/server/auth"]
writes: ["supabase/migrations","src/server/knowledge","src/server/ai/embeddings.ts","src/app/api/knowledge","src/app/api/documents/route.ts","src/app/(console)/knowledge","content/library","scripts/seed-library.mjs","tests/knowledge","package.json","package-lock.json","src/components/shell/nav.ts","scripts/dev.mjs",".env.example","tests/access/fixtures.ts"]
resources: ["db-migrations","lockfile"]
owner: null
attempt: 1
budget: 3
base: 28b82e5
---
# T-006 — Members find runbook passages by words or meaning

## Outcome
A shared library of at least 8 original sample runbooks and past-incident write-ups is searchable from the Knowledge screen and by the agent. Results combine keyword and meaning-based ranking and show where each passage came from. Owner uploads belong to T-017.

```mermaid
flowchart TD
  A["Search text"] --> B{"1 to 200 characters?"}
  B -->|"no"| D["422; nothing searched"]
  B -->|"yes"| C{"Embedding service available?"}
  C -->|"yes"| E["Merged results"]
  C -->|"no"| F["Keyword results with a notice"]
```

## Why it waits
- T-002: the isolation pattern for shared and private documents.
- T-003: the embedding model, its vector size and its limits.

## Acceptance
- [x] AC-01 R-11 For 10 labelled queries (5 exact identifiers, 5 reworded descriptions), the expected passage is in the top 5, with document title and location. Recorded embeddings are used, so no AI key is needed. Check: `npm run test:db -- knowledge` (planned)
- [x] AC-02 R-11 (negative) When the embedding call fails, keyword results are returned with `degraded: true` and the screen shows a notice. Check: `npm run test:db -- knowledge` (planned)
- [x] AC-03 R-11 (negative) A member cannot see another workspace's private document through search or listing, and cannot change a library document. Check: `npm run test:db -- isolation` (planned)
- [x] AC-04 R-11 Running the seed twice leaves the same number of documents and passages. No library document names an evaluation answer. Check: `npm run test:db -- knowledge` (planned)
- [x] AC-05 R-11 A search with no match says so. Search p95 with 5,000 passages is measured and recorded against the 300 ms limit in ADR-003. Check: `npm run perf -- knowledge` (planned)
- [x] AC-06 R-14 (negative) With `GUEST_RUNS_ENABLED` off, or after 30 meaning-based searches, a guest gets keyword results and the embedding adapter is not called. Two searches sent together cannot pass the limit. Check: `npm run test:db -- limits` (planned)
- [x] AC-07 R-11 After `npm run dev:local` on a clean checkout with no AI key, the library is loaded with recorded embeddings, and a search returns results. Check: `npm run test:e2e -- knowledge` (planned)

## Recovery
Revert the commit. The library can be rebuilt from `content/library`.

## Evidence
- Note: 2026-12-27 claimed by impl-T-006-a1 at @28b82e5 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-27 first task in PH-02
- Note: 2026-12-27 worker result accepted at 1e51390
- Tests: passed @1e51390 — unit 135 passed, db 181 passed, e2e 68 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @1e51390 — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-27 squashed onto main; source equals the candidate
- Integration: passed @1e51390 — source on main identical to the tested candidate
