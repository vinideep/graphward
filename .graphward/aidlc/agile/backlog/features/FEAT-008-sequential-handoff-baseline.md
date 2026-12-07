# FEAT-008 · Measure sequential handoff correctness

- Epic: EPIC-003
- Status: parked (2026-12-07, with EPIC-003)
- Approval: pending
- Priority: P0
- Risk: medium
- Depends On: none

## User Story

As a maintainer, I want to measure today’s handoff against a well-written PR handoff so I can see which failure modes merit product changes.

## Acceptance Criteria

- Freeze the existing GraphWard candidate and plain-agent control against the same starting commits, role and model sequence, ticket texts, independent checks and review budget. Use fresh clones and retain every assigned ticket.
- Tie each result to the reviewed commit and acceptance check evidence. A pass requires reviewer approval and passing independent checks. Stopped and timed-out tickets stay in the denominator. Record incomplete evidence, first-pass defects, reviewer time, retries and total usage or missing usage.
- Exercise the protocol with synthetic pass, fail, timeout and stale-evidence records, then run a directional pilot with real sequential roles when participants are available. Report what broke and label the pilot scope.

## Tickets

- [TKT-017 · Freeze the handoff protocol and scoring](../tickets/TKT-017-freeze-handoff-protocol.md)
- [TKT-018 · Run and diagnose the baseline](../tickets/TKT-018-run-handoff-baseline.md)

## Approval Gate

Record the feature approval here and in `aidlc/audit.md` before starting implementation.
