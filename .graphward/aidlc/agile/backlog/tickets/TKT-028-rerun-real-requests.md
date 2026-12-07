# TKT-028 · Re-run real requests with the plain-ask arm

- Feature: FEAT-013
- Status: done (2026-12-07)
- Type: spike
- Estimate: S
- Risk: low
- Depends On: TKT-027
- Files Likely Affected: `benchmark/spec-2026-12/REPORT.md`.

## Acceptance Criteria

- s7–s11 × {plain, plain with `SPEC_PROMPT=ask`, GraphWard} × 1 run = 15 runs, Sonnet, with `AB_KEEP_RUNS=1`. Add runs only to cells whose result is unclear.
- Report hidden-test pass rate, questions asked, `spec_session` use and cost per cell, plus which hidden requirements were still missed and why.
- Correct the stale "Next" list: the value-clash check and the ask arm already exist.

## Definition of Ready

- [x] TKT-027 committed (55c4fd0 on feat/triage-routing) and built.
- [x] Maintainer OK for the 15-run token spend (2026-12-07).

## Definition of Done

- [x] Round 6 in `benchmark/spec-2026-12/REPORT.md`.
- [x] Affected intelligence and delivery history updated.

## Implementation Command

```text
/graphward Implement TKT-028 (Re-run real requests with the plain-ask arm) under FEAT-013. Run s7-s11 once per cell for plain, plain with SPEC_PROMPT=ask and GraphWard on the current build, and write round 6 of the spec benchmark report.
```
