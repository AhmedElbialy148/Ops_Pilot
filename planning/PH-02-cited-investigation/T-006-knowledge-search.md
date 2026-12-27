---
id: T-006
title: Members find runbook passages by words or meaning
status: pending
kind: feature
requirements: ["R-11","R-14"]
depends_on: ["T-002","T-003"]
reads: ["docs/adr/ADR-003-hybrid-search-in-postgres.md","docs/spikes/runtime.md","src/server/auth"]
writes: ["supabase/migrations","src/server/knowledge","src/server/ai/embeddings.ts","src/app/api/knowledge","src/app/api/documents/route.ts","src/app/(console)/knowledge","content/library","scripts/seed-library.mjs","tests/knowledge","package.json","package-lock.json","src/components/shell/nav.ts","scripts/dev.mjs",".env.example","tests/access/fixtures.ts"]
resources: ["db-migrations","lockfile"]
owner: null
attempt: 0
budget: 3
base: null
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
- [ ] AC-01 R-11 For 10 labelled queries (5 exact identifiers, 5 reworded descriptions), the expected passage is in the top 5, with document title and location. Recorded embeddings are used, so no AI key is needed. Check: `npm run test:db -- knowledge` (planned)
- [ ] AC-02 R-11 (negative) When the embedding call fails, keyword results are returned with `degraded: true` and the screen shows a notice. Check: `npm run test:db -- knowledge` (planned)
- [ ] AC-03 R-11 (negative) A member cannot see another workspace's private document through search or listing, and cannot change a library document. Check: `npm run test:db -- isolation` (planned)
- [ ] AC-04 R-11 Running the seed twice leaves the same number of documents and passages. No library document names an evaluation answer. Check: `npm run test:db -- knowledge` (planned)
- [ ] AC-05 R-11 A search with no match says so. Search p95 with 5,000 passages is measured and recorded against the 300 ms limit in ADR-003. Check: `npm run perf -- knowledge` (planned)
- [ ] AC-06 R-14 (negative) With `GUEST_RUNS_ENABLED` off, or after 30 meaning-based searches, a guest gets keyword results and the embedding adapter is not called. Two searches sent together cannot pass the limit. Check: `npm run test:db -- limits` (planned)
- [ ] AC-07 R-11 After `npm run dev:local` on a clean checkout with no AI key, the library is loaded with recorded embeddings, and a search returns results. Check: `npm run test:e2e -- knowledge` (planned)

## Recovery
Revert the commit. The library can be rebuilt from `content/library`.

## Evidence
