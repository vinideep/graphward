# TKT-020 · Verify portable handoffs across clones

- Feature: FEAT-009
- Status: parked (2026-12-07, with EPIC-003) · superseded by TKT-025
- Type: feature
- Estimate: L
- Risk: medium
- Depends On: TKT-019
- Files Likely Affected: `src/flight/index.ts`, approved CLI or MCP handoff entry points, and `test/flight-handoff.test.mjs`.

## Acceptance Criteria

- Exercise export and inspection from fresh clones, with changed revisions, absent receipts, old records and imported content. Preserve the existing unversioned local path unless the approved design changes it.

## Definition of Ready

- [ ] Parent feature approved and dependencies done.
- [ ] The approved handoff design and target invocation paths are recorded.

## Definition of Done

- [ ] Acceptance evidence and focused validation recorded.
- [ ] Affected intelligence and delivery history updated.

## Implementation Command

```text
/graphward Implement TKT-020 (Verify portable handoffs across clones) under FEAT-009. Exercise export and inspection from fresh clones, with changed revisions, absent receipts, old records and imported content. Preserve the existing unversioned local path unless the approved design changes it.
```
