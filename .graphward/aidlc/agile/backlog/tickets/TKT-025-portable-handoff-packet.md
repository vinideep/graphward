# TKT-025 · Make the session handoff travel with the branch

- Feature: FEAT-009
- Status: done (2026-12-22)
- Type: feature
- Estimate: S
- Risk: low
- Depends On: none
- Files Likely Affected: `src/flight/index.ts` (`SessionHandoffPacket`, `createSessionHandoff`, `getSessionHandoff`), the `handoff` command in `src/cli/app.ts`, `test/flight-handoff.test.mjs`.

## Acceptance Criteria

- `gw handoff` can write the packet to a committed path or print it as Markdown for a PR description.
- The packet stores the starting commit (`git rev-parse HEAD`) and the commit each verification receipt ran on.
- In a fresh clone at a different commit, loading the packet marks those checks stale; at the same commit they show as recorded.
- A schemaVersion 1 packet in `.graphward/flight/session-handoff.json` still loads unchanged.

## Definition of Ready

- [ ] Parent feature approved.

## Definition of Done

- [x] Fresh-clone round trip covered in `test/portable-handoff.test.mjs`.
- [x] README, CHANGELOG and the handoff workflow updated.

## Outcome

- `src/flight/portable.ts`: `handoff create --out|--markdown`, `handoff load`, `handoff get <file>`. Beyond the criteria, the packet carries the uncommitted changes as a patch, and SessionStart tells the next agent about a loaded one.
- "Stale at a different commit" is decided by file contents, not by commit id: committing the packet itself moves HEAD, so a comparison of ids would mark every check stale.
- Found on the way: the version 1 packet reported the oldest verdict as the last one and left out every file that is not source code.

## Implementation Command

```text
/graphward Implement TKT-025 (Make the session handoff travel with the branch) under FEAT-009. Let gw handoff write to a committed path or print Markdown for a PR, store the starting commit and each check's commit, show checks from another commit as stale, and keep schemaVersion 1 packets loading.
```
