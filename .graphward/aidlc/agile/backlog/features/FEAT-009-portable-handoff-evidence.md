# FEAT-009 · Carry decisions and verification across clones

- Epic: EPIC-003 (parked; this feature stays open on its own)
- Status: proposed
- Approval: pending
- Priority: P2
- Risk: low
- Depends On: none (rescoped 2026-12-07; no longer waits for the FEAT-008 baseline)

## User Story

As a receiving developer, I want the session handoff to reach my fresh clone with the branch, so I can continue the change and see which checks are stale.

## Acceptance Criteria

- The handoff packet can be written to a committed path (or printed for a PR description) instead of only `.graphward/flight/`, which Git ignores.
- It records the starting commit and, for each check, the commit it ran on. On load, checks from another commit are shown as stale, never as passing.
- Existing local packets (schemaVersion 1, unversioned path) still load.

## Tickets

- [TKT-025 · Make the session handoff travel with the branch](../tickets/TKT-025-portable-handoff-packet.md)
- TKT-019 and TKT-020 are parked and superseded by TKT-025.

## Approval Gate

Record the feature approval here and in `aidlc/audit.md` before starting implementation.
