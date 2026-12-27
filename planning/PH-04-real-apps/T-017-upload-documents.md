---
id: T-017
title: The owner adds runbooks for their own apps
status: pending
kind: feature
requirements: ["R-11"]
depends_on: ["T-006"]
reads: ["docs/API.md","src/server/auth"]
writes: ["supabase/migrations","src/server/knowledge","src/app/api/documents","src/app/(console)/knowledge","tests/uploads","package.json","package-lock.json","tests/access/fixtures.ts"]
resources: ["db-migrations","lockfile"]
owner: null
attempt: 0
budget: 3
base: null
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
- [ ] AC-01 R-11 An uploaded Markdown file and a text PDF become searchable; results name the heading or page. Check: `npm run test:e2e -- uploads` (planned)
- [ ] AC-02 R-11 (negative) A guest's direct upload gets 403 and stores no file or row. Check: `npm run test:db -- uploads` (planned)
- [ ] AC-03 R-11 (negative) A renamed program file, a 4.1 MB file, and an image-only or password-protected PDF are each refused or marked failed with a specific reason, and none appears in search. Check: `npm run test:db -- uploads` (planned)
- [ ] AC-04 R-11 (negative) If processing stops halfway, none of the document is searchable; after 10 minutes without progress it shows as failed, and retrying finishes without duplicate passages. Retrying a document still being processed gets 409. Check: `npm run test:db -- uploads` (planned)
- [ ] AC-05 R-11 (negative) A member's token cannot upload, replace or read files directly in the storage bucket. Check: `npm run test:db -- isolation` (planned)
- [ ] AC-06 R-11 Deleting a document removes its file and passages from search. Evidence already saved from it can still be opened. A shared library document cannot be deleted. Check: `npm run test:db -- uploads` (planned)

## Recovery
Revert the commit. Uploaded documents can be deleted without affecting the shared library.

## Evidence
