# TKT-035 · Send a spec-lane turn built without questions back once at Stop

- Feature: FEAT-014
- Status: done (2026-12-14)
- Type: improvement
- Estimate: S
- Risk: medium (a new Stop block; one per prompt, never an approval)
- Depends On: TKT-034
- Files Likely Affected: `src/hooks/index.ts`, `test/spec-session.test.mjs`.

## Acceptance Criteria

- When a prompt triaged as spec or clarify ends with a source edit (Edit/Write or a shell write) but no AskUserQuestion and no spec session, Stop blocks once and sends the agent back to ask, with a started session's round and the quoted-output rule.
- A second Stop goes through. A new prompt is judged afresh. No send-back when the agent asked, edited nothing, or the prompt was not in the spec or clarify lane.
- The existing Stop, verification and triage tests still pass.

## Result

- `77bccdc`. 138 tests pass across spec-session, triage, spec-check and the Stop-hook files.
- s16, GraphWard, n=2: 0.50 → 0.75 in both runs. Each was sent back once and then asked; the wording requirement now passes; only the code-answerable `Error:` on stderr is missed, as in plain + ask. Cost $0.22 against $0.15 before.
