---
phase: PH-04
requires: ["PH-02"]
exit: pending
---
# PH-04 — A real app's failure is detected and investigated

Purpose: makes OpsPilot useful for the owner's own apps. It is separate because it opens a public endpoint and handles real data. It needs PH-02 but not PH-03, so it can be done before or after tickets.
Entry facts: detection and investigation work on simulated data.
Exclusions: no silent-app checks, no notifications outside OpsPilot.

## Dependencies
<!-- dag -->
~~~mermaid
flowchart TD
  T004["T-004"]
  T006["T-006"]
  T008["T-008"]
  T009["T-009"]
  T015["T-015"]
  T016["T-016"]
  T017["T-017"]
  T004 --> T015
  T008 --> T015
  T015 --> T016
  T009 --> T016
  T006 --> T017
~~~
<!-- /dag -->

- T-015 waits for T-004 (intake function) and T-008 (runs to remove with a project), both from earlier phases.
- T-015 opens the intake and T-016 adds AI consent on top of it.
- T-017 is independent of both. It shares `db-migrations` with T-015, so the board runs those two one after the other. T-016 needs no migration, because its columns exist since T-002, so it can run next to T-017.

## Integration order
1. T-015, then `npm run test:db -- intake isolation` (planned).
2. T-016, then T-017, with the full suite after each.

## Exit check
Setup: the owner chooses the first real app (D-19) and its log retention (D-17). OpsPilot must be reachable from that app: both run locally, or the owner approves a private deployment.
Scenario: connect the app with the example client, cause a deliberate harmless failure in it, and try to investigate with AI use off. If the owner decides to allow AI use (D-18), turn it on and investigate again. Then rotate the key and let the app send with the old one.
Expected:
1. "Last log received" updates, and one incident opens for the real failure.
2. With AI use off, the investigation is refused with the reason, and no provider call is recorded.
3. If AI use was turned on, the findings cite only that app's logs and changes. If not, this is recorded as not exercised with real data.
4. The old key gets 401, and the app keeps working normally.
5. A secret deliberately written to one log is masked in OpsPilot.

## Exit evidence
- Review: approved @2b605a6 — independent, 0 blocking; F-1 to F-5 and F-7 fixed @f287f01, F-6 moved to T-018 AC-11
