# FEAT-012 · Routing that holds on unseen phrasings

- Epic: EPIC-004
- Status: done (2026-12-07; question target missed)
- Approval: approved (maintainer, 2026-12-07)
- Priority: P0
- Risk: medium
- Depends On: none

## User Story

As a developer who writes requests in their own words, I want GraphWard to see a feature request as a feature request and a bug report as a bug report, so the spec questions run when they help and stay out of the way when they don't.

## Acceptance Criteria

- A labelled prompt corpus with a frozen held-out half and a model-free check that prints per-lane precision and recall in under a second, with zero tokens spent.
- Triage meets the EPIC-004 targets on the held-out half without regressing the 11 spec-benchmark prompts or `test/*triage*` cases.
- The held-out half is never used to choose patterns. Each miss found later is added to the tuning half only.

## Tickets

- [TKT-026 · Build the labelled routing corpus and check](../tickets/TKT-026-routing-corpus-and-check.md)
- [TKT-027 · Restructure triage around question, bug and capability signals](../tickets/TKT-027-restructure-triage.md)

## Approval Gate

Record the feature approval here and in `aidlc/audit.md` before starting implementation.
