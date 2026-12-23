# TKT-033 · Three runs per cell on s7–s14 (spec round 8)

- Feature: FEAT-014
- Status: done (2026-12-09)
- Type: measurement
- Estimate: S
- Risk: low
- Depends On: TKT-032
- Files Likely Affected: `benchmark/spec-2026-12/REPORT.md`, `benchmark/spec-2026-12/README.md`, `benchmark/spec-2026-12/run.mjs`, `benchmark/spec-2026-12/summarize.mjs`.

## Acceptance Criteria

- Three runs per cell for GraphWard and plain + ask on s7–s14, on current code.
- Report the accuracy gap (or its absence), time and cost, with the miss of every imperfect run explained.
- Runs cut short by the API are flagged and left out, never graded 0.

## Result

- Hidden tests: plain + ask 96.3%, GraphWard 96.9% (24 runs each). No accuracy gap.
- Every miss in both arms is exact output wording. GraphWard's two wins (s7, s10) are on the scenarios its behaviour questions came from; on held-out s12–s14 plain + ask was 9/9 perfect, GraphWard 8/9.
- Time: 2.9 against 6.1 minutes (52% less), mostly because plain + ask runs the whole test suite. Cost is level ($0.346 against $0.343); the round 6–7 cost edge does not hold.
- The weekly usage limit cut 28 runs short. The harness now records `apiError`, exits 3, and `summarize.mjs` leaves such runs out.
