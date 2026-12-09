# TKT-031 · Behaviour questions and held-out round 7

- Feature: FEAT-014
- Status: done (2026-12-08)
- Type: feature
- Estimate: M
- Risk: low
- Depends On: TKT-028
- Files Likely Affected: `src/spec/grounding.ts`, `src/hooks/index.ts`, `test/spec-check.test.mjs`, `benchmark/spec-2026-12/scenarios.mjs`, `benchmark/spec-2026-12/REPORT.md`.

## Acceptance Criteria

- `behaviourQuestions` asks at most three questions, each citing code: warning or refusal text and stream, reach, invalid setting values, fields kept on edit.
- Send-back sessions pass retrieved files to it.
- Three fresh real requests (s12–s14), chosen after the questions were written. Each hidden test fails on the base and passes against a prototype.
- One run per cell, GraphWard against plain + ask, reported as round 7 with the selection disclosed.

## Result

- Commit `86ab408`.
- Hidden tests: plain + ask 100%, GraphWard 75%. GraphWard missed s12 because triage sent it to the answer lane.
- s14's hidden test had a race with detached browsers. It was fixed, and all six runs were re-graded from their kept folders.
- Follow-ups are in the report's Next list:
  - s12 routing;
  - three runs per cell on s7–s14;
  - the setting detector.
