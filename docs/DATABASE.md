# Data model — OpsPilot

Status: partly built. Engine: Supabase Postgres with `pgvector`. ORM: none; SQL migrations in `supabase/migrations`. Last changed: 2026-12-30.
Source requirements: [PRD.md](PRD.md). Architecture: [ARCHITECTURE.md](ARCHITECTURE.md). Volume assumptions: A-01, A-02 and A-07 in [DISCOVERY.md](DISCOVERY.md).

## Entities and relationships

```mermaid
erDiagram
    WORKSPACE ||--o{ MEMBERSHIP : grants
    WORKSPACE ||--o{ PROJECT : owns
    PROJECT ||--o{ LOG_EVENT : receives
    PROJECT ||--o{ CHANGE_EVENT : receives
    PROJECT ||--o{ INTAKE_DAY : counts
    PROJECT ||--o| INTAKE_MINUTE : counts
    PROJECT ||--o{ INCIDENT : raises
    INCIDENT ||--o{ INCIDENT_EVENT : records
    INCIDENT ||--o| INVESTIGATION : has
    WORKSPACE {
        uuid id PK
        text kind
        timestamptz expires_at
        int runs_used
        int embedded_searches_used
    }
    MEMBERSHIP {
        uuid workspace_id PK, FK
        uuid user_id PK, FK
        text role
    }
    PROJECT {
        uuid id PK
        uuid workspace_id FK
        text kind
        text key_hash UK
        timestamptz last_log_at
        int log_retention_days
        bool ai_allowed
        text ai_consent_provider
    }
    LOG_EVENT {
        bigint id PK
        uuid project_id FK
        text service
        text level
        timestamptz received_at
    }
    CHANGE_EVENT {
        bigint id PK
        uuid project_id FK
        text reference
    }
    INTAKE_DAY {
        uuid project_id PK, FK
        date day PK
        int logs
        bigint bytes
    }
    INTAKE_MINUTE {
        uuid project_id PK, FK
        int requests
        text refusal
    }
    INCIDENT {
        uuid id PK
        uuid project_id FK
        text fingerprint
        text status
        uuid previous_incident_id FK
    }
    INCIDENT_EVENT {
        uuid incident_id PK, FK
        int seq PK
    }
    INVESTIGATION {
        uuid id PK
        uuid incident_id FK, UK
    }
```

Key takeaway: everything a guest or app creates hangs from one workspace, so isolation and deletion follow a single key.

```mermaid
erDiagram
    INVESTIGATION ||--o{ RUN : has
    RUN ||--o{ RUN_EVENT : emits
    RUN ||--o{ TOOL_CALL : makes
    INVESTIGATION ||--o{ EVIDENCE : collects
    RUN ||--o{ FINDING : produces
    RUN ||--o{ ANSWER_EVIDENCE : cites
    EVIDENCE ||--o{ ANSWER_EVIDENCE : supports
    FINDING ||--o{ FINDING_EVIDENCE : cites
    EVIDENCE ||--o{ FINDING_EVIDENCE : supports
    RUN ||--o| APPROVAL : proposes
    APPROVAL ||--o| TICKET : creates
    DOCUMENT ||--o{ PASSAGE : contains
    RUN {
        uuid id PK
        uuid investigation_id FK
        text kind
        text question
        text answer
        text status
        int segment
        timestamptz lease_until
    }
    RUN_EVENT {
        uuid run_id PK, FK
        int seq PK
    }
    TOOL_CALL {
        uuid id PK
        uuid run_id FK
        text call_key
        int attempt
    }
    EVIDENCE {
        uuid id PK
        uuid investigation_id FK
        text locator
        text snapshot
    }
    ANSWER_EVIDENCE {
        uuid run_id PK, FK
        uuid evidence_id PK, FK
    }
    FINDING {
        uuid id PK
        uuid run_id FK
        text cause_category
        text component
        text qualifier
    }
    FINDING_EVIDENCE {
        uuid finding_id PK, FK
        uuid evidence_id PK, FK
        text relation
    }
    APPROVAL {
        uuid id PK
        uuid run_id FK, UK
        text status
        text payload_hash
    }
    TICKET {
        uuid id PK
        uuid approval_id FK, UK
        text status
        int version
    }
    DOCUMENT {
        uuid id PK
        uuid workspace_id FK
        text status
        int attempt
        text failure
    }
    PASSAGE {
        uuid id PK
        uuid document_id FK
        text locator
        text body
        vector embedding
        text embedding_model
    }
```

Key takeaway: a ticket can exist only through one approval, and findings and answers can cite only stored evidence.

| Entity | Business key | Tenant scope | Owner (who creates or deletes) | Mutable after creation? | Notes |
|---|---|---|---|---|---|
| Workspace | — | itself | Auth creates; the hourly job deletes guests | No | `kind`: guest, owner. Guests have `expires_at` |
| Project | name per workspace | workspace | Auth seeds the demo shop; owner creates real ones | Yes | `kind`: demo, real. Holds the detection threshold (1–1,000) and window (1–60 minutes). Only a real project can have a key: its SHA-256 hash, its first 12 characters to recognise it, and when it was made |
| Log event, change event | batch ID per project | workspace | Intake | No | Redacted before insert |
| Intake day | project and day (UTC) | workspace | Intake | Counts only | Logs, errors, changes and an estimate of their space, for the limits of a connected app and the Integrations screen. Kept for 31 days |
| Intake minute | project | workspace | Intake | Counts only | Requests with the project's key in the current minute, and the last refusal. A table of its own, so that counting never waits for a batch |
| Incident | number per workspace | workspace | Intake function | Status only | Active statuses: open, investigating. `fingerprint` is the service plus the rule, never the message, so one failure with several messages is one incident |
| Investigation | incident | workspace | Runs | No | Groups the runs and evidence of one incident |
| Run | — | workspace | Runs; the agent updates only `answer`, `partial`, `notices` and the counters | Status, lease, counters, answer once | One LangGraph thread per run. `kind`: initial, follow_up. A follow-up holds its `question`, with secrets masked, and its `answer`, which is saved once. An initial run has neither. Status: queued, running, waiting_approval, completed, failed, cancelled. A `partial` flag marks incomplete evidence, and `notices` says what the reader must know. Token counts are null when no provider reported them, and incomplete when `calls_without_usage` is above zero. That number includes failed calls |
| Run event | `event_key` per run | workspace | Runs, through `private.add_run_event` | No | Numbered without gaps. The key is the same when a step repeats, so an event is stored once |
| Run stream | — | workspace | Runs | Expiry only | One open event stream, on whichever server. Counts until `expires_at`, which its server keeps 30 seconds ahead. Deleted when the stream ends; expired rows go when the workspace opens its next stream |
| Tool call | `call_key` and attempt per run | workspace | Agent | No | Status: ok, failed, denied. Holds the masked arguments and the evidence it returned |
| Answer evidence | run and evidence | workspace | Agent | No | What an answer cites, also from earlier runs. No rows when the evidence does not cover the question |
| Evidence | label per investigation; source per run | workspace | Agent | No | A question that finds an unchanged item again uses the row and label it has. Snapshot is copied text, so it survives log expiry. `kind`: log, change, passage, incident. The model cites the label, such as `L3`, and never sees an ID |
| Finding | position per run | workspace | Agent | No | Component and cause category come from fixed lists. Qualifier: well_supported, plausible, weak |
| Approval | run | workspace | Agent creates; a person decides | Decision only, once | Holds the exact title and body and their SHA-256 hash. Status: pending, approved, denied, expired, cancelled. A person and a time are saved for approved and denied only, and a denial has a reason. `expires_at` is 24 hours after it was made. Expiry is applied when the approval is read or decided, and by the hourly job |
| Ticket | approval; number per workspace | workspace | `private.create_ticket` creates; members edit | Yes | Title and body are copied from the approval. Status: open, in_progress, done. `position` orders each column, then `id`; a new ticket goes to the end of open. `version` goes up with each edit, and so also counts them for the limits on changes |
| Document | file name, for the library | workspace, or none for the shared sample library. A generated `scope` ties each passage to a document of the same reach | Seed or owner | Status | Status: processing, ready, failed. Records its last progress time, so processing that stopped for 10 minutes is shown as failed and can be retried. `attempt` goes up with each retry, and only the latest attempt may save anything. `failure` is a code. The file is in the private storage bucket `documents` as `<workspace ID>/<document ID>`. The row is made before the file and deleted before it, so a file without a row is left over. The owner's next upload or deletion removes it |
| Audit event | — | workspace | All modules | No | Sign-ins, decisions, and projects created, changed, given or denied a key, and deleted. `subject_id` is what it was about, such as an approval. AI use of a project is recorded as `ai_use_on:<provider>` and `ai_use_off`, in the transaction that changes it. It counts as on only when `projects.ai_allowed` is true and `ai_consent_provider` is the provider used now. Denied tools are recorded as tool calls |
| Guest creation attempt | — | — | Auth | No | Keyed hash of the visitor's address and a time, for the hourly limit |
| Usage counter | day (UTC) | — | Runs | Count only | Guest runs across all workspaces, as `usage_counters.guest_runs`. The per-workspace limits are lifetime counts on the workspace and are deleted with it. A run that failed because of the AI provider is taken off the workspace's count, once, but not off the day's |

Every workspace-owned table carries `workspace_id`, and child foreign keys include it, so a row cannot point into another workspace. Agent checkpoints live in the `langgraph` schema, which is not exposed through Supabase's API and in which browser roles have no rights. A migration creates its tables exactly as LangGraph's own `setup()` would; a test compares the two, so an upgrade that needs new columns also needs a migration. A run's checkpoints are deleted in the transaction that ends it.

## Invariants

| ID | Invariant (R-ID) | Enforcement | Violating example | Error mapping | Test |
|---|---|---|---|---|---|
| I-01 | A member sees only their workspace (R-01) | Row-level security on every table; workspace in foreign keys | Guest B selects guest A's incident | 404 | `isolation` (planned) |
| I-13 | A member cannot write any row directly, even in their own workspace (R-02, R-09, R-14) | No insert, update or delete rights for browser roles; key hashes not readable | Guest extends their own `expires_at` or sets their role to owner | Permission denied | `isolation` (planned) |
| I-02 | An expired guest has no access (R-14) | Security policies check `expires_at > now()` | Request at 24 h 1 s | 401 | `isolation` (planned) |
| I-03 | One active incident per project and fingerprint (R-03) | Partial unique index while status is open or investigating; insert or update in one statement | Two batches cross the threshold together | None; the second updates | `detection` (planned) |
| I-04 | A batch is stored once (R-13) | Unique (project, batch ID), inserted in the same transaction as its logs | App retries after a timeout | 202 with `duplicate: true` | `intake` |
| I-05 | One active run of each kind per investigation (R-05) | Partial unique index on investigation and kind while status is queued, running or waiting_approval | Double-clicked Start; two questions at once | 200 with the active run; 409 for a question | `runs`, `follow-up` |
| I-06 | One server advances a run (R-07) | Lease taken by conditional update that raises `segment`; each write, checkpoints included, first locks the run and checks segment, status and lease time | A slow server wakes after its lease expired | None; it stops | `resume` |
| I-07 | Findings and answers cite evidence from their own investigation (R-06, R-08) | Foreign keys include the investigation | Model invents an evidence ID | Finding or answer dropped | `citations`, `follow-up` |
| I-08 | A proposal is decided once, before it expires, for the text shown (R-09) | Conditional update on status, expiry, hash and the run still waiting | Approve in two tabs | 409 | `approvals` |
| I-09 | One ticket per approved approval (R-09) | Unique `approval_id`; only `private.create_ticket` creates one, with the run locked, and it requires status approved | Ticket step repeats | None; returns the existing ticket | `approvals`, `resume` |
| I-10 | Guest limits hold under concurrency (R-14) | Conditional counter increments in the same transaction as the new run | Two starts with one run left | 429 | `limits` |
| I-11 | A ticket move is based on the current version (R-10) | Conditional update on `version` | Two tabs move one card | 409 | `tickets` |
| I-12 | A real project has a chosen retention (R-13) | Check: kind is demo, or retention is between 1 and 30 | Project created without a choice | 422 | `projects` |
| I-14 | A key that was replaced or revoked stores nothing (R-13) | `private.store_batch` compares the hash again once the project is locked, and changing the key takes the same lock | The key is replaced while a body is still arriving | 401 | `intake` |
| I-15 | The limits of a connected app hold for requests that arrive together (R-13) | One conditional upsert counts requests; logs and space are checked while the project is locked | 70 requests at once | 429 | `intake` |

Concurrency timeline for I-03, threshold 10, with 6 errors already stored:

| t | Batch A (5 errors) | Batch B (5 errors) |
|---|---|---|
| 1 | Locks the project's row for detection | Waits |
| 2 | Inserts logs, counts 11, inserts the incident, commits | Waits |
| 3 | — | Gets the lock, inserts logs, counts 16, finds the active incident, adds a timeline event |

Without the lock, two batches of 2 errors could each count 8 and miss the threshold that they reach together.

Lock order for every change to a project's incidents: workspace (shared), project, incident. `private.lock_project` takes the first two, so batches, status changes and deletions cannot deadlock. A ticket move takes the workspace (shared), then an advisory lock for the workspace's ticket order, then the ticket. It renumbers only the target column and raises only the moved ticket's version.

Deleting a project (`private.delete_project`) takes the workspace (shared), the project (for update), then the advisory lock of the workspace's ticket order, then the one of its event streams (`run_streams:<workspace>`), and only then deletes. Without the ticket lock, a ticket move that renumbers a column and the deletion could each hold a ticket that the other needs. The project comes before that lock because `private.create_ticket` asks for it while it holds the project. Logs, changes and batch IDs go first, in batches of 10,000, because a million rows take longer than one statement may run. With more than 1,000 incidents, the function first refreshes the statistics of `incidents`: with old ones Postgres may ignore the index `incidents_by_previous`, and the deletion takes too long.

`private.lock_run` starts every write for a run. It locks the workspace, the project and the incident (all shared) and then the run; whoever adds evidence then locks the investigation, and whoever decides about a proposal or creates its ticket then locks the approval. So the whole order is workspace, project, incident, run, approval. It returns the run, so that the caller can compare the segment before writing.

Starting a run locks the workspace for update first, then the project and the incident. A question changes no incident, so it locks only the workspace and then the investigation (shared). That puts the starts of one workspace in a row, so the checks for an active run and for runs left cannot be passed twice. The day's counter comes last, because all guests share it. Ending a run that is given back also locks the workspace for update before the run.

Ticket numbers are taken under an advisory lock for the workspace (`ticket_number:<workspace>`), after the approval was locked. Whatever changes the `position` of tickets should take the same lock.

`private.run_hourly_jobs()` is what `pg_cron` calls every hour, at minute 7. It is a procedure, so that each item has a transaction of its own; call it outside a transaction. An item that fails is reported as a warning, stays as it was, and is tried again in the next hour. To add work, replace `run_hourly_jobs`; the schedule stays. Hosted Supabase stops the whole job after about 2 minutes, so its parts have an order and time limits:

| Part | Starts nothing new after | What it does |
|---|---|---|
| `close_abandoned_runs` | 30 seconds | Ends each run that nobody continues, through `close_if_abandoned` |
| `delete_expired_guests` | 50 seconds | Deletes each guest whose time is up, through `delete_expired_guest` |
| `delete_guest_leftovers` | 10 seconds | Deletes guest creation attempts, and anonymous users without a workspace, that are older than 1 hour |
| `delete_expired_data` | — | Deletes expired logs, changes and batch IDs, at most 5,000 rows in each transaction. Skips rows that are locked, so it never holds up intake |

`private.delete_expired_guest` locks the workspace (for update) and only then decides, by `kind`, `expires_at` and the database's clock, whether it may be deleted. Writes under way hold a shared lock on the workspace, so they finish first, and later ones find nothing: a server that still works on a run stops. Then it takes the advisory locks of tickets and event streams, as deleting a project does. Checkpoints, rows and the anonymous user are deleted in one transaction. It waits at most 5 seconds for a lock.

Concurrency timeline for I-08:

| t | Tab A | Tab B |
|---|---|---|
| 1 | Update to approved where pending: 1 row | Same update waits on the row |
| 2 | Commits | Re-checks the condition: 0 rows, returns 409 |

## Queries and indexes

| Query | Predicate | Order + limit | Expected rows | Index | measured / assumed |
|---|---|---|---|---|---|
| Recent errors for a rule | project, service, level is error or fatal, received since the window start or the last incident's end | — | under 1,000 | (project_id, service, received_at) where level in ('error', 'fatal') | assumed |
| Log tool and incident logs | project, service, app's time or time of arrival in range | closest to the opening, limit 40 or 101 on each side | 200 | (project_id, service, occurred_at) and (project_id, service, received_at), combined | measured with 140,000 logs: under 1 ms for one service. The agent's search of all services reads the whole table, 20 ms |
| Change tool and incident changes | project, app's time or time of arrival in range | newest, limit 21 or 51 | 50 | (project_id, occurred_at) and (project_id, received_at), combined | assumed |
| Incident queue | workspace, filters | opened_at desc, id desc, limit 50 | 50 | (workspace_id, opened_at desc, id desc) | assumed |
| Event stream | run, seq after N | seq | under 200 | primary key | assumed |
| Ticket board | workspace | status, position, id | under 100 | (workspace_id, status, position) | assumed |
| Keyword search | shared or own documents, text match | rank, limit 20 | 20 | GIN on the text index column | assumed |
| Vector search | shared or own documents | distance, limit 20 | 20 | none, exact scan (ADR-003) | assumed |
| Approvals | workspace, status | created_at desc, id desc, limit 20 or 100 | under 100 | (workspace_id, created_at desc, id desc); (workspace_id, expires_at) where status = 'pending' for those that have expired | assumed |
| Cleanup | guest and expired | expires_at | under 100 | (expires_at) where kind = 'guest' | assumed |

## Retention and deletion

| Entity | Delete type | Retention | Dependents on delete | Personal data fields |
|---|---|---|---|---|
| Guest workspace | Hard | 24 hours (D-07); the hourly job deletes it soon after | All rows cascade. Agent checkpoints and the anonymous user are deleted in the same transaction. A guest who added an email keeps the account, without a workspace | Anonymous user ID |
| Demo logs in the owner workspace | Hard | 7 days by time of arrival, by the hourly job. Changes and batch IDs stay | Evidence snapshots remain | None |
| Real app logs and changes | Hard | Chosen per project, 1–30 days by time of arrival (D-17), by the hourly job | Evidence snapshots remain until the incident or project is deleted | Possible in log text; recognised secrets are masked |
| Intake batch IDs | Hard | Real projects: 7 days, longer than any client retries. Guests: until the workspace is deleted, because they count towards the failure limit | None | None |
| Real project | Hard, by the owner | Until deleted | Logs, counts, incidents, investigations, approvals, tickets, checkpoints. Entries in the audit events remain | As above |
| Approvals and tickets | Hard, with their incident | As long as the incident | A deleted approval takes its ticket with it | ID of the person who decided; possible in the text of a reason |
| Guest creation attempts | Hard | 1 hour; older rows are deleted on each new attempt and by the hourly job | None | Keyed hash of a network address |
| Anonymous users without a workspace, left when entering the demo failed | Hard | 1 hour, by the hourly job | Sessions, tokens and identities | Anonymous user ID |
| Uploaded documents | Hard, by the owner | Until deleted | Passages cascade; the file is deleted right after. Evidence snapshots remain | Possible in the text; it is not masked |
| Usage counters | None | Kept; one small row per day | None | None |

Supabase backups and AI provider copies are outside this deletion path. The Integrations screen says so before AI use is turned on.

## Migration plan

New database, so each task adds forward-only migrations. All of them share the `db-migrations` resource and run one at a time. After PH-05 launches, each change must stay compatible with the previous app version.

Last reversible step: before `20261230120000_guest_cleanup.sql` is applied where the hourly job is active. After that, deleted guest data cannot be recovered, which is intended.

## Open decisions

| ID | Question | Blocks | Default if unanswered |
|---|---|---|---|
| D-17 | Retention for each real app | decided | The form suggests 7 days; the owner can choose 1–30 |
