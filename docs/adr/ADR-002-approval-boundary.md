# ADR-002 — Save the human decision before the agent acts on it

Status: accepted, built in T-012
Date: 2026-12-27
Deciders: project owner
Requirements: R-06, R-09, QA-05

## Context

The agent reads untrusted text, so its output cannot be trusted to act. LangGraph restarts a paused step from its beginning on resume, and a stopped server can repeat a step.

## Decision

We will keep the approval as its own database record holding the exact proposal and its hash. The API saves the decision with one conditional update. A separate graph step then creates the ticket, reads the saved decision rather than the resume value, and calls a database function that relies on a unique approval reference. The hourly cleanup calls the same function, so an approval is honoured even if nobody opens the run again. The model has no tool that writes.

## Alternatives considered

| Option | Why not chosen | What would make it the better choice |
|---|---|---|
| Rely only on LangGraph's pause and resume value | The decision would live in agent state: hard to audit, expire or list | A single-user tool with no audit need |
| Let the API create the ticket in the decision transaction | Simpler, but the external-action pattern the project demonstrates would be lost, and a later GitHub action could not fit in a transaction | If tickets stay internal forever and simplicity matters more |
| Give the model a `create_ticket` tool behind a prompt rule | A prompt rule is not a security control | Never |

## Consequences

- Positive: decisions are auditable, and a later GitHub action fits the same step.
- Negative: a short delay between approval and the ticket appearing; the screen must show "creating ticket".
- Follow-ups: T-012.

## Verification

T-012 tests two simultaneous decisions, a repeated ticket step, a changed proposal and an expired approval.

## Revisit when

An approved action writes to an external system. That step then needs an operation key and a way to check whether the effect already happened.
