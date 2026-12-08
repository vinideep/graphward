# TKT-017 · Freeze the handoff protocol and scoring

- Feature: FEAT-008
- Status: parked (2026-12-07, with EPIC-003)
- Type: chore
- Estimate: M
- Risk: medium
- Depends On: none
- Files Likely Affected: `benchmark/handoff/` (proposed). Reuse measurement conventions from `benchmark/efficiency/PROTOCOL.md` and revision-linked check rules from `scripts/evaluate-agent-runs.mjs`.

## Acceptance Criteria

- A checked-in protocol, record examples and validation demonstrate the same denominator for both arms, reject mismatched revisions and retain failures and incomplete evidence. Declare the run budget, version pins and pilot set before any scored runs.

## Definition of Ready

- [ ] Parent feature approved and dependencies done.
- [ ] The scope is approved and existing experiment contracts have been checked.

## Definition of Done

- [ ] Acceptance evidence and focused validation recorded.
- [ ] Affected intelligence and delivery history updated.

## Implementation Command

```text
/graphward Implement TKT-017 (Freeze the handoff protocol and scoring) under FEAT-008. A checked-in protocol, record examples and validation demonstrate the same denominator for both arms, reject mismatched revisions and retain failures and incomplete evidence. Declare the run budget, version pins and pilot set before any scored runs.
```
