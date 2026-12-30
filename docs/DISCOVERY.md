# Discovery — OpsPilot

Repository state at the start: empty
Shape: full-stack web app with an AI feature
Date and participants: 2026-12-26 to 2026-12-27, project owner and Claude

## Starting facts

| ID | Fact | Source |
|---|---|---|
| F-01 | Personal portfolio project | Owner |
| F-02 | Next.js, LangGraph.js and Supabase, in one deployment. This replaces the separate API, worker and Redis in the original idea | Owner |
| F-03 | Core flow: incident, AI investigation, cited findings, human approval, report | Product spec section 3 |
| F-04 | The agent never changes infrastructure. Logs, change records and documents are untrusted input, never instructions | Product spec section 2 |
| F-05 | Evaluation uses 20–40 synthetic incidents and only measured results are published | Product spec sections 6 and 7 |
| F-06 | A reviewer can start the project locally with one command and see retry behaviour using a failure toggle | Product spec, definition of done |

## Primary journey

```mermaid
flowchart TD
  A["Guest clicks Try the demo"] --> B["Breaks the demo shop's payment service"]
  B --> C["Shop logs reach OpsPilot and break an error rule"]
  C --> D["Incident opens automatically"]
  D --> E{"Runs left and live runs enabled?"}
  E -->|"no"| X["Told why; the recorded sample investigation stays available"]
  E -->|"yes"| F["Agent investigates and cites evidence"]
  F --> G{"Guest approves the proposed ticket?"}
  G -->|"no, with a reason"| H["Denial recorded; no ticket"]
  G -->|"yes"| I["Ticket appears in the Tickets tab"]
  H --> J["Report exported"]
  I --> J
```

Key takeaway: detection is real, the shop is simulated, and nothing is created without a person's approval.

## Decisions

| ID | Question | Answer | Status | Consequence / reason | Affects |
|---|---|---|---|---|---|
| D-01 | Who gets in, and how? | One-click guest demo in an isolated temporary workspace, plus sign-in for the owner | decided | Anonymous identities, tenant isolation and abuse limits are part of the MVP | R-01, R-02, R-14 |
| D-02 | Which AI model? | Free Gemini while building; choose the launch model before the public release | decided | The model sits behind one adapter. Google's terms require the paid service when an app is available to users in the EEA, UK or Switzerland, so public live runs stay off until the choice is made | R-05, R-14 |
| D-03 | What does approval do? | Creates a ticket inside OpsPilot; nothing is sent to GitHub | decided | No external credentials or external writes in the MVP | R-09, R-10 |
| D-04 | Visual direction | Dark terminal look from the HTML prototype | decided | The prototype wins over the navy and periwinkle text in the spec | All screens |
| D-05 | How are tickets shown? | A table and a drag-and-drop board, switchable | decided | Tickets need an order within each status and a keyboard alternative to dragging | R-10 |
| D-06 | May guests upload files? | No, sample data only; the owner can upload | decided | No guest upload path exists on the server | R-11 |
| D-07 | How long is guest data kept? | 24 hours, then deleted automatically | decided | Expiry is enforced on every request, and deletion includes agent checkpoints and the anonymous user | R-14 |
| D-08 | What does OpsPilot detect? | Real problems in the owner's other apps, besides the guest demo shop | decided | Apps push logs to an intake endpoint; the demo shop uses the same detection path | R-03, R-13 |
| D-09 | Hosting | Vercel | defaulted-reversible | The code is standard Next.js; moving to a container host changes configuration, not design | ADR-001 |
| D-10 | Repository scope | OpsPilot only | defaulted-reversible | Other projects can have their own repositories | — |
| D-11 | Confidence percentages and rollback in the prototype | Both left out; findings use a worded qualifier | defaulted-reversible | The written spec forbids invented confidence figures and automatic rollbacks | R-06, R-09 |
| D-12 | Roles | Owner and guest only | defaulted-reversible | The spec's viewer, engineer and admin roles can be added as values of the membership role | R-02 |
| D-13 | Guest limits | 3 runs per guest workspace, 30 guest runs per day in total | defaulted-reversible | Configuration values | R-14 |
| D-14 | Detection rule | 10 or more `error` or `fatal` logs from one service arriving within 5 minutes | defaulted-reversible | Stored per project, editable by the owner | R-03, R-13 |
| D-15 | Approval lifetime | 24 hours | defaulted-reversible | Configuration value | R-09 |
| D-16 | Who starts an investigation? | A person; detection alone never spends AI usage | defaulted-reversible | Automatic start can be added later behind a limit | R-05 |
| D-20 | How does the owner sign in? | Email and password, for one account created by a setup command | defaulted-reversible | Ownership is tied to that account's ID, not to an email address. An email link or GitHub sign-in can replace the password without changing data | R-02 |
| D-17 | How long are a real app's logs kept? | 7 days, as the starting value; the owner can choose 1–30 for each app | decided | Covers a weekend and keeps the free database small | R-13 |
| D-18 | May a real app's logs be sent to the AI provider? | Yes. It stays a switch for each app that is off until the owner turns it on | decided | Google may use content sent to the free tier to improve its products, and people may read it. Known secrets are masked first | R-13 |
| D-19 | Which real app is connected first? | None for now. The example app in `examples/send-logs` stands in for one | decided | It runs as a separate program and sends its logs in the documented way. Connecting a real app later needs no change to OpsPilot | R-13 |

## Assumptions

| ID | Assumption | Why we believe it | How to verify | What changes if false |
|---|---|---|---|---|
| A-01 | At most 5 guests at once and 50 investigations a day | Portfolio traffic | Usage counters after launch | Raise limits or move to a paid tier |
| A-02 | One to three real apps, up to 10,000 log lines a day in total, about 500 bytes each | Small personal apps | Row counts in PH-04 | Shorter retention or sampling; 500 MB is the free database limit |
| A-03 | One investigation finishes within 3 minutes of active work | About 8 model calls | Measured in T-003 and T-019 | More segments per run; the design already allows them |
| A-04 | LangGraph's Postgres checkpointer works through Supabase's transaction pooler | It uses node-postgres; neither vendor documents the combination | T-003 | Use the session pooler with one connection per instance |
| A-05 | The Gemini free tier has enough quota to develop and evaluate | Limits are only shown inside Google AI Studio | T-003 records the actual limits | Slower evaluation runs, or a paid model earlier |
| A-06 | Supabase's scheduled jobs are available on the Free plan | The docs do not mention plans | T-003 | Use Vercel's cron, which runs once a day on the Hobby plan. Access still ends at 24 hours, deletion takes up to 48 |
| A-07 | The whole knowledge base stays under 5,000 passages | Sample library plus a few owner files | Count in T-006 | Add an approximate vector index |

## Open questions

None block planning or PH-01 to PH-03. The launch model (D-02) blocks turning on public live runs in PH-05. No real app has been connected yet (D-19).

## MVP boundary

In: guest demo, owner sign-in, simulated shop, automatic detection, incident queue, cited AI investigation with resume and follow-up, execution traces, approvals, in-app tickets as table and board, knowledge base, report export, log intake for the owner's real apps, usage limits, measured evaluation.

Out:
- GitHub issues and commit import (D-03); real apps can send change records instead.
- Rollbacks or any infrastructure change (F-04, D-11).
- Guest uploads (D-06).
- Noticing that an app has gone completely silent, and sending email or phone notifications. OpsPilot sees only the logs it receives, and incidents appear on its screens.
- PDF reports, scanned-document reading, billing, and team accounts or extra roles (D-12).

## First demo

"A guest breaks the demo shop's payment service, and an incident for that service opens by itself within 10 seconds; a second guest who opens that incident's link gets 'not found'."

## Interview log

| Round | Questions (IDs) | Outcome |
|---|---|---|
| 1 | D-01, D-02, D-03, D-04 | D-01 and D-04 answered |
| 2 | D-02, D-03, D-05, D-06, D-07 | All answered; tickets stay inside OpsPilot |
| 3 | D-08 | Answered: the demo shop plus real apps |
