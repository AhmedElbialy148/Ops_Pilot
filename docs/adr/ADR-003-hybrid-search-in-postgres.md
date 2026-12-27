# ADR-003 — Search knowledge with keywords and embeddings in Postgres

Status: accepted, built in T-006. Measured on 5,000 passages: p95 49 ms on a developer machine, without the provider's own time
Date: 2026-12-27
Deciders: project owner
Requirements: R-06, R-11

## Context

Runbooks contain exact identifiers, which suit keyword search, and descriptions phrased differently from the logs, which suit embeddings. The knowledge base stays under 5,000 passages (A-07). `gemini-embedding-001` returns 3,072 values by default, while pgvector's HNSW index on `vector` stops at 2,000 dimensions.

## Decision

We will store passages in Supabase Postgres, rank them by full-text search and by exact vector distance, and merge both lists with reciprocal rank fusion (k = 50, the value in Supabase's guide). There is no approximate vector index in the MVP. Sample documents are stored once and shared read-only by all workspaces.

## Alternatives considered

| Option | Why not chosen | What would make it the better choice |
|---|---|---|
| Keyword search only | Misses differently worded runbooks | T-019 shows embeddings add nothing |
| A dedicated vector database | A second store and another account for a few thousand rows | Millions of passages |
| HNSW index on `halfvec` | Extra tuning with no measured need | Search p95 over 300 ms |

## Consequences

- Positive: one database, exact results, and a natural fallback to keywords.
- Negative: changing the embedding model means re-embedding every passage, so each passage records its model.
- Follow-ups: T-006.

## Verification

T-006 checks that known queries return the expected passage in the top 5 and measures the search time.

## Revisit when

Passages exceed 5,000, or search p95 passes 300 ms.
