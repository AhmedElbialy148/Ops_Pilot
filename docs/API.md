# API contract — OpsPilot

Status: session, demo shop, incident, run, question, approval, ticket, report, knowledge search, document, project and intake operations are built; the rest is planned. Last changed: 2026-12-30. Source requirements: [PRD.md](PRD.md).
Machine-readable schema: none; this file is the contract. Request and response schemas are shared TypeScript code from T-001 onwards.

## Conventions

| Concern | Decision | Decision ID / reason |
|---|---|---|
| Audiences | `/api/...` serves OpsPilot's own screens and ships with them. `/api/ingest/v1/...` is a public contract for connected apps: additive changes only, breaking changes get `/v2` | D-08 |
| Authentication | Browser: Supabase session cookie. The owner signs in and out through Supabase Auth, so this API has no sign-in operation (D-20). Connected apps: `Authorization: Bearer <project key>` | D-01, D-08 |
| Cross-site requests | Browser writes must carry this site's `Origin`; otherwise 403 | Cookie authentication |
| Object authorization | Workspace and role come from the memberships table. Objects in another workspace return 404. Owner-only operations return 403 to guests | QA-01, D-12 |
| Errors | RFC 9457 `application/problem+json` with a stable `code` | New project |
| Validation status | 422 with field errors; malformed JSON is 400 | — |
| Unknown and server-derived input fields | Rejected with 422 (`workspaceId`, `role`, `status` on create, and so on) | Stops client bugs being hidden |
| Pagination | Cursor; default 50, maximum 100; newest first with `id` as the tie-breaker | — |
| Repeated writes | Natural keys in place of a header: active run, approval decision, `batchId` | I-04, I-05, I-08 |
| Concurrent edits | Clients send the `version` or `expectedStatus` they saw; 409 with the current state when outdated | I-11 |
| Long-running work | 202 with a run resource and an event stream | R-05 |
| Rate limits | 429 with `Retry-After`, unless waiting does not help (a lifetime limit). Intake: 60 requests a minute per key | R-13, R-14 |
| IDs and timestamps | UUIDs; RFC 3339 in UTC | — |

Error codes: `bad_request` 400, `unauthenticated` 401, `workspace_expired` 401, `invalid_key` 401, `forbidden` 403, `ai_not_allowed` 403, `guest_runs_disabled` 403, `not_found` 404, `state_conflict` 409, `already_decided` 409, `approval_expired` 409, `payload_changed` 409, `report_not_ready` 409, `too_large` 413, `validation` 422, `run_limit_reached` 429, `daily_limit_reached` 429, `storage_full` 429, `rate_limited` 429, `internal` 500, `provider_unavailable` 503.

## Operations

| Op | R-ID | Method and path | Principal | Object rule | Success | Errors | Effects |
|---|---|---|---|---|---|---|---|
| enter-demo | R-01 | `POST /api/session/guest` | anyone | — | 201 | 429, 503 | Anonymous user, workspace, membership, sample data |
| session | R-01, R-02, R-14 | `GET /api/session` | member | own | 200 | 401 | None. Returns role, expiry and remaining runs |
| break-shop | R-03 | `POST /api/demo-shop/scenarios/{key}` | member | own demo project | 202 | 404, 429 | Logs, changes, perhaps an incident. At most 10 in 5 minutes, and 100 in a guest workspace's lifetime |
| list-incidents | R-04 | `GET /api/incidents` | member | own workspace | 200 | 422 | None |
| get-incident | R-04 | `GET /api/incidents/{id}` | member | own workspace | 200 | 404 | None |
| change-incident-status | R-04 | `PATCH /api/incidents/{id}` | member | own workspace | 200 | 404, 409, 422, 429 | Status, timeline event |
| start-run | R-05, R-14 | `POST /api/incidents/{id}/runs` | member | own workspace | 202 new, 200 already active | 403, 404, 409, 422, 429 | Run queued, usage counted, open incident marked as investigating |
| run-events | R-05, R-07 | `GET /api/runs/{id}/events` | member | own workspace | 200 stream, 204 when nothing is left | 404, 422, 429 | May continue a stalled run |
| cancel-run | R-05 | `POST /api/runs/{id}/cancel` | member | own workspace | 200 | 404, 409 | Run cancelled at once, and its waiting proposal closed; no further step starts |
| ask | R-08 | `POST /api/investigations/{id}/questions` | member | own workspace | 202 | 403, 404, 409, 422, 429 | Follow-up run queued, usage counted |
| get-run | R-06, R-15 | `GET /api/runs/{id}` | member | own workspace | 200 | 404 | None. Findings, evidence, tool calls, tokens |
| list-runs | R-15 | `GET /api/runs` | member | own workspace | 200 | 422 | None |
| get-evidence | R-06 | `GET /api/evidence/{id}` | member | own workspace | 200 | 404 | None |
| list-approvals | R-09 | `GET /api/approvals` | member | own workspace | 200 | 422 | None |
| decide | R-09 | `POST /api/approvals/{id}/decision` | member | own workspace | 200 | 404, 409, 422 | Decision and audit saved; run continues |
| list-tickets | R-10 | `GET /api/tickets` | member | own workspace | 200 | 422 | None |
| update-ticket | R-10 | `PATCH /api/tickets/{id}` | member | own workspace | 200 | 404, 409, 422, 429 | Title, body, status or position |
| search-knowledge | R-11, R-14 | `GET /api/knowledge/search?q=` | member | shared library and own documents | 200, with `degraded` when keyword-only | 422 | May call the embedding provider; counted for guests |
| list-documents | R-11 | `GET /api/documents` | member | shared library and own documents | 200 | — | None |
| upload-document | R-11 | `POST /api/documents` | owner | own workspace | 202 | 403, 413, 422, 429, 503 | File stored, processing starts; files left over from a failed deletion are removed |
| retry-document | R-11 | `POST /api/documents/{id}/retry` | owner | own documents that failed, or have made no progress for 10 minutes | 202 | 403, 404, 409 | Processing starts again |
| delete-document | R-11 | `DELETE /api/documents/{id}` | owner | own documents | 204 | 403, 404 | File and passages deleted, and files left over from a failed deletion; saved evidence snippets remain |
| report | R-12 | `GET /api/incidents/{id}/report.md` | member | own workspace | 200 | 404, 409 | None |
| list-projects | R-13 | `GET /api/projects` | owner | own workspace | 200 | 403 | None |
| create-project | R-13 | `POST /api/projects` | owner | own workspace | 201 | 403, 422 | Project; key returned once |
| update-project | R-13 | `PATCH /api/projects/{id}` | owner | own workspace | 200 | 403, 404, 409, 422 | Name, rule, retention or AI use |
| rotate-key | R-13 | `POST /api/projects/{id}/key` | owner | own workspace | 201 | 403, 404 | Old key stops working at once |
| revoke-key | R-13 | `DELETE /api/projects/{id}/key` | owner | own workspace | 204 | 403, 404 | The key stops working at once, without a new one |
| delete-project | R-13 | `DELETE /api/projects/{id}` | owner | own workspace | 204 | 403, 404, 422 | Project and its data deleted |
| ingest-logs | R-13 | `POST /api/ingest/v1/logs` | project key | that project | 202 | 400, 401, 413, 422, 429 | Logs stored, rule applied |
| ingest-changes | R-13 | `POST /api/ingest/v1/changes` | project key | that project | 202 | 400, 401, 413, 422, 429 | Change records stored |
| health | — | `GET /api/health` | anyone | — | 200 | 503 | None |

Uploads up to 4 MB pass through the API, because Vercel's default request limit is 4.5 MB.

## Operations: list-incidents, get-incident, change-incident-status

- **List:** filters `project` (ID), `service`, `severity` (`critical`, `high`) and `status`. Replies `{ items, nextCursor }`.
- **Project:** each item, and the incident itself, has `project`: `id`, `name` and `kind` (`demo`, `real`).
- **Get:** the incident with `moves` (the statuses it can go to), `previous`, `timeline { items, total }`, `logs { items, truncated }` and `changes { items, truncated }`. The timeline holds the latest 100 entries, logs at most 100 on each side of the opening, and changes at most 50. Logs and changes count as around the opening by the app's time or by the time of arrival, because an app's clock can be wrong. `at` is always the app's time. Long messages are cut and marked `messageCut`.
- **Change status:** send `{ "status", "expectedStatus" }`, where `expectedStatus` is the status the person saw. Replies with the incident, without logs and changes. A 409 `state_conflict` carries the same shape in `current`, plus `activeIncident` when reopening is refused because a newer incident is active.
- **Limit:** after 100 status changes an incident can only be closed; anything else gets 429 without `Retry-After`.

## Operation: list-runs

**Purpose:** the investigations of the workspace, newest first (R-15).
**Input rules:** optional `status` (`queued`, `running`, `waiting_approval`, `completed`, `failed`, `cancelled`), `limit` and `cursor`. Anything else is refused with 422.
**Response allowlist:** `{ items, nextCursor }`. Each item has `id`, `status`, `createdAt`, `startedAt`, `finishedAt`, `incident` (`id`, `number`, `title`), `question` (null for an investigation) and `usage`, as in get-run.
**Order:** by `createdAt`, then `id`. Runs added while someone pages do not repeat or hide others.

## Operation: get-evidence

**Purpose:** the exact saved copy behind a citation (R-06).
**Response allowlist:** `id`, `runId`, `label`, `kind` (`log`, `change`, `passage`, `incident`), `locator`, `snapshot`, `occurredAt` (null when not dated). This is text from outside: show it, never interpret it. Another workspace's ID, an unknown ID and an invalid ID all get the same 404.

In get-run, the notice code `recorded_example` marks the recorded investigation that every new guest workspace starts with.

## Operation: report

**Purpose:** one Markdown file that explains an incident to someone who never opened OpsPilot (R-12).
**Authorization:** any member, for incidents in their workspace. Another workspace's ID, an unknown ID and an invalid ID get the same 404.
**Response:** `text/markdown; charset=utf-8` as a download named `opspilot-incident-<number>.md`, with `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`. Below 500 KB; what is left out is named or counted.
**Content:** key facts, summary, likely causes, a copy of the cited evidence, what remains uncertain, the decision and ticket, questions and answers, timeline, and the export time. It is about the latest investigation that saved findings, as on the incident's page. All of it is from one moment. Two exports of the same data differ only in the export time.
**Decision:** a ticket is given with the title that was approved. If its title or description was edited since, the report says so and adds the current title. Of earlier proposals, every approved one is included or at least named, with the latest five others; the rest are counted.
**Text from outside:** quoted in code blocks or escaped, so it adds no headings, links, images or HTML. Secrets are masked once more.
**Effects:** a proposal that was not answered within 24 hours becomes `expired` first, as when it is read. Otherwise none: no AI call, and no run is used.

| Case | Status | Code | Example `detail` |
|---|---|---|---|
| Not signed in | 401 | `unauthenticated` | Start the demo or sign in. |
| Another workspace's incident | 404 | `not_found` | Incident not found. |
| No findings saved | 409 | `report_not_ready` | There is no report yet. You can export one once an investigation has saved its findings. |

## Operation: break-shop

Replies 202 with `opened` (whether this call opened the incident), `incident` (`id`, `number`, `service`, `severity`, `rule`, or null when there are not enough errors yet) and `activity`, the latest error lines.

## Operations: search-knowledge, list-documents

- **Search:** `q` has 1 to 200 characters after trimming; any other parameter is refused. Replies `{ items, degraded }` with at most 10 passages, best match first. Each has `id`, `documentId`, `title`, `location` (such as a heading), `text` and `library` (true for the shared library). No match gives an empty list.
- **Degraded:** `degraded: true` means that only words were compared, not meaning. This happens when the AI provider fails, takes longer than 4 seconds or has no key. For guests it also happens while `GUEST_RUNS_ENABLED` is not `on`, and after 30 searches by meaning in their workspace. A search counts even if the provider then fails.
- **List:** replies `{ items }` by title, the workspace's own documents first. Each has `id`, `title`, `library`, `fileName` (null for the library), `status` (`processing`, `ready`, `failed`), `failure` (`code`, `text` and `again`, or null) and `createdAt`. It has no pages, because a workspace has at most 25 documents.

## Operations: upload-document, retry-document, delete-document

- **Upload:** the body is the file itself, and `?name=` its name (1 to 200 characters). The type is judged by the content: a PDF, or Markdown in UTF-8. Replies 202 with the document, in the form of the list. Up to 4 MB, counted while reading.
- **Processing** continues after the reply. The document is searchable once all of it is ready. Read the list to follow it. A document that fails has a reason. `again` is false when the same file can only fail again.
- **Limits of a document:** 200 pages, 200 passages and about 300,000 characters. Beyond them it fails with `too_long`.
- **Retry:** only for a document that failed or has not moved on for 10 minutes. Otherwise 409 `state_conflict` with `current`.
- **Delete:** also while it is being processed. Removes the file and its passages. Snippets that an investigation saved as evidence stay.
- **Not found:** a library document, another workspace's document and an unknown ID get the same 404.

| Case | Status | Code | Example detail |
|---|---|---|---|
| Guest | 403 | `forbidden` | — |
| Over 4 MB | 413 | `too_large` | This file is larger than 4 MB. |
| Empty, or another type | 422 | `validation` | Only PDF files and Markdown files with UTF-8 text are supported. |
| 25 documents already | 429 | `storage_full` | There is room for 25 documents. Delete one first. |
| File store does not answer | 503 | `provider_unavailable` | The file could not be stored. Try again in a few minutes. |

## Operation: start-run

**Purpose:** begin an investigation (R-05, R-14).
**Authorization:** any member, for incidents in their workspace. Guests need live runs enabled and runs left. Real projects need AI use turned on.
**Input rules:** the body may be empty. Optional `simulateFailure`: `search_logs`, accepted only for demo projects. The first log search of the run then fails once and is repeated.
**Response allowlist:** `id`, `incidentId`, `investigationId`, `kind`, `status`, `createdAt`, `runsLeft` (null for the owner, who has no limit).
**Effects:** one run row and one usage count, saved together before the reply. An `open` incident becomes `investigating`, with a timeline entry; other statuses stay as they are.
**Limits for guests:** 3 runs in the workspace's lifetime, and 30 a day (UTC) for all guests together, or `GUEST_RUNS_PER_DAY`. When a run fails because the AI provider was overloaded, allowed no more requests, did not answer, gave no usable answer or is not set up, or because live runs were turned off meanwhile, the workspace gets that run back. A run that the provider refused, for example because it blocked the content, still counts. The count of the day stays.
**Idempotency / concurrency:** at most one active initial run per investigation, including one waiting for approval. A repeat returns that run with 200 and counts nothing. After a failed or cancelled run, starting again creates a new run that begins from the start.

```http
POST /api/incidents/8d6e2f0a-3a51-4c52-9d0e-6b1f0c7a1e11/runs HTTP/1.1
Origin: https://opspilot.example
```

```http
HTTP/1.1 202 Accepted
Location: /api/runs/1b0c5c0e-0e0b-4f0f-8d0a-2f7f6f1f9a10

{ "id": "1b0c5c0e-0e0b-4f0f-8d0a-2f7f6f1f9a10",
  "incidentId": "8d6e2f0a-3a51-4c52-9d0e-6b1f0c7a1e11",
  "investigationId": "5f3a7c1e-7f0e-4a39-8a55-0d6f3c2b9e42",
  "kind": "initial", "status": "queued",
  "createdAt": "2026-12-27T09:14:03Z", "runsLeft": 2 }
```

| Case | Status | Code | Example `detail` |
|---|---|---|---|
| Not signed in | 401 | `unauthenticated` | Start the demo or sign in. |
| Another workspace's incident | 404 | `not_found` | Incident not found. |
| Public live runs are off | 403 | `guest_runs_disabled` | Live runs are off. You can still open the sample investigation. |
| Real project without AI use | 403 | `ai_not_allowed` | AI use is off for this project. You can turn it on under Integrations. Also when the owner agreed to another provider than the one used now |
| `simulateFailure` on a real project | 422 | `validation` | Simulated failures work only in the demo shop. |
| Closed incident | 409 | `state_conflict` | This incident is closed, so it cannot be investigated any more. |
| Guest has no runs left | 429 | `run_limit_reached` | You have used all 3 demo runs. |
| Daily guest limit, with `Retry-After` until midnight UTC | 429 | `daily_limit_reached` | Today's demo runs are used up. |

## Operation: ask

**Purpose:** ask a question about a saved investigation (R-08, R-14). Each question is a run of its own, of the kind `follow_up`, on the same investigation. Follow it with run-events, read it with get-run and stop it with cancel-run.
**Authorization:** as for start-run, and with the same limits for guests. A question counts as one run. The incident may be closed, so the recorded example can be asked about too.
**Input rules:** `question`: 1 to 2,000 characters after trimming, without a zero character. Nothing else is accepted.
**Response allowlist:** as for start-run, and `question` as it was stored: secrets in it are masked.
**Effects:** one run row and one usage count, saved together before the reply. A refused question stores and counts nothing.
**Idempotency / concurrency:** at most one active question per investigation. It can run next to an investigation that was started again.

```http
POST /api/investigations/5f3a7c1e-7f0e-4a39-8a55-0d6f3c2b9e42/questions HTTP/1.1
Origin: https://opspilot.example
Content-Type: application/json

{ "question": "Did this happen before the last change?" }
```

```http
HTTP/1.1 202 Accepted
Location: /api/runs/7e0d3b52-64c5-4b0e-9a63-5d8c1f0a2b77

{ "id": "7e0d3b52-64c5-4b0e-9a63-5d8c1f0a2b77",
  "incidentId": "8d6e2f0a-3a51-4c52-9d0e-6b1f0c7a1e11",
  "investigationId": "5f3a7c1e-7f0e-4a39-8a55-0d6f3c2b9e42",
  "kind": "follow_up", "status": "queued",
  "createdAt": "2026-12-27T09:16:40Z", "runsLeft": 1,
  "question": "Did this happen before the last change?" }
```

| Case | Status | Code | Example `detail` |
|---|---|---|---|
| Another workspace's investigation | 404 | `not_found` | Investigation not found. |
| Empty, or over 2,000 characters | 422 | `validation` | Check the highlighted fields. |
| No findings saved, and no investigation completed | 409 | `state_conflict` | You can ask questions once the investigation has saved its findings. |
| Another question is active; it is in `current` | 409 | `state_conflict` | Another question is being answered. Wait until it has ended. |

Live runs that are off, AI use that is off and used-up limits get the same replies as in start-run.

## Operation: run-events

**Purpose:** live, replayable progress (R-05, R-07).
**Format:** server-sent events. `id` is the event number within the run. The browser reconnects with `Last-Event-ID`, and the stream starts from the next number. Without that header it starts from the first event.
**End:** the stream ends when the run finishes or pauses, after 240 seconds, or when the demo expires. An `EventSource` reconnects after every end, so close it on a final `run_status`. If it does come back and nothing is left to send, the reply is 204, which stops it. After a pause, open a new stream once the decision was accepted; it also continues the run.
**Limit:** 3 open streams for each run and 6 for each workspace. One more gets 429 `rate_limited` with `Retry-After`. An `EventSource` does not try again after that, so wait, read the run with get-run to see whether it has ended, and open a new stream, less often each time.
**Quiet times:** a comment every 15 seconds. New events arrive about a second after they are stored.
**Event types:** `step_started`, `step_finished`, `tool_started`, `tool_finished`, `tool_denied`, `warning`, `text`, `finding`, `approval_requested`, `ticket_created`, `run_status`. `text` is reserved and not sent: read the answer to a question with get-run.

| Event | `data` |
|---|---|
| `step_started` | `step`: `collect`, `use_tools`, `analyse`, `validate_citations`, `propose_ticket`, `create_ticket`, `record_denial` or `finish`. A question has `answer` in place of `analyse`, and no step for tickets. Steps can occur more than once |
| `step_finished` | `step`, `summary` |
| `tool_started` | `tool`, `attempt` |
| `tool_finished` | `tool`, `attempt`, `status` (`ok`, `failed`), `durationMs`, `summary`, `evidenceIds` |
| `tool_denied` | `tool`, `reason` |
| `warning` | `code`, `message`: a notice of the run |
| `finding` | `id`, `title`, `component`, `causeCategory`, `qualifier`. The rest is in get-run |
| `approval_requested` | `id`, `title`: a ticket is proposed. The run pauses right after it. The exact text is in get-run |
| `ticket_created` | `id`, `number`. Stored together with the ticket, once |
| `run_status` | `status`: `running`, `waiting_approval`, `completed`, `failed` or `cancelled`. With `failed` also `failure`: `code`, `message`. A run that was decided about has `running` a second time, after `waiting_approval` |

```text
id: 7
event: tool_finished
data: {"tool":"search_logs","status":"ok","durationMs":184,"summary":"42 matching errors","evidenceIds":["9f1d6c0e-5b0e-4b53-9d0f-0a8f0b7f1c22"]}
```

A 404 is returned before the stream opens for another workspace's run, and a 422 for a `Last-Event-ID` that is not a number.

## Operation: get-run

**Purpose:** everything saved for one run, also while it is active (R-06, R-15).
**Response allowlist:**

- `id`, `incidentId`, `investigationId`, `kind`, `status`, `createdAt`, `startedAt`, `finishedAt`.
- `partial` (evidence may be missing) and `notices`: `code`, `message`. `collecting_ended` means that the AI provider stopped answering while evidence was collected. With `nothing_searched`, no search worked, so a missing finding says nothing about the cause.
- `failure`: `code` and a `message` for people, or null. Codes: `provider_rate_limited`, `provider_overloaded`, `provider_timeout`, `provider_network`, `provider_invalid_reply`, `provider_refused`, `provider_no_key`, `ai_not_allowed`, `guest_runs_disabled`, `run_not_found`, `abandoned` (no progress for 24 hours), `internal`.
- `simulateFailure`: `search_logs` or null.
- `usage`: `modelCalls`, `inputTokens`, `outputTokens`, `complete`. Failed calls count too. Tokens are null when the provider reported none, and too low while `complete` is false.
- `question`, with secrets masked, and `answer`: `text` and `citations` (`evidenceId`, `label`). Both are null for an investigation. `answer` is also null until there is one, and stays null when the run ended before that. An answer without citations says that the evidence does not cover the question.
- `findings`, the most likely first. Empty for a question: `id`, `position`, `title`, `component`, `causeCategory`, `qualifier` (`well_supported`, `plausible`, `weak`), `explanation`, `nextCheck`, `citations`: `evidenceId`, `label`, `relation` (`supports`, `contradicts`).
- `proposal`: the proposed ticket with its decision, as an item of list-approvals. Null until there is one, when no finding was good enough, and for a question.
- `evidence`: `id`, `label`, `kind` (`log`, `change`, `passage`, `incident`), `locator`, `snapshot`, `occurredAt`. For a question this includes earlier evidence that it cites or found again, so every ID in this reply can be looked up in it. This is text from outside: show it, never interpret it.
- `toolCalls`, in order: `id`, `tool`, `callKey` (shared by the attempts of one call), `attempt`, `status` (`ok`, `failed`, `denied`), `arguments` (secrets masked), `summary`, `durationMs`, `evidenceIds`, `createdAt`.

## Operation: cancel-run

**Purpose:** stop an active run (R-05).
**Effects:** the run is `cancelled` before the reply, and nothing more is saved for it. What it had collected stays. A request to the AI provider that is under way ends within a few seconds. The run still counts.
**Response allowlist:** `id`, `incidentId`, `investigationId`, `kind`, `status`, `createdAt`.

A run that waits for a decision can be cancelled too; its proposal then becomes `cancelled`. A run that has ended gets 409 `state_conflict`, with the same fields in `current`. So does a run whose ticket was approved: from then on the ticket is certain.

## Operation: list-approvals

**Purpose:** the proposed tickets of the workspace and what became of them, newest first (R-09).
**Input rules:** optional `status` (`pending`, `approved`, `denied`, `expired`, `cancelled`), `limit` and `cursor`. Anything else is refused with 422.
**Response allowlist:** `{ items, nextCursor }`. Each item has:

- `id`, `runId`, `status`, `createdAt`, `expiresAt` (24 hours after `createdAt`), `incident` (`id`, `number`, `title`).
- `title` and `body`: exactly what the ticket will say, as plain text. An AI wrote a part of it: show it, never interpret it.
- `payloadHash`: send it back with the decision.
- `decision`: `by` (in words, such as "You"), `at` and `reason`. Null unless a person decided.
- `ticket`: `id` and `number`. Null until it was created, a moment after the approval.

A proposal that nobody answered within 24 hours becomes `expired` when it is read or decided, or when the incident is investigated again, and its run is then completed without a ticket.

## Operation: decide

**Purpose:** approve or deny one proposal (R-09).
**Input rules:** `decision`: `approve` or `deny`. `reason`: 3–500 characters after trimming, required when denying and allowed when approving. Secrets in it are masked. `payloadHash`: required; the hash of the proposal that was shown.
**Response allowlist:** `id`, `status`, `decidedAt`, `reason`.
**Effects:** decision and audit entry are saved before the reply. The ticket follows shortly after and is announced by `ticket_created`. Deciding uses no run and no AI call.
**Idempotency / concurrency:** the first valid decision stands. Every 409 carries the proposal as it is now in `current`, with the fields of list-approvals, so sending a decision again after a lost reply is safe. A proposal is listed a moment before its run pauses, and until then a decision gets `state_conflict`. That refusal also continues the run if its server has stopped, so the same decision succeeds soon after.

```http
POST /api/approvals/c2b7b1de-6d1c-4b8e-a5b0-93c1c3d8f7aa/decision HTTP/1.1
Origin: https://opspilot.example
Content-Type: application/json

{ "decision": "approve", "payloadHash": "sha256:4f1c...9ab2" }
```

```http
HTTP/1.1 200 OK

{ "id": "c2b7b1de-6d1c-4b8e-a5b0-93c1c3d8f7aa", "status": "approved",
  "decidedAt": "2026-12-27T09:20:11Z", "reason": null }
```

| Case | Status | Code | Example `detail` |
|---|---|---|---|
| Not signed in | 401 | `unauthenticated` | Start the demo or sign in. |
| Another workspace's approval | 404 | `not_found` | Approval not found. |
| Denied without a reason | 422 | `validation` | Give a reason for denying. |
| Decided earlier | 409 | `already_decided` | Already approved. |
| The run was cancelled | 409 | `state_conflict` | This investigation was cancelled. |
| The run has not paused yet | 409 | `state_conflict` | The investigation is not ready for a decision yet. Try again in a moment. |
| Older than 24 hours | 409 | `approval_expired` | This request has expired. |
| Different proposal text | 409 | `payload_changed` | The proposal changed. Review it again. |

## Operation: list-tickets

**Purpose:** the tickets of the workspace, for the table and the board (R-10).
**Table:** newest first. Optional `status`, `incident` (ID), `limit` and `cursor`; replies `{ items, nextCursor }`. Each item has `id`, `number`, `title`, `excerpt` (start of the text on one line, at most 160 characters), `status`, `position`, `version`, `createdAt` and `incident` (`id`, `number`, `title`).
**Board:** `?view=board`, which allows no other parameter, replies `{ columns }` in the order `open`, `in_progress`, `done`. Each has `status`, `total` (all tickets), `items` (the first 100 in stored order) and `nextId` (the first ticket not in `items`, or null).

## Operation: update-ticket

At least one change is required. The title is trimmed; an empty title or text gets 422. A new status without `beforeId` means the end of that column, and a `beforeId` that is not in the target column gets 422. The reply, and `current` in a 409, also have `beforeId`: the ticket that now follows it, or null. A change that changes nothing keeps the version, and so do other tickets that only shift. Each status change is written to the audit events. After 100 status changes of one ticket, a further one gets 429 without `Retry-After`; the text can still be edited.

**Limits:** a ticket can be changed 300 times in a demo and 10,000 times by the owner, counting every change of its text, status or place. After that, each change gets 429 without `Retry-After`. All tickets of a demo together can be changed 100 times, plus 20 times for each minute since the first ticket was created; beyond that, a change gets 429 with `Retry-After`. A refused change changes nothing.


**Purpose:** edit or move a ticket (R-10).
**Input rules:** `version` required. Optional `title` (1–200 characters), `body` (up to 20,000), `status` (`open`, `in_progress`, `done`), `beforeId` (the ticket it is placed before, or `null` for the end of the column). `workspaceId`, `approvalId` and `incidentId` are rejected.
**Response allowlist:** `id`, `number`, `title`, `body`, `status`, `position`, `version`, `incidentId`, `updatedAt`.

```http
PATCH /api/tickets/77d3f3c5-1c86-4f3c-9d52-4f1b7d0a6e90 HTTP/1.1
Origin: https://opspilot.example
Content-Type: application/json

{ "version": 3, "status": "done", "beforeId": null }
```

```http
HTTP/1.1 200 OK

{ "id": "77d3f3c5-1c86-4f3c-9d52-4f1b7d0a6e90", "number": 4,
  "title": "Restore the payment database pool size", "body": "...",
  "status": "done", "position": 3, "version": 4,
  "incidentId": "8d6e2f0a-3a51-4c52-9d0e-6b1f0c7a1e11",
  "updatedAt": "2026-12-27T10:02:40Z" }
```

| Case | Status | Code | Example `detail` |
|---|---|---|---|
| Not signed in | 401 | `unauthenticated` | Start the demo or sign in. |
| Another workspace's ticket | 404 | `not_found` | Ticket not found. |
| Outdated `version` | 409 | `state_conflict` | This ticket changed. The latest copy is included. |
| Unknown status | 422 | `validation` | Status must be open, in_progress or done. |
| Changed too many times | 429 | `rate_limited` | This ticket has been changed 300 times, the most that the demo allows. It cannot be changed any more. |
| Changed too fast in a demo | 429 | `rate_limited` | Tickets were changed too often. Try again in 12 seconds. |

## Operations: list-projects, create-project, update-project, rotate-key, revoke-key, delete-project

- **Authorization:** the owner only; a guest gets 403 for every one. A project of another workspace, an unknown ID and an invalid ID get the same 404.
- **Response allowlist:** `id`, `name`, `kind` (`demo`, `real`), `createdAt`, `errorThreshold`, `windowMinutes`, `logRetentionDays` (null for the demo shop), `key` (`prefix`, `createdAt`, or null without one), `lastLogAt`, `today` (`logs`, `errors`, `changes` since midnight UTC), `limits` (`logsPerDay`, `storedBytes`, `maxBytes`; the bytes are an estimate), `refused` (`at` and `limit`: `minute`, `day` or `space`, when intake refused something in the last 24 hours, otherwise null), `activeIncidents`, `aiAllowed` (the owner agreed that data of this app is sent to the AI provider used now; always false for the demo shop, which needs no consent) and `aiAskAgain` (the owner agreed to another provider, so AI use is off until they agree again). The list replies `{ items }`, without pages.
- **Create:** `name` (1–100 characters after trimming, unique in the workspace) and `logRetentionDays` (1–30) are required. There is no default for the days; the form suggests 7. Optional: `errorThreshold` (1–1,000, usually 10) and `windowMinutes` (1–60, usually 5).
- **Update:** at least one of the same fields. An incident keeps the rule that opened it. Shorter retention deletes older logs within about an hour.
- **Key:** create-project and rotate-key reply with the project and `newKey`, with `Cache-Control: no-store`. No other reply contains a key, and OpsPilot keeps only its hash. Once rotate-key or revoke-key has replied, a request with the old key stores nothing, even if it was already on its way.
- **Delete:** send `{ "name" }` with the exact name. Removes logs, incidents, investigations, tickets and agent checkpoints. An active run stops and saves nothing more. If the request breaks off, some logs may be gone and the key is revoked; send it again.
- **AI use:** `{ "aiAllowed": true, "aiProvider": "google" }` records the owner's consent. `aiProvider` is the provider that the notice named. It is required with `true` and refused otherwise (422). If OpsPilot uses another provider now, the reply is 409 `state_conflict` and nothing is saved. `{ "aiAllowed": false }` turns it off: a run stops before its next request to the AI and keeps its evidence. Repeating either changes nothing.
- **Demo shop:** only its rule can be changed. Its name, retention, AI use, key and deletion get 403.

```http
POST /api/projects HTTP/1.1
Origin: https://opspilot.example
Content-Type: application/json

{ "name": "My shop", "logRetentionDays": 7 }
```

```http
HTTP/1.1 201 Created
Cache-Control: private, no-store

{ "id": "3f0c9a52-7f0e-4d0f-9f55-0d1c2b3a4e5f", "name": "My shop", "kind": "real",
  "createdAt": "2026-12-28T10:00:00.000Z", "errorThreshold": 10, "windowMinutes": 5, "logRetentionDays": 7,
  "key": { "prefix": "op_live_EXAM", "createdAt": "2026-12-28T10:00:00.000Z" },
  "lastLogAt": null, "today": { "logs": 0, "errors": 0, "changes": 0 },
  "limits": { "logsPerDay": 50000, "storedBytes": 0, "maxBytes": 209715200 },
  "refused": null, "activeIncidents": 0, "aiAllowed": false, "aiAskAgain": false, "newKey": "op_live_EXAMPLE" }
```

## Operation: ingest-logs

**Purpose:** receive logs from a connected app (R-13).
**Authorization:** the key decides the project. A project ID in the body is rejected. Cookies are ignored, and no headers for other origins are sent, so a web page cannot use it.
**Input rules:** `Content-Type: application/json`; anything else gets 400. `batchId`: 1–100 characters, unique per batch. `logs`: 1–500 items, body up to 1 MB (1,048,576 bytes). Each log has `timestamp`, `level` (`debug`, `info`, `warn`, `error`, `fatal`), `service` (1–100), `message` (1–8,000) and optional `attributes` (up to 4 KB, nested at most 20 levels).
**Effects:** recognised secrets are masked, logs are stored and the rule is applied before the reply. Rules count by the time of arrival, so a wrong clock in the app cannot hide a failure. `fatal` counts as an error.
**Idempotency:** a repeated `batchId` for the same project returns 202 with `accepted: 0` and `duplicate: true`, and stores nothing. IDs are remembered for 7 days.
**Limits:** 60 requests a minute for each project, counted before the body is read, so refused bodies count too. 50,000 logs a day (UTC) for each project, or `PROJECT_LOGS_PER_DAY`. About 200 MB for all that a project keeps. A batch that does not fit is refused as a whole. A repeated batch is still answered with 202 when the day or the space is used up.

```http
POST /api/ingest/v1/logs HTTP/1.1
Authorization: Bearer op_live_EXAMPLE
Content-Type: application/json

{ "batchId": "2026-12-27T09:14:00Z-web-1",
  "logs": [ { "timestamp": "2026-12-27T09:13:58Z", "level": "error",
              "service": "checkout", "message": "Payment provider timeout after 5000ms",
              "attributes": { "requestId": "req_123" } } ] }
```

```http
HTTP/1.1 202 Accepted

{ "accepted": 1, "duplicate": false }
```

| Case | Status | Code | Example `detail` |
|---|---|---|---|
| Missing, wrong or revoked key | 401 | `invalid_key` | The project key is not valid. |
| Too many logs or bytes | 413 | `too_large` | Send at most 500 logs and 1 MB per request. |
| Not JSON | 400 | `bad_request` | The body is not valid JSON. |
| Invalid log. `errors` names the first 20 | 422 | `validation` | logs.0.level: Invalid option: expected one of "debug"\|"info"\|"warn"\|"error"\|"fatal" |
| Over 60 requests a minute | 429 | `rate_limited` | Send at most 60 requests a minute. Try again in 12 seconds. |
| Too many logs today, with `Retry-After` until midnight UTC | 429 | `daily_limit_reached` | This project takes at most 50000 logs a day. The day ends at midnight UTC. |
| No space left, with `Retry-After` of an hour | 429 | `storage_full` | This project has no room for more logs. Keep them for fewer days, or send less. |

The reply never says whether an incident was opened, because a key can write but not read.

## Operation: ingest-changes

**Purpose:** receive change records such as deployments and settings changes (R-13).
**Authorization:** as for `ingest-logs`.
**Input rules:** `batchId` as for `ingest-logs`. `changes`: 1–50 items, body up to 256 KB (262,144 bytes). Each has `timestamp`, `service` (1–100), `kind` (`deploy`, `config`, `migration`, `other`), `reference` (1–200, such as a version or commit), `summary` (1–2,000) and optional `url` (HTTPS, shown as text and never fetched).
**Effects:** secrets are masked and the changes stored. No rule is applied, so a change never opens an incident.
**Idempotency:** as for `ingest-logs`; batch IDs are shared between both operations.

```http
POST /api/ingest/v1/changes HTTP/1.1
Authorization: Bearer op_live_EXAMPLE
Content-Type: application/json

{ "batchId": "deploy-1.4.2",
  "changes": [ { "timestamp": "2026-12-27T09:10:00Z", "service": "checkout",
                 "kind": "deploy", "reference": "1.4.2",
                 "summary": "Lower the database pool size" } ] }
```

```http
HTTP/1.1 202 Accepted

{ "accepted": 1, "duplicate": false }
```

Errors are the same as for `ingest-logs`, with the limits above. Changes share the 60 requests and the space with logs, but do not count towards the logs of a day.

How to connect an app is explained in [guides/connect-an-app.md](guides/connect-an-app.md).

## Contract tests

All planned; the commands exist after T-001.

| Test | Proves | Command |
|---|---|---|
| Schema | Success and error bodies match the shared schemas | `npm run test:db -- contract` (planned) |
| Isolation matrix | Every operation above, as another workspace's member, a guest and an expired guest | `npm run test:db -- isolation` (planned) |
| Server-derived fields | Sending `workspaceId`, `role` or a project ID is refused and stores nothing | `npm run test:db -- contract` (planned) |
| Pagination | Walking all pages returns each incident once while new ones arrive | `npm run test:db -- incidents` (planned) |
| Repeats | Double start, double decision and repeated batch each have one effect | `npm run test:db -- runs approvals intake` (planned) |

## Compatibility log

No releases yet.

## Open decisions

None block the contract.
