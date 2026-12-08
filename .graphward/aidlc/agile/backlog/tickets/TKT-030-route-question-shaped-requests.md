# TKT-030 · Route questions that look like requests to the answer lane

- Feature: FEAT-012
- Status: done (2026-12-08; held-out question target still missed)
- Type: improvement
- Estimate: S
- Risk: low
- Depends On: TKT-027
- Files Likely Affected: `src/aidlc/triage.ts`, `benchmark/triage/corpus.json`, `test/triage.test.mjs`.

## Acceptance Criteria

- Add question-shaped issues to the **tune** half only; the held-out hash stays `1a2f66a6…`.
- Judge on held-out once; report tune and held-out.
- Spec recall, fix → spec and the 11 spec-benchmark prompts do not regress.

## Result

- Tune question → edit went from 27% to 14%; held-out stayed at 2 of 7. Details are in `benchmark/triage/REPORT.md`.
- Removed the project name `ripgrep` from `REQUEST_AS_QUESTION`.
