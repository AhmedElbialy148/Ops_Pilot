# Architecture — OpsPilot

Requirements: [PRD.md](PRD.md). Decisions: [ADR-001](adr/ADR-001-single-deployment-resumable-runs.md), [ADR-002](adr/ADR-002-approval-boundary.md), [ADR-003](adr/ADR-003-hybrid-search-in-postgres.md), [ADR-004](adr/ADR-004-push-intake-and-detection.md).

## Workload and constraints

| Input | Value | Source or assumption ID |
|---|---|---|
| Concurrent guests | 5 | A-01 |
| Investigations | Up to 50 a day; at most 30 by guests | A-01, D-13 |
| Log intake | Up to 10,000 lines a day, about 5 MB | A-02 |
| Knowledge base | Under 5,000 passages | A-07 |
| Data size | Under 400 MB; does not grow without limit because logs and guest workspaces expire | QA-06, D-07, D-17 |
| Budget | Free tiers while building; launch model undecided | D-02 |
| Team | One developer | F-01 |
| Required stack | Next.js, LangGraph.js, Supabase, one deployment | F-02 |
| Availability | Best effort. Vercel functions stop at 300 s on the Hobby plan ([limits](https://vercel.com/docs/functions/limitations)). Supabase pauses a Free project after 1 week without activity ([pricing](https://supabase.com/pricing)) | Verified 2026-12-26 |

Requirements most able to break the design: R-07 (a run must survive a stopped server), R-09 (one ticket per approval) and QA-01 (guests isolated from each other and from real app logs).

## Options compared

| Criterion (same workload for all) | A. Next.js on Vercel, runs in resumable segments | B. Next.js in one always-on container | C. Next.js plus a separate worker and queue |
|---|---|---|---|
| R-07 interrupted run | Each step is saved in Postgres; a new request continues the run | Same saving needed, because deploys restart the container | Queue redelivers; saving still needed |
| R-09 one ticket | Unique approval reference in Postgres | Same | Same |
| QA-01 isolation | Workspace filter in server code, plus row-level security | Same | Same, with one more privileged service |
| When the AI provider is slow | Segment ends near its time budget and continues in the next | Run waits in process | Worker waits |
| Monthly hosting cost | Free tier | Usually a small paid instance | Paid worker plus queue |
| Things to operate | One deployment and Supabase | One container and Supabase | Two deployments, a queue and Supabase |
| Effort to first demo | Lowest | Low, plus container hosting | Highest |
| Cost of switching away | Low: remove the time budget | Low | Medium |
| Meets "one deployment" (F-02) | Yes | Yes | **No** |

Decision: option A, recorded in ADR-001. Experiment that could change it: T-003 runs the checkpointer through Supabase's pooler, stops a run mid-way and continues it. If the run cannot continue reliably, or one step regularly takes more than 60 seconds, choose option B.

## Context

```mermaid
flowchart LR
  G["Guest or owner (browser)"] -->|"HTTPS, session cookie"| O["OpsPilot (Next.js on Vercel)"]
  R["Owner's real apps"] -->|"HTTPS, project key: logs and changes"| O
  O -->|"SQL and auth"| S["Supabase (Postgres, Auth, Storage)"]
  O -->|"HTTPS: redacted evidence"| M["AI provider (Gemini for now)"]
```

Key takeaway: other apps push data in; OpsPilot never connects out to them.

## Containers

One deployable (Next.js) and one managed backend (Supabase). Modules inside the deployable:

| Module | Path | Responsibility |
|---|---|---|
| Screens | `src/app/(console)`, `src/components` | UI only; calls the API. `/` is the public landing page and `/overview` is the command center |
| API | `src/app/api` | Authentication, validation, status codes |
| Auth | `src/server/auth` | Session to user, workspace and role |
| Intake | `src/server/intake` | Validate, redact and store logs and changes; apply detection rules |
| Demo shop | `src/server/demo-shop` | Failure scenarios that call Intake |
| Incidents | `src/server/incidents` | Incident lifecycle and timeline |
| Knowledge | `src/server/knowledge` | Documents, uploads and their processing, passages, search |
| Agent | `src/server/agent` | LangGraph graph, tools, model adapter, tool policy |
| Runs | `src/server/runs` | Run lifecycle, lease, event log, usage limits |
| Approvals and tickets | `src/server/approvals`, `src/server/tickets` | Decisions, ticket creation and moves |
| Reports | `src/server/reports` | Markdown export |
| Projects | `src/server/projects` | Connected apps, keys, retention, AI consent |

## Ownership

| Data or behavior | Owning module | Others may | Others may not |
|---|---|---|---|
| Opening an incident | Intake (database function) | Read | Insert incidents directly |
| Run status, lease and events | Runs | Read events | Change run status |
| Evidence and findings | Agent, through validated writes | Read | Edit after saving |
| Creating a ticket | One database function that requires an approved approval, called by the `create_ticket` step and by cleanup | Move or edit tickets through Tickets | Create tickets |
| Agent checkpoints | LangGraph, in the private `langgraph` schema | Delete by thread during cleanup | Read or expose through the API |

## Trust boundaries

| Boundary | Who is on each side | How identity is established | What is validated at the boundary |
|---|---|---|---|
| Browser → API | Guest or owner; OpsPilot | Supabase session cookie; workspace and role come from the memberships table, never from the request | Input schema, request origin on writes, role, workspace, guest expiry, and guest creation limited per visitor address (stored only as a short-lived hash) |
| Real app → intake API | Connected app; OpsPilot | Project key, stored only as a hash; it decides the project and workspace | The key comes first, then the rate, which is counted in the database so that it holds across servers, and only then is the body read. Size and count limits, schema, secret redaction, and limits for a day and for the space of one app. The reply never says what was detected |
| API → database | OpsPilot; Supabase | The server uses a privileged connection, and every query names the workspace taken from the session. Row-level security is a second barrier: it limits what someone can do by using a browser's token directly against Supabase. Such tokens can only read their own workspace, never write, and cannot read key hashes | Workspace filter in every query, proven by a cross-workspace test for each operation; row-level security, proven by a test that lists all tables; foreign keys that include the workspace |
| Agent → tools | Model output (untrusted); typed tools | The run's workspace and project are fixed by the server; the model cannot supply them | Tool allowlist, argument schema, result size |
| Uploaded file → OpsPilot | The owner's file (untrusted); the PDF reader | Owner session | Real size, type by content, and limits on pages, text and number. PDFs are read in a thread of their own, with limits on time and memory and without the server's settings |
| Evidence → model | Logs, changes and documents (untrusted); model | — | Marked as quoted data. The safety guarantee comes from what the tools can do, not from the prompt |
| OpsPilot → AI provider | OpsPilot; Google | Server-only key | Logs, changes and questions are redacted. Uploaded documents are sent as they are, and the upload form says so. A search on the Knowledge screen sends what was typed, redacted, whatever the AI setting of a project, and the screen says so. Real projects are refused unless AI use is on (D-18) |

## How a run executes

- Each run has its own LangGraph thread. Its ID is built on the server as `ws:<workspace>/run:<run>`. A follow-up or retry starts a new thread and loads earlier evidence and answers from the database, so it can never continue an older run by mistake. Call and token limits count per run.
- Starting a run stores it as `queued` and replies at once. Work starts after the response, using Next.js `after()`. That call is best-effort, so nothing depends on it finishing.
- A server must hold the run's lease to advance it. A lease lasts 30 seconds and is renewed every 3, so a run whose server stopped can continue after at most 30 seconds. Each new lease raises the run's `segment` number. Every write, LangGraph's checkpoints included, locks the run and is refused unless segment, status and lease time still fit. Times are compared on the database's clock.
- A segment stops at the next step boundary after 200 seconds, or earlier if the run finishes or pauses. One step may take at most 60 seconds.
- Any viewer's event stream that finds an active run with no live lease starts the next segment, with at most the time that its own request has left. If nobody is watching, the run waits. The hourly cleanup (`private.close_abandoned_runs()`) closes abandoned runs in every workspace: a run whose proposal was approved but has made no progress for 1 hour gets its ticket and is completed; after a denial it is completed without one; a proposal still unanswered 24 hours after it was made becomes `expired` and its run is completed without a ticket; any other run with no progress for 24 hours is marked failed.
- After an unexpected error, the run pauses for 5 seconds and the next segment tries again. After 20 segments it is marked failed, so a run that breaks its server each time does not go on for ever.
- Cancelling takes effect at once: later writes are refused, and the working server notices when it next renews its lease.
- Cancelling a run also closes its pending proposal as `cancelled`, in the same transaction. A decision is accepted only while the run is waiting for it.
- Before each step that sends something to the AI provider, and before each further request or search in it, the run checks whether it still may: `aiRefusal()` in `src/server/agent/ai-use.ts`. Turning off live runs for guests, or AI use for a project, or changing the provider that the owner agreed to, ends the run at its next check with that reason, and keeps its evidence. A request that is under way is not interrupted.
- The current result of an investigation is its latest initial run that has findings, as `src/server/runs/current.ts` says. A later run that fails, is cancelled or finds no cause does not replace it: the incident's page shows it below that run, and questions are answered from it.
- Each open stream has a row in `run_streams`, which is how several servers share the limit of 3 for each run and 6 for each workspace. The row is valid for 30 seconds and renewed every 10. It is deleted when the stream ends, and expires by itself after a crash. A page whose stream is refused reads the run instead, and tries again after 3 to 30 seconds.
- Every progress event is stored with an increasing number. The stream replays from the last number the browser saw, then asks the table once a second. A status and its event are stored together, so the stream cannot miss the last one.
- If the run has no saved checkpoint yet, it starts from its original input; otherwise it continues from the checkpoint. A step in progress when a server stops may run again, so every step's writes must be safe to repeat.

Graph steps: `collect` (the model asks) ⇄ `use_tools` (read-only tools answer) → `analyse` ⇄ `validate_citations` (one correction at most) → `propose_ticket` → `await_approval` (pause) → `create_ticket` or `record_denial` → `finish`. A ticket is proposed only when a finding is well supported or plausible; otherwise the run goes from `validate_citations` to `finish`. While a proposal waits for a decision, the findings can already be read, questioned and exported. Follow-up questions have a graph of their own: `collect` ⇄ `use_tools` → `answer` ⇄ `validate_citations` (one correction at most) → `finish`. It has no step for tickets.

How a finding is limited, in `findings.ts`: beside its qualifier, the model names the evidence that shows the fault itself, in `fault_evidence`. Code saves the finding as weak, and says why in its text, unless that evidence holds a change, a log below the level error, or an error whose own text states that something has expired or is used up. Runbooks and earlier incidents never count.

- **Limits:** code cannot tell whether a change or a log that the model names really shows the fault, so a wrong choice can still keep a finding plausible. An error that states its cause in other words is not recognised, so a right finding with no other evidence becomes weak. The person then sees it without a proposed ticket.
- **Not saved:** the list itself is only used for this check. What it names is saved as supporting evidence.

How a ticket is proposed and approved, in `graph.ts`, `proposal.ts` and `src/server/approvals`:

- **Proposal:** the model drafts a title and a body from the findings and the evidence that they cite. Code adds the list of evidence and the incident, and masks secrets again. If the model fails, invents a label or has no call left, code writes the text from the best finding, so the run never fails for the lack of a draft. The exact text and its hash are saved before the pause.
- **Pause:** `await_approval` contains only LangGraph's `interrupt()`. The run becomes `waiting_approval`, gives up its lease and keeps its checkpoints. Nothing works on it while it waits.
- **Going on:** the decision sets the run to `running` without a lease, so the rest of the request, or any viewer's stream, continues it. The next step is chosen by the decision in the database. The value with which the pause was ended is ignored.
- **Certainty:** `private.create_ticket` is the only code that adds a ticket, for the graph and for the closing of abandoned runs. Once a ticket is approved, the run can no longer be cancelled, and it ends with its ticket even after 20 segments or without an AI key.

How a question is answered, in `question-graph.ts` and `context.ts`:

- **Start:** the model is given the findings, the earlier questions and answers, and the evidence of the whole investigation, and may answer without a search. Otherwise it has the same read-only tools. What it finds again unchanged keeps its label.
- **Size:** all of this stays within 40,000 bytes, about 20,000 tokens by the estimate. In full: the question, the findings, the last three exchanges, and the evidence that these cite or that this question found. Older exchanges and other evidence are shortened. What still does not fit is listed by label and source only, or left out. The model can search for the full text.
- **Answer:** the model says whether the evidence covers the question and cites labels. If it does not, the saved answer is always "The collected evidence does not cover that.", without a citation. So is an answer that has no valid citation after one correction, with a notice.
- **Trust:** the question and earlier answers are quoted as data, like logs. They cannot widen the tools, whose scope the server fixes.

How the agent stays within its bounds, in `src/server/agent`:

- **Repeats:** a step asks the model at most once or runs tools, never both, so a repeated tool step works from saved requests. A tool result is saved with its evidence in one transaction and reused when the step repeats. Labels such as `L3` are given by the database and are unique in the investigation.
- **Limits:** 12 calls and 150,000 tokens per run, counted in the saved state. Failed attempts count as calls, and with the estimate of their prompt. Two calls and 64,000 tokens are kept back while collecting, so that what was found can still be analysed. A call lost with a stopped server is not counted. Token use is estimated before each call, so the last one can end slightly above the limit.
- **Empty replies:** a reply that is empty, was cut off, or lacks a required tool call is never taken for an answer. It is asked for again within the same attempts, and then the run fails. While collecting, once a search has worked or a question has earlier evidence, the run goes on to the analysis instead: an empty reply that ended normally is the end of collecting, and any other one marks the result as partial. A reply that the provider blocked for its content fails the run at once. An investigation in which no search worked says so.
- **Time:** a request to the model gets 3 attempts of 16 seconds, and a tool 2 attempts of 6 seconds with at most 4 calls in a turn. Both stay under 60 seconds.
- **Writes:** the caller supplies the function through which every write runs, and the one that stores events. When either fails because another server took over, the step's state is not saved.

## Critical write

```mermaid
sequenceDiagram
  participant U as Person
  participant A as API
  participant D as Database
  participant G as Graph
  G->>D: Save findings, proposal and its hash, then pause
  U->>A: Approve proposal (hash)
  A->>D: Set approved only if pending, unexpired, hash matches and run is waiting
  alt First valid decision
    D-->>A: Decision saved
    A-->>U: 200 approved
    A->>G: Continue the run
    G->>D: Insert ticket, unique per approval
    opt Server stops before the step is saved
      G->>D: Step repeats; insert finds the existing ticket
    end
    G-->>U: Ticket link appears in the event stream
  else Already decided, expired or changed
    D-->>A: No row updated
    A-->>U: 409 with the current state; nothing created
  end
```

Key takeaway: the decision is durable first, and repeating the ticket step cannot create a second ticket.

## Failure modes

| Failure | How it is detected | What the user sees | Recovery | Owner |
|---|---|---|---|---|
| Server stops mid-run (R-07) | Lease expires | "Reconnecting", then progress continues | Next viewer's stream starts a new segment | Runs |
| Two servers advance one run (R-07) | Old segment number rejected on write | Nothing | The late server stops | Runs |
| Decision sent twice or late (R-09) | Conditional update changes no row | "Already approved", or expired | None needed | Approvals |
| Server stops after an approval (R-09) | Run is active without a lease | "Creating the ticket…" | Next viewer's stream creates it, or the hourly cleanup after 1 hour | Runs |
| Reply to a decision is lost (R-09) | The browser gets no answer | "The decision may not be saved" | Send it again; the reply then says what was decided | Approvals |
| Cross-workspace request (QA-01) | No row visible | Not found | None needed | Auth |
| AI provider quota or outage, or replies without content | 429, 5xx, timeout, or the check of the reply | Failed run with the reason and a Retry button | Two retries with increasing delay; evidence is kept, and a guest gets the run back | Agent |
| One tool keeps failing | Two failed attempts recorded | "Partial evidence" warning | Run continues without it | Agent |
| Model cites unknown evidence | Citation check | Nothing invalid is shown | One corrected attempt, then the finding or answer is dropped with a notice | Agent |
| Prompt injection in evidence | Denied tool call recorded | Denied entry in the trace | None needed; tools cannot perform the action | Agent |
| Embedding service unavailable | Error from adapter | Keyword results with a notice | Retry later | Knowledge |
| Processing of a document stops halfway | No progress for 10 minutes | Shown as failed; none of it is searchable | The owner tries again; an older attempt that wakes up can save nothing | Knowledge |
| Intake batch retried | Repeated batch ID | Same success reply to the app | None needed | Intake |
| Real app floods logs | Limit for a minute, a day (50,000 logs) or the space of one app (about 200 MB) | 429 or 413 to the app; warning on Integrations, because failures in refused logs go unnoticed | App slows down; the owner keeps logs for fewer days | Intake |
| OpsPilot is unreachable for an app | Timeout or refused connection in the app | Nothing in the app. `examples/send-logs` keeps the newest 1,000 logs, counts the others and tries again | Sends the same batch ID again, which is stored once | Connected app |
| Cleanup does not run | Oldest expired workspace is over 2 hours old, or logs are older than their retention | Expired guests are still refused | Run `call private.run_hourly_jobs()` by hand | Runs |
| One guest cannot be deleted | Warning in the Postgres log with the workspace's ID | Nothing; that guest stays whole and is refused | The next hour tries again; the others are deleted | Runs |
| The database stops the cleanup after its time limit (about 2 minutes on hosted Supabase) | `cron.job_run_details` | Nothing | Abandoned runs and guests come first, each with a time limit, and expired logs last. What was deleted stays deleted, and the next hour goes on | Runs |
| A stored file cannot be deleted | Error in the log | Nothing; no document names it | The owner's next upload or deletion removes it | Knowledge |
| Unexpected error in a run | Error in the log, with the run's ID | Progress pauses, then continues; in the end "Something went wrong" | Next segment after 5 seconds; failed after 20 segments | Runs |
| Supabase project paused | Database unreachable | Error page with retry | Owner resumes it in the dashboard | Operations |

## Operations

- Environments: local (Supabase in Docker, scripted model) and production (Vercel plus one Supabase Free project). Preview deployments must not use production credentials.
- Deploy order: database migration first, then the app. Migrations stay compatible with the previous app version, so rolling back means redeploying that version. The hourly job is irreversible: it deletes expired logs and guest workspaces. README.md, "Host it", says how to switch it off.
- Health signals: `GET /api/health` (database reachable), failed-run count, daily usage, oldest expired workspace, last log time for each real app.
- First check after deploy: enter as a guest, break the shop, see one incident.
- Public live runs are controlled by `GUEST_RUNS_ENABLED`, off by default (D-02). `GUEST_RUNS_PER_DAY` changes the limit of 30 a day. `PROJECT_LOGS_PER_DAY` changes the limit of 50,000 logs a day for each connected app.

## External behaviour the design relies on

| Behaviour | Status |
|---|---|
| LangGraph continues a thread with `invoke(null, config)` and raises an error if no checkpoint exists ([docs](https://docs.langchain.com/oss/javascript/langgraph/checkpointers)) | Verified in docs; tested in T-003 |
| A step containing `interrupt()` restarts from its beginning on resume ([docs](https://docs.langchain.com/oss/javascript/langgraph/interrupts)), and a paused graph still reports that step as a task | Verified in docs, and in T-012 with killed servers |
| `PostgresSaver` accepts a custom schema ([reference](https://reference.langchain.com/javascript/langchain-langgraph-checkpoint-postgres/index/PostgresSaver)) | Verified in docs |
| `PostgresSaver` works through Supabase's transaction pooler, which does not support prepared statements ([docs](https://supabase.com/docs/guides/database/connecting-to-postgres)) | Verified locally on Supabase's pooler (T-003). The real graph too (T-008, 2026-12-27, Supavisor in transaction mode): 12 runs, each with its process killed at another moment, continued and completed with every event once, and 30 runs at once through 5 connections completed. Confirm on the hosted project before deploying |
| `after()` is best-effort and bounded by the route's time limit ([docs](https://nextjs.org/docs/app/api-reference/functions/after)) | Verified in docs, and locally with a production build: a run completes with nobody watching. Not tested on Vercel |
| Anonymous users share the `authenticated` database role, are limited to 30 sign-ins per hour per IP by default, and are not deleted automatically ([docs](https://supabase.com/docs/guides/auth/auth-anonymous)) | Verified in docs |
| Whether Supabase sees the visitor's address or the server's when the server creates guests. If it is the server's, all visitors share one limit | Not verified; check before the first deployment |
| Gemini free quota for the chosen model; Supabase scheduled jobs on the Free plan | Not verified; check before the first deployment |
| Gemini free tier: content may be used to improve Google products; the paid service is required when serving the EEA, UK or Switzerland ([terms](https://aistudio.google.com/docs/terms)) | Verified; recheck before launch |

## Related documents

[Database design](DATABASE.md) and [API contract](API.md).
