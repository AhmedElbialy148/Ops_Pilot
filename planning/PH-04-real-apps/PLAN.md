---
phase: PH-04
requires: ["PH-02"]
exit: passed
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
Setup: the owner has no real app to connect yet (D-19, decided on 2026-12-30), so the example app from `examples/send-logs` stands in. It runs as a separate program on the same computer and keeps its logs for 7 days (D-17). This shows that the connection works, not that OpsPilot has handled a real app.
Scenario: connect the app with the example client, cause a deliberate harmless failure in it, and try to investigate with AI use off. Turn AI use on (allowed by D-18) and investigate again. Then rotate the key and let the app send with the old one.
Expected:
1. "Last log received" updates, and one incident opens for the real failure.
2. With AI use off, the investigation is refused with the reason, and no provider call is recorded.
3. With AI use on, the findings cite only that app's logs and changes. If the recorded AI is used, this is noted.
4. The old key gets 401, and the app keeps working normally.
5. A secret deliberately written to one log is masked in OpsPilot.

## Exit evidence
- Review: approved @85af9ea — independent, 0 blocking; F-1 to F-5 and F-7 fixed @f287f01, F-6 moved to T-018 AC-11
- Exit: passed @27e794f — 2026-12-30, with the example app as a separate program, on the finished build and a local database: 7 days suggested and saved; one incident; AI off refused with the reason and no run; AI on finished with evidence of that app only; the old key got 401 and the app kept answering; a password in a log was masked. Unit 505, db 613, e2e 224 passed
- Not exercised: a real app of the owner (D-19), a hosted OpsPilot, and Gemini with this app's logs. The recorded AI was used
