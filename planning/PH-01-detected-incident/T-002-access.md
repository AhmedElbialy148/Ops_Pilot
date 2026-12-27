---
id: T-002
title: Guests and the owner enter isolated workspaces
status: pending
kind: feature
requirements: ["R-01","R-02"]
depends_on: ["T-001"]
reads: ["docs/API.md","docs/DATABASE.md"]
writes: ["supabase/migrations","supabase/seed.sql","src/server/auth","src/app/api/session","src/app/(auth)","src/app/(console)/layout.tsx","src/components/shell","tests/access","src/app/(console)/overview","scripts/create-owner.mjs","scripts/dev.mjs","package.json",".env.example","README.md","tests/smoke"]
resources: ["db-migrations"]
owner: null
attempt: 0
budget: 3
base: null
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
- [ ] AC-01 R-01 `POST /api/session/guest` returns 201 and creates one anonymous user, one guest workspace expiring in 24 hours, one membership and one healthy demo project. Check: `npm run test:db -- access` (planned)
- [ ] AC-02 R-02 The owner account created by the setup command signs in to the same workspace each time and sees Integrations in the navigation; a guest does not. Check: `npm run test:e2e -- access` (planned)
- [ ] AC-03 R-01 (negative) Using guest B's token directly against Supabase, selecting, updating and inserting rows in guest A's workspace returns or changes 0 rows on every table. The test lists tables from the database, so a new table without a policy fails it. Check: `npm run test:db -- isolation` (planned)
- [ ] AC-04 R-01 (negative) One second after `expires_at`, the guest's session gets 401 `workspace_expired`, and direct Supabase reads return 0 rows. Check: `npm run test:db -- isolation` (planned)
- [ ] AC-05 R-02 (negative) Signing in with any other account, including a new or guest account that claims the owner's email, shows "This account has no access" and creates no workspace or membership. Check: `npm run test:e2e -- access` (planned)
- [ ] AC-06 R-01 (negative) A write without this site's `Origin` gets 403 and changes nothing; the 6th guest creation in an hour from one address gets 429 and leaves no partial workspace, while another address still succeeds. Check: `npm run test:db -- access` (planned)
- [ ] AC-07 R-02 (negative) Using a guest's token directly against Supabase, inserting, updating and deleting rows in the guest's **own** workspace is refused on every table, including setting the role to owner and extending `expires_at`. The test lists tables from the database. Check: `npm run test:db -- isolation` (planned)
- [ ] AC-08 R-01 The stored visitor address is a keyed hash, never the address itself, and rows older than an hour are gone after the next guest is created. Check: `npm run test:db -- access` (planned)

## Recovery
Revert the commit and reset the local database. After launch, use a forward migration.

## Evidence
