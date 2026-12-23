# TKT-036 · Close the measured gaps before the goal check

- Feature: FEAT-014
- Status: done (2026-12-21); awaiting the user's benchmark (benchmark/GOAL-CHECK-2026-12.md)
- Type: improvement
- Estimate: M
- Risk: medium (a new one-time edit send-back in spec-lane requests; routing and ranking changes)
- Depends On: TKT-035
- Files Likely Affected: `src/aidlc/triage.ts`, `src/routing/catalog.ts`, `src/hooks/index.ts`, `src/spec/grounding.ts`, `src/context/prompt-context.ts`, `src/providers/cce.ts`, and their tests.

## Acceptance Criteria

- Proposals stated in the body and output changes described against today reach the spec lane. Tune half only; no new question→edit or fix→spec errors.
- A spec or clarify request with nothing asked is sent back once at its first source edit, not after the build. Stop stays as a backup and never fires twice for one prompt.
- "An option in the config", "configurable" and "a config key" raise the setting questions.
- The prompt pack lists the symbols and files the prompt names first, ranks a module the request names, and labels each span by its matching line.
- The affected unit tests pass. The user runs the benchmarks themselves.

## Result

Commits:
- `cd1f4f8`: routing. Tune half 78.4% → 80.6%; spec recall 74 → 80 of 95.
- `e4c5cb2`: edit-time send-back.
- `09b0e76`: setting detector.
- `5c76b33`: context pack.

All 29 test files that touch these modules pass. The requirements are in benchmark/GOAL-CHECK-2026-12.md. s15 is no longer clean held-out for routing: the new "Report… Right now…" rule matches its shape.
