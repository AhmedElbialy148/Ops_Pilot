---
phase: PH-01
requires: []
exit: passed
---
# PH-01 — A guest breaks the shop and an incident opens

Purpose: the first demonstrable result, and the phase that retires the largest technical risk (T-003: can a run resume on the free hosting setup?) before the agent is built.
Entry facts: an empty repository and the accepted plan.
Exclusions: no AI investigation, tickets, uploads or real apps.

## Dependencies
<!-- dag -->
~~~mermaid
flowchart TD
  T001["T-001"]
  T002["T-002"]
  T003["T-003"]
  T004["T-004"]
  T005["T-005"]
  T001 --> T002
  T001 --> T003
  T002 --> T004
  T004 --> T005
~~~
<!-- /dag -->

- Fork after T-001: T-002 builds access while T-003 answers the hosting question. Neither needs the other.
- T-002, T-004 and T-005 form a chain, because each needs the data created by the one before.
- T-003 joins the plan in PH-02, where T-006 uses its answers. Its result must be reviewed before PH-01 exits.

## Integration order
1. T-001, then all checks on a clean checkout.
2. T-002, then `npm run test:db -- isolation` (planned).
3. T-003 at any time after T-001; it adds no shipped code.
4. T-004, then T-005, running the full database and browser suites after each.

## Exit check
Setup: clean checkout, `npm ci`, `npm run dev:local` (planned); two separate browser profiles.
Scenario: guest A enters, breaks the payment service, opens the new incident and closes it. Guest B enters and opens guest A's incident link. Then the payment service is broken again as guest A.
Expected:
1. Guest A's incident appears within 10 seconds and names `payment-service`.
2. Exactly one incident exists after the first failure.
3. Guest B sees "not found" with no detail about the incident.
4. The second failure opens a new incident linked to the first.
5. `docs/spikes/runtime.md` answers all its questions or marks them not tested, and ADR-001 is accepted or replaced.

The CI workflow is checked on GitHub at the first push, which waits for the owner's choice of commit email. It does not hold up PH-02.

## Exit evidence
- Exit: passed @f80c550 — 2026-12-27 scenario run in a browser with two guests: 4/4 observations matched, incident after 1.4 s; docs/spikes/runtime.md complete and ADR-001 accepted; phase review approved with findings fixed
