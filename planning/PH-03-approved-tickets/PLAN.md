---
phase: PH-03
requires: ["PH-02"]
exit: passed
---
# PH-03 — A person's decision becomes a ticket and a report

Purpose: completes the story from failure to follow-up work. It is separate because this is where the agent's output first creates something, so the approval boundary is proven by itself.
Entry facts: findings are cited, runs resume and limits hold.
Exclusions: no external actions such as GitHub issues.

## Dependencies
<!-- dag -->
~~~mermaid
flowchart TD
  T009["T-009"]
  T012["T-012"]
  T013["T-013"]
  T014["T-014"]
  T009 --> T012
  T012 --> T013
  T012 --> T014
~~~
<!-- /dag -->

- Fork after T-012: T-013 (ticket views) and T-014 (report) both read what an approval creates, and do not need each other. They meet at the exit check.

## Integration order
1. T-012, then `npm run test:db -- approvals` (planned).
2. T-013 and T-014 in either order, then the full browser suite.

## Exit check
Setup: local app, scripted model, one guest with two incidents.
Scenario: for the first incident, open the proposal in two tabs and approve in both; move the ticket to Done on the board using the keyboard; export the report. For the second, try to deny without a reason, then deny with one, and export its report.
Expected:
1. One ticket exists, and the second tab says "Already approved".
2. The table shows the ticket as Done after a reload.
3. The first report names the ticket, and its snippets match the evidence panel.
4. The denial without a reason is refused; with a reason it is recorded, and no ticket is created.
5. The second report shows the denial and its reason.

## Exit evidence
- Exit: passed @65c2554 — 2026-12-28 scenario in two browser tabs on the finished build: 5/5 observations matched; phase review approved, F-1 to F-5 fixed, F-6 moved to T-018 AC-09, F-7 to T-015
