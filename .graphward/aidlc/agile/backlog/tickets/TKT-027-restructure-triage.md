# TKT-027 · Restructure triage around question, bug and capability signals

- Feature: FEAT-012
- Status: done (2026-12-07; question target missed, see REPORT)
- Type: refactor
- Estimate: M
- Risk: medium
- Depends On: TKT-026
- Files Likely Affected: `src/aidlc/triage.ts`, `src/routing/catalog.ts` (`requestIntent`), `src/context/orchestrator.ts` (`classifyRequest` bug signals), `test/*triage*.test.mjs`. Callers: `src/hooks/index.ts:1730`, `concreteChangeKind` in the task gate.

## Acceptance Criteria

- Decide in this order: is it a question (an interrogative asking how, why or where, not "can we get X" or "is it possible to X")? Is it a defect report (crash, error or exception text, "is missing", "wrong", "broken", "should … but")? Is it a small chore (typo, version bump, unused import, a rename naming both identifiers)? Anything else that describes the product's behaviour is a change request. Spec applies when it adds a capability and `behaviourDetail` is low.
- An "ambiguous" prompt no longer drops silently to answer. Either it routes as a change, or it gets one conditional line ("if this asks for new behaviour the request does not pin down, start spec_session before editing").
- Meets the EPIC-004 targets on the held-out half, keeps the 11 benchmark prompts and existing tests routing as today, and keeps `concreteChangeKind` consistent with triage.

## Definition of Ready

- [x] TKT-026 baseline recorded (held-out sha256 1a2f66a6…).

## Definition of Done

- [x] Held-out before/after numbers in `benchmark/triage/REPORT.md`: accuracy 28%→80%, spec recall 35%→85%, fix→spec 21%→2%, question→edit 29%→29% (2 of 7, target missed).
- [x] Affected intelligence and delivery history updated.

## Implementation Command

```text
/graphward Implement TKT-027 (Restructure triage around question, bug and capability signals) under FEAT-012. Route questions, defect reports, chores and capability requests in that order, stop dropping ambiguous prompts to the answer lane, and meet the EPIC-004 held-out targets without regressing the spec-benchmark prompts.
```
