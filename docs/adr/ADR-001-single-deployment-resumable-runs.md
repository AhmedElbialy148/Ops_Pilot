# ADR-001 — Run the agent inside Next.js in resumable segments

Status: accepted, based on [the resume experiment](../spikes/runtime.md); the hosted pooler must be confirmed before the first deployment
Date: 2026-12-27
Deciders: project owner
Requirements: R-05, R-07, QA-04

## Context

The owner wants one deployment. A run makes several slow model calls, can pause for a person for up to 24 hours, and must survive a stopped server. Vercel's Hobby plan ends a function after 300 seconds, streamed responses included.

## Decision

We will run the LangGraph graph inside the Next.js server, save its state in Postgres after every step, and split a run into leased segments of at most 200 seconds. Progress is written to an event table, and the browser stream only reads that table.

## Alternatives considered

| Option | Why not chosen | What would make it the better choice |
|---|---|---|
| Next.js in an always-on container | Needs container hosting, and still needs saved state because deploys restart it | Steps regularly longer than 60 s, or T-003 shows the pooler and checkpointer cannot work together |
| Separate worker and queue | Breaks the one-deployment requirement and adds two things to operate | Sustained volume far above A-01 |
| Run inside the streaming request, without saving | Closing the browser loses the run | Never, given R-07 |

## Consequences

- Positive: one deployment, no queue, and the browser can disconnect freely.
- Negative: every step must be safe to repeat; a stalled run waits until someone opens it; the lease logic needs concurrency tests.
- Follow-ups: T-003 (experiment), T-008 (lease and stream).

## Verification

T-003 stops a process mid-run and continues it through the pooler. T-008 repeats this in the real module, with two servers competing for one run.

## Revisit when

Median active run time passes 200 seconds, or runs must progress while nobody is watching.
