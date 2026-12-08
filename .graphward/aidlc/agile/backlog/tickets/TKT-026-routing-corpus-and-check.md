# TKT-026 · Build the labelled routing corpus and check

- Feature: FEAT-012
- Status: done (2026-12-07)
- Type: chore
- Estimate: M
- Risk: low
- Depends On: none
- Files Likely Affected: `benchmark/triage/` (new: corpus JSON, `run.mjs`), `package.json` script `benchmark:triage`.

## Acceptance Criteria

- At least 150 prompts labelled answer / direct / spec / clarify / plan, mostly real issue titles and first paragraphs from at least 5 public projects not used for tuning so far (not jrnl or GitHub CLI). Fetching them needs the maintainer's OK. Seed it with the 36 probe prompts from 2026-12-07.
- A random half is frozen as held-out before any triage change, with its hash recorded in the corpus file.
- `npm run benchmark:triage` prints a confusion matrix and per-lane precision and recall for both halves, plus every held-out miss with its triage reason. No model calls.

## Definition of Ready

- [x] Parent feature approved (2026-12-07).
- [x] Maintainer asked to start (2026-12-07). Repositories chosen by Claude: uv, ripgrep, prettier, vite, excalidraw, gitea, bat.

## Definition of Done

- [x] Baseline numbers for the current triage recorded in `benchmark/triage/REPORT.md`: held-out accuracy 28%, spec recall 35%, fix→spec 21%, question→edit 29%.
- [x] Affected intelligence and delivery history updated.

## Implementation Command

```text
/graphward Implement TKT-026 (Build the labelled routing corpus and check) under FEAT-012. Label at least 150 real request prompts by lane, freeze a held-out half with a recorded hash, and add a model-free npm run benchmark:triage that reports a confusion matrix and held-out misses. Record the current triage's baseline.
```
