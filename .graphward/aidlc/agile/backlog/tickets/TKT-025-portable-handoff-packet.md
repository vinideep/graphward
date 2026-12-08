# TKT-025 · Make the session handoff travel with the branch

- Feature: FEAT-009
- Status: todo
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

- [ ] Fresh-clone round trip covered in `test/flight-handoff.test.mjs`.
- [ ] Affected intelligence and delivery history updated.

## Implementation Command

```text
/graphward Implement TKT-025 (Make the session handoff travel with the branch) under FEAT-009. Let gw handoff write to a committed path or print Markdown for a PR, store the starting commit and each check's commit, show checks from another commit as stale, and keep schemaVersion 1 packets loading.
```
