# FEAT-013 · Re-measure the spec lane on real requests

- Epic: EPIC-004
- Status: done (2026-12-07)
- Approval: approved (maintainer, 2026-12-07)
- Priority: P0
- Risk: low
- Depends On: FEAT-012

## User Story

As the maintainer, I want current numbers for the spec lane on requests GraphWard was not written for, so the headline claim rests on real requests, not on our own scenarios.

## Acceptance Criteria

- s7–s11 (real jrnl and GitHub CLI requests) re-run on the current build. The value-clash check (`bd14a7e`), the session-starting send-back and the new routing were all added after their last runs.
- A third arm, plain Claude Code told "Ask me whatever you need" (`SPEC_PROMPT=ask`, already in `benchmark/spec-2026-12/run.mjs`, never reported), separates "asks at all" from "asks the right questions".
- Results added as round 6 of `benchmark/spec-2026-12/REPORT.md`, and the stale "Next" list corrected.

## Tickets

- [TKT-028 · Re-run real requests with the plain-ask arm](../tickets/TKT-028-rerun-real-requests.md)

## Approval Gate

Record the feature approval here and in `aidlc/audit.md` before starting implementation.
