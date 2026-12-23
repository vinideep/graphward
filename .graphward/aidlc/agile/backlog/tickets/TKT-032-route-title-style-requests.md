# TKT-032 · Route issue titles that state the change

- Feature: FEAT-012
- Status: done (2026-12-08)
- Type: improvement
- Estimate: S
- Risk: low
- Depends On: TKT-030, TKT-031
- Files Likely Affected: `src/aidlc/triage.ts`, `benchmark/triage/corpus.json`, `test/triage.test.mjs`.

## Acceptance Criteria

- Spec-benchmark s12 ("Display location of config file … It would help new users if …") routes to spec.
- Real enhancement-labelled issues go into the **tune** half only; the held-out hash stays `1a2f66a6…`.
- Chat read requests and questions ("Show me who calls X", "What should the default be?") stay answers.
- Judge on held-out once. Fix→spec and the other spec-benchmark prompts do not regress.

## Result

- 68 enhancement issues were added to the tune half (corpus 435).
- Tune spec recall went from 72% to 78%. Held-out: accuracy 80% → 81%, spec recall 85% → 88%, fix→spec unchanged at 2%, no new misses.
- All 14 spec-benchmark prompts route to spec.
- Also fixed a pre-existing miss: "Show me who calls X" had gone to the spec lane.
