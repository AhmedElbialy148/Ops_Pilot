# ADR-004 — Apps push logs, and detection runs when logs arrive

Status: accepted, built in T-004
Date: 2026-12-27
Deciders: project owner
Requirements: R-03, R-13

## Context

OpsPilot must notice real failures in the owner's apps without an always-running process. The demo shop must exercise the same path so that the demo is honest.

## Decision

We will accept log batches over HTTP. One database function stores the batch, counts recent `error` and `fatal` logs for each service that arrived after its last incident ended, and opens or updates the incident in the same transaction. The demo shop calls this function directly; real apps reach it through a key-protected endpoint.

## Alternatives considered

| Option | Why not chosen | What would make it the better choice |
|---|---|---|
| OpsPilot polls each app | Needs a scheduler, outbound credentials and a network path to every app | Checking whether an app is up |
| Receive alerts from a monitoring product | Another account to set up, and nothing for guests to try | The owner already uses such a tool |
| Scheduled detection job | Adds delay and another moving part | Rules spanning hours or comparing with a baseline |

## Consequences

- Positive: detection within seconds, no scheduler, and one code path for demo and real apps.
- Negative: an app that sends nothing looks healthy. This limit is shown on the Integrations screen.
- Follow-ups: T-004, T-015.

## Verification

T-004 tests the threshold on both sides and two simultaneous batches. The PH-04 exit check causes a deliberate failure in a real app.

## Revisit when

The owner needs silent-app checks, or intake grows past 100,000 lines a day.
