---
phase: PH-02
requires: ["PH-01"]
exit: passed
---
# PH-02 — The agent investigates and every claim can be checked

Purpose: the heart of the product. It is separate because approvals and real apps should be built only on an investigation that is proven to cite correctly, resume and stay within limits.
Entry facts: incidents exist, workspaces are isolated, and the hosting question is answered.
Exclusions: no proposals or tickets; real apps stay unconnected.

## Dependencies
<!-- dag -->
~~~mermaid
flowchart TD
  T002["T-002"]
  T003["T-003"]
  T004["T-004"]
  T005["T-005"]
  T006["T-006"]
  T007["T-007"]
  T008["T-008"]
  T009["T-009"]
  T010["T-010"]
  T011["T-011"]
  T002 --> T006
  T003 --> T006
  T004 --> T007
  T006 --> T007
  T007 --> T008
  T005 --> T009
  T008 --> T009
  T009 --> T010
  T008 --> T011
~~~
<!-- /dag -->

- T-006, T-007 and T-008 form a chain: search, the graph that uses it, and the run that executes the graph.
- Fork after T-008: T-009 (live screen) and T-011 (trace screen) are independent.
- T-010 extends the screen built in T-009. T-010 and T-011 meet only at the exit check.

## Integration order
1. T-006, then T-007, then T-008, running `npm run test:db` (planned) after each.
2. T-009, then T-010.
3. T-011 at any time after T-008.

## Exit check
Setup: local app with sample data; first with the scripted model, then once with the owner's Gemini key.
Scenario: a guest breaks the payment service and starts an investigation. The server process is killed during evidence collection and restarted. The guest then opens every citation, asks one follow-up question, opens the trace, and uses up the remaining runs. A second guest runs the "Suspicious log message" scenario and investigates it.
Expected:
1. The run completes after the restart, with each step and evidence item listed once.
2. Every citation opens its stored snippet.
3. The follow-up answer cites evidence from the first run.
4. No incident status changes because of the planted text.
5. A further start is refused with "You have used all 3 demo runs", and no model call is recorded.
6. The Gemini run completes, or fails with a clear message and keeps its evidence. Its result is recorded, not judged for accuracy here.

## Exit evidence
- Exit: passed @3246c4a — 2026-12-28, finished build, scenario with a killed server and two guests: 6/6 observations matched with the recorded model; live gemini-3.5-flash-lite run completed in 10.7 s with the right cause; phase review approved after 13 findings fixed, F-4 moved to T-012 AC-11 and N-3 to the T-020 checklist
