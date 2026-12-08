# TKT-029 · Spec reminder for shell edits wrapped in other commands

- Feature: FEAT-013
- Status: done (2026-12-08)
- Type: bug
- Estimate: S
- Risk: low
- Depends On: TKT-028
- Files Likely Affected: `src/hooks/index.ts`, `test/lazy-scope.test.mjs`, `test/spec-session.test.mjs`.

## Problem

In round 6 of the spec benchmark (s7), the GraphWard agent was routed to the spec lane, skipped `spec_session` and edited `src/config/index.ts` with a python heredoc. The spec reminder for shell edits (26a09e5) never fired, because the heredoc was followed by `cat package.json | grep …; ls test`. The strict detectors (`inPlaceEditTargets`, `scriptWriteTargets`) refuse any command they cannot fully account for.

## Acceptance Criteria

- The reminder fires for a source write wrapped in read-only commands before it or build and test commands after it.
- The task gate keeps the strict detectors.
- Read-only commands, `2>&1`, `> /dev/null` and quoted `>` do not count as writes.
- No approval gate: the reminder is a note, once per request.

## Definition of Done

- [x] `likelyShellWriteTargets` in `src/hooks/index.ts`, used only by the spec reminder.
- [x] Both s7 commands are detected; tests in `test/lazy-scope.test.mjs` and `test/spec-session.test.mjs`.
