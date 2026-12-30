---
phase: PH-05
requires: ["PH-03"]
exit: pending
---
# PH-05 — The demo is ready for strangers

Purpose: prepares the public launch. It is separate because automatic deletion cannot be undone, and strangers bring cost and abuse.
Entry facts: the full journey works, and real app data is protected.
Exclusions: the plan does not deploy or turn on public live runs. The owner does both.

## Dependencies
<!-- dag -->
~~~mermaid
flowchart TD
  T011["T-011"]
  T012["T-012"]
  T013["T-013"]
  T014["T-014"]
  T015["T-015"]
  T017["T-017"]
  T018["T-018"]
  T019["T-019"]
  T020["T-020"]
  T021["T-021"]
  T012 --> T018
  T015 --> T018
  T017 --> T018
  T012 --> T019
  T011 --> T020
  T013 --> T020
  T014 --> T020
  T018 --> T020
  T019 --> T020
  T021 --> T020
  T019 --> T021
~~~
<!-- /dag -->

- PH-04 is built and reviewed, but its exit check needs a real app that the owner chooses. T-018 and T-019 do not depend on that check, so since 2026-12-30 they may start before it. **T-020 may not start before PH-04's exit has passed.**
- T-018 (deletion) and T-019 (measurement) are independent and join at T-020, which also needs the finished screens from earlier phases.
- T-021 improves what T-019 measured, so that T-020 describes the final behaviour.

## Integration order
1. T-018, then `npm run test:db -- cleanup` (planned).
2. T-019, with the live evaluation started by the owner.
3. T-021, then a second live evaluation started by the owner.
4. T-020, then the full suite from a fresh clone.

## Exit check
Setup: a fresh clone, no AI key, following only the README. A person who has not seen the project before, if available.
Scenario: enter as a guest and complete the guided path. Move that guest's expiry into the past, run the cleanup job, and reload. Turn live runs off and enter as a new guest.
Expected:
1. The path from landing page to exported report completes without help.
2. The expired guest is refused, and no row, checkpoint or anonymous user remains; the owner's data is unchanged.
3. With live runs off, the new guest is told why and can open the recorded sample.
4. Every quality figure in the README matches a committed results file.
5. The release checklist lists what only the owner can do: choose the launch model, set the spending cap and deploy.

## Exit evidence
