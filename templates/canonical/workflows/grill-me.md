---
name: grill-me
description: Stress-test a plan, proposal, or PRD through grounded questioning: facts come from the code, decisions are asked in rounds with a recommended answer, until every area is settled.
---

# Grill Me

Interview the user about a plan until nothing is left to assumption. Use the `spec_session` MCP tool; it keeps the decision tree under `docs/specs/<slug>/` and tells you what to do next after every call.

## Procedure

1. **Start.** Call `spec_session` with `action: "start"` and the plan or request verbatim. If a session with that slug exists, it resumes. A new session comes with `grounding` from the code graph: facts (who imports the code, which tests cover it) to use instead of asking, and suggested questions (blast radius, untested code, terms that name two things). Add the suggestions that apply.
2. **Explore before asking.** Read the plan, then the code it touches: `get_engineering_context`, `who_calls`, `find_symbol` and reading files. You are looking for what the code already decides.
3. **Propose candidate questions** with `action: "add"`, covering the areas the plan raises: scope, actors, behaviour, data, interfaces, failure, quality, integrations, operations, terminology, done. For each, consider edge cases, failure and rollback, blast radius (callers, API consumers), non-functional limits, and whether a simpler version gives most of the value.
   - `kind: "fact"` when the code can answer it. Answer it yourself and record it with `action: "resolve"` and `file:line` evidence. **Never ask the user a fact.**
   - `kind: "decision"` when only the user can answer. Give 2–4 concrete options, set `recommended` to the option the code and conventions point to, and give a one-line `why`. Use `dependsOn` when a question only makes sense after another is answered.
4. **Ask in rounds.** Call `action: "next"`. Ask its `ask` questions in ONE call to your host's question tool (Claude Code: `AskUserQuestion`; Antigravity: `ask_question`), exactly as returned, with the recommendation first. Record the user's full answer text with `action: "answer"`. Answers often open follow-ups; add them with `dependsOn`.
5. **Close areas that don't apply** with `action: "skip"` and a reason. Every area needs a settled question or a reason.
6. **Confirm.** When `next` returns `readyToConfirm`, show its `summary` and ask one final question: confirm, or change something. On yes, call `action: "confirm"`.
7. **Update the plan** with the decisions, citing `docs/specs/<slug>/decisions.md`.

## Completion Report

Finish with:
- The decisions, marked by who made them (you, or the code with its evidence)
- Areas marked not applicable, and why
- The next step (`/scope-requirement` to write the spec, or `/graphward` to build it)

**Contract**: This workflow does not modify product code.
