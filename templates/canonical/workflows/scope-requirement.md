---
name: scope-requirement
description: Scope a requirement through a grounded question session (facts from the code, decisions from the user) and write a testable spec, without modifying product code.
---

# Scope Requirement

Turn a request into a spec the user has confirmed. Use the `spec_session` MCP tool; it keeps the decision tree under `docs/specs/<slug>/` and returns the next step after every call.

The `requirement-scoper` skill covers what to look for in each area; `question-file-engine` is the fallback when the `spec_session` tool is unavailable.

## Pipeline

1. **Start.** Call `spec_session` with `action: "start"` and the request verbatim. If a session with that slug exists, it resumes. A new session comes with `grounding` from the code graph: facts to use instead of asking, and suggested questions to add where they apply (`action: "ground"` with a `query` looks up a sub-feature).
2. **Explore first.** Use `get_engineering_context`, `who_calls`, `find_symbol` and file reads to learn what the code already does: existing patterns, limits, validation and error styles, callers of anything that will change, and tests.
3. **Propose questions** with `action: "add"`, area by area (scope, actors, behaviour, data, interfaces, failure, quality, integrations, operations, terminology, done):
   - `kind: "fact"` for anything the code answers. Resolve it yourself with `action: "resolve"` and `file:line` evidence. **Never ask the user a fact.**
   - `kind: "decision"` for real choices. Give 2–4 options, set `recommended` to what the code and conventions suggest, add a one-line `why`, and set `dependsOn` for follow-ups.
4. **Ask in rounds.** Call `action: "next"` and ask its `ask` questions in ONE call to your host's question tool (Claude Code: `AskUserQuestion`; Antigravity: `ask_question`), as returned. Record the full answers with `action: "answer"`, then add any follow-ups. Only the user answers: GraphWard matches each answer to the user's response, so for something they wrote in chat pass `quote` with their exact words. Never pick an option for them.
5. **Settle every area.** Use `action: "skip"` with a reason for areas that don't apply.
6. **Confirm.** When `next` returns `readyToConfirm`, show the `summary` and ask for a final yes. Then call `action: "confirm"`.
7. **Write the spec** to `docs/specs/<slug>/spec.md`:
   - **Problem**: what is wrong or missing, and for whom.
   - **Decisions**: link `decisions.md`; repeat only what a reader needs.
   - **Acceptance criteria**: numbered `REQ-001`…, each in EARS form ("WHEN <event>, the system SHALL <response>", or "The system SHALL …"), each testable.
   - **Out of scope**.
   - **Test seams**: where each requirement will be tested, preferring existing tests.
8. **Check it.** Call `action: "check"`. Fix every error it lists in the spec (or settle it in the session) and run it again until it passes. Never weaken a requirement just to pass.
9. **Record it.** Add a one-paragraph entry (goal, spec path, requirement count) to `.graphward/knowledge-base/19-requirements.md`.

## Completion Report

Finish with:
- The spec path and the number of requirements, and the `19-requirements.md` entry
- Decisions made by the user, and facts taken from the code
- The exact next command (`/graphward` with the spec path, or `/decompose-backlog` for large work)

**Contract**: This workflow does not modify product code.
