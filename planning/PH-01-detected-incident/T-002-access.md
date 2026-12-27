---
id: T-002
title: Guests and the owner enter isolated workspaces
status: completed
kind: feature
requirements: ["R-01","R-02"]
depends_on: ["T-001"]
reads: ["docs/API.md","docs/DATABASE.md"]
writes: ["supabase/migrations","supabase/seed.sql","src/server/auth","src/app/api/session","src/app/(auth)","src/app/(console)/layout.tsx","src/components/shell","tests/access","src/app/(console)/overview","scripts/create-owner.mjs","scripts/dev.mjs","package.json",".env.example","README.md","tests/smoke","src/app/page.tsx","src/app/page.module.css","src/server/db","src/proxy.ts","src/app/(console)/error.tsx","src/app/(console)/error.module.css"]
resources: ["db-migrations"]
owner: null
attempt: 1
budget: 3
base: 549e752
---
# T-002 — Guests and the owner enter isolated workspaces

## Outcome
A visitor clicks "Try the demo" and lands on `/overview` in a private workspace that shows its expiry time. `/` stays the public landing page. The owner signs in to a permanent workspace. Every later table follows the isolation pattern set here: workspace ID on each row, row-level security, and one server function that turns a session into user, workspace and role. Deleting expired workspaces belongs to T-018; refusing expired guests belongs here.

```mermaid
flowchart TD
  A["Request with a session cookie"] --> B{"Membership found and not expired?"}
  B -->|"no"| D["401 or no-access page; nothing created"]
  B -->|"yes"| C{"Owner-only operation as a guest?"}
  C -->|"yes"| E["403; nothing changed"]
  C -->|"no"| F["Runs inside that workspace only"]
```

## Why it waits
- T-001: the commands, database clients and error helper.

## Acceptance
- [x] AC-01 R-01 `POST /api/session/guest` returns 201 and creates one anonymous user, one guest workspace expiring in 24 hours, one membership and one healthy demo project. Check: `npm run test:db -- access` (planned)
- [x] AC-02 R-02 The owner account created by the setup command signs in to the same workspace each time and sees Integrations in the navigation; a guest does not. Check: `npm run test:e2e -- access` (planned)
- [x] AC-03 R-01 (negative) Using guest B's token directly against Supabase, selecting, updating and inserting rows in guest A's workspace returns or changes 0 rows on every table. The test lists tables from the database, so a new table without a policy fails it. Check: `npm run test:db -- isolation` (planned)
- [x] AC-04 R-01 (negative) One second after `expires_at`, the guest's session gets 401 `workspace_expired`, and direct Supabase reads return 0 rows. Check: `npm run test:db -- isolation` (planned)
- [x] AC-05 R-02 (negative) Signing in with any other account, including a new or guest account that claims the owner's email, shows "This account has no access" and creates no workspace or membership. Check: `npm run test:e2e -- access` (planned)
- [x] AC-06 R-01 (negative) A write without this site's `Origin` gets 403 and changes nothing; the 6th guest creation in an hour from one address gets 429 and leaves no partial workspace, while another address still succeeds. Check: `npm run test:db -- access` (planned)
- [x] AC-07 R-02 (negative) Using a guest's token directly against Supabase, inserting, updating and deleting rows in the guest's **own** workspace is refused on every table, including setting the role to owner and extending `expires_at`. The test lists tables from the database. Check: `npm run test:db -- isolation` (planned)
- [x] AC-08 R-01 The stored visitor address is a keyed hash, never the address itself, and rows older than an hour are gone after the next guest is created. Check: `npm run test:db -- access` (planned)

## Recovery
Revert the commit and reset the local database. After launch, use a forward migration.

## Evidence
- Note: 2026-12-27 claimed by impl-T-002-a1 at @549e752 (attempt 1/3) by coord-20261227-1317-afe9
- Note: 2026-12-27 parallel with T-003; no shared files or database
- Note: 2026-12-27 result accepted; reviewer findings fixed in fa8a4ed and 01e3ae9; writes widened for src/proxy.ts, src/server/db and the error page, no live conflict
- Tests: passed @01e3ae9 — test 21, test:db 38, test:e2e 28 passed; lint, typecheck, build clean; 0 failed, 0 skipped
- Review: approved @01e3ae9 — by reviewer (independent) at fa8a4ed, 0 blocking; the last delta (rate-limit and outage handling, README) reviewed by coordinator (self)
- Note: 2026-12-27 squashed onto main; source tree equals the candidate
- Integration: passed @01e3ae9 — squashed onto main, source identical to the tested candidate
