---
id: T-017
title: The owner adds runbooks for their own apps
status: completed
kind: feature
requirements: ["R-11"]
depends_on: ["T-006"]
reads: ["docs/API.md","src/server/auth"]
writes: ["supabase/migrations","supabase/config.toml","src/server/knowledge","src/server/storage","src/server/db","src/app/api/documents","src/app/(console)/knowledge","src/components/knowledge","tests/uploads","tests/knowledge","tests/access","tests/smoke","package.json","package-lock.json","next.config.ts",".env.example","README.md","docs/API.md","docs/DATABASE.md","docs/ARCHITECTURE.md"]
resources: ["db-migrations","lockfile"]
owner: null
attempt: 1
budget: 3
base: d424c66
---
# T-017 — The owner adds runbooks for their own apps

## Outcome
The owner uploads a Markdown or text-based PDF file and can search it once processing finishes. The screen warns that the text is sent to the embedding provider. Guests see the library without upload controls.

```mermaid
flowchart TD
  A["Upload"] --> B{"Owner, supported type, up to 4 MB?"}
  B -->|"no"| D["403, 413 or 422; nothing stored"]
  B -->|"yes"| C{"Readable text found?"}
  C -->|"no"| E["Marked failed with the reason; not searchable"]
  C -->|"yes"| F["Searchable with page or heading location"]
```

## Why it waits
- T-006: the document tables, passage splitting and search.

## Acceptance
- [x] AC-01 R-11 An uploaded Markdown file and a text PDF become searchable; results name the heading or page. Check: `npm run test:e2e -- uploads` (planned)
- [x] AC-02 R-11 (negative) A guest's direct upload gets 403 and stores no file or row. Check: `npm run test:db -- uploads` (planned)
- [x] AC-03 R-11 (negative) A renamed program file, a 4.1 MB file, and an image-only or password-protected PDF are each refused or marked failed with a specific reason, and none appears in search. Check: `npm run test:db -- uploads` (planned)
- [x] AC-04 R-11 (negative) If processing stops halfway, none of the document is searchable; after 10 minutes without progress it shows as failed, and retrying finishes without duplicate passages. Retrying a document still being processed gets 409. Check: `npm run test:db -- uploads` (planned)
- [x] AC-05 R-11 (negative) A member's token cannot upload, replace or read files directly in the storage bucket. Check: `npm run test:db -- isolation` (planned)
- [x] AC-06 R-11 Deleting a document removes its file and passages from search. Evidence already saved from it can still be opened. A shared library document cannot be deleted. Check: `npm run test:db -- uploads` (planned)

## Recovery
Revert the commit. Uploaded documents can be deleted without affecting the shared library.

## Evidence
- Note: 2026-12-28 claimed by impl-T-017-a1 at @d424c66 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-30 worker result accepted at da76538
- Tests: passed @da76538 — unit 407 passed, db 574 passed, e2e 218 passed; lint, typecheck, build, perf clean; 0 failed, 0 skipped
- Review: approved @da76538 — by coordinator (self); the independent review is done once at the end of the phase
- Note: 2026-12-30 squashed onto main; source equals the candidate
- Integration: passed @da76538 — source on main identical to the tested candidate
