# TKT-034 · Quote every new output line before the final yes (spec round 9)

- Feature: FEAT-014
- Status: done (2026-12-14); the rule shipped but is not yet shown to help
- Type: improvement + measurement
- Estimate: S
- Risk: low
- Depends On: TKT-033
- Files Likely Affected: `src/spec/session.ts`, `src/aidlc/triage.ts`, `test/spec-session.test.mjs`, `benchmark/spec-2026-12/scenarios.mjs`, `benchmark/spec-2026-12/REPORT.md`.

## Acceptance Criteria

- Before the final yes, the spec session tells the agent to quote the exact text of every new or changed output line and ask the user to correct the wording.
- Fresh real requests that settle exact output text, chosen after the rule was written; hidden tests fail on the base and pass on a prototype.
- GraphWard against plain + ask, at least one run per cell.

## Result

- The rule shipped in `cc378fa`, with s15 (jrnl#1454) and s16 (cli/cli#11903) in `fb7bddf`.
- Round 9, n=2: plain + ask 87.5%, GraphWard 35%. GraphWard asked no questions, so the rule never ran.
  - s15 routed to the answer lane ("Report the number of …").
  - In s16 the agent ignored the spec lane and the first-edit note, editing through `python3` in Bash, and used the request's proposed message.
- Follow-up: decide whether the spec lane should send the agent back once at Stop when a spec-lane request was built without questions.
