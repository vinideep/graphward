---
name: graphward
description: Implement an engineering request with impact analysis, tests, validation, and intelligence synchronization.
---

# GraphWard

Use the `graphward-skill` capability for the user's accompanying request. If the request starts with `feature` (`/graphward feature <request>`), the user wants this new feature specified before it is built: settle its behaviour with the `spec_session` tool (start → add → next → AskUserQuestion) before reading widely or editing, then build from the confirmed decisions. If the request starts with `audit` (`/graphward audit [area|all]`), audit existing code instead of changing it. When a "GraphWard audit scan" note is in context the scan has already run, so start from its findings; otherwise call the `audit` tool with action `scan` and the area (empty = files changed on this branch). Read the code of each finding; `dismiss` only findings without a question that the code shows are safe, with the reason and `cite` (file:line of the code that makes it safe). Findings with a question are the user's call: ask the `askNext` intent questions in one AskUserQuestion call with the options as given, and record each choice with `answer`; findings answered before for unchanged code are already left out. Then call `audit` with action `plan` (same area): it splits the routes on the checklist and the riskiest files into review tasks, each with a ready prompt and a model (review: mid tier, verify: strongest, search: cheapest; `gw.config.json` `audit.models` and `audit.parallel` change them). Start all tasks at once as subagents with each task's model (Claude Code: the Agent tool's `model`); on a host without subagents, do each task yourself in order. The tasks review every route (who may call it, on whose records, what it changes), mark it `reviewed`, and `record` problems the rules cannot see (wrong business rules, calculations, missing checks) with file, line and a concrete example (input, actual, expected); the audit is not done while a route is unreviewed. Subagents cannot ask the user, so ask the open questions they recorded in one AskUserQuestion call yourself. Then run `plan` with phase `verify`: those tasks write a test that fails because of each bug and run `prove`, or give the cite that shows it is safe. Then `plan` with phase `search` looks for repeats of each proven bug; record the real ones. Do not fix anything unless the user picks findings to fix; after a fix, run `prove` again. Finish with the findings by severity and the path `.graphward/findings/README.md`. For non-trivial work, use `aidlc-lifecycle-engine` inside this workflow to merge Agile delivery with AI-DLC durable state.

## Pipeline

1. **Discover current context** — Call `get_engineering_context` before direct exploration. Honor ContextPackV2 knowledge trust, GraphWard graph retrieval scope, current hashes, provider fallback, conflicts, unknowns, budget, and stop reason; load only the relevant persisted GraphWard slices it identifies.
2. **Task contract (only when `hooks.taskGate` is set in `.graphward/gw.config.json`)** — With no task gate (the default), skip this step: ask about material ambiguities, then implement. With a gate: discover repository facts; discuss every feature and clarify fixes proportionally. Reuse earlier answers. Call `propose_task_contract` with users, behavior, non-goals, acceptance criteria, scope, constraints and complete questions/answers. Obtain user confirmation of the current revision through the active host's real interaction. Prompt scores cannot authorize implementation. Call `prepare_task_context` with the task ID, inspect actual provider contribution, and resolve `get_task_readiness` blockers before edits. Required-provider failure blocks; reduced coverage needs a task-scoped decision.
3. **Establish Baseline** — After scope confirmation and before the first implementation edit, run `'/Users/vinithr/.nvm/versions/node/v22.16.0/bin/node' '/Users/vinithr/personal/AI/engineering-intelligence-OS/dist/cli/index.js' verify .` once for the starting state. Use `environmental-backpressure-engine` to resolve missing check commands and record any baseline failures separately from post-edit failures.
4. **Adaptive Pre-Flight Gauntlet** — If the request is classified as `architecture`, `security`, cross-cutting (`high`/`critical` risk), or has 3+ ambiguities, invoke `socratic-stress-tester` to stress-test edge cases and resolve trade-offs before writing the impact report.
5. **Select Delivery Mode** — Choose standard Agile, adversarial, TDD, design-first, or hypothesis debugging based on risk
6. **Write Impact Report** — Create `.graphward/reports/IMP-XXX-<summary>.md` before any code edit. Call `analyze_change_impact` to compute programmatic impact data for the report.
7. **Plan Agile + AI-DLC Work** — Update backlog, acceptance criteria, Definition of Ready, `.graphward/aidlc/execution-plan.md`, and call `update_aidlc_state` to transition the lifecycle
8. **Adaptive Interface Exploration** — If introducing new public APIs, exported types, schema models, or SDK contracts, invoke `interface-design-explorer` to benchmark contrasting interface options before coding.
9. **Implement** — Make requested changes. When in TDD mode or implementing critical business logic/state machines, execute strict Red-Green-Refactor slices via `vertical-tdd-engine`.
10. **Test** — Add or update tests proportional to risk. Use focused checks while editing and reserve full-suite runs for the baseline, final verification, or a separate run required by the project or delivery mode.
11. **Separate Safety Gates** — Collect applicable freshness, type, acceptance, dependency, ADR, and LLM prompt-injection evidence separately where final verification and the safety registry do not cover it. Run a gate before final verification when the project or delivery mode requires it.
12. **Validate** — Run `'/Users/vinithr/.nvm/versions/node/v22.16.0/bin/node' '/Users/vinithr/personal/AI/engineering-intelligence-OS/dist/cli/index.js' verify .` once against the finished source and check inputs. Reuse the result within this task while those inputs match. Rerun after a relevant change or to confirm a repair. This record is required by the Stop gate and CI. Report any failure explicitly.
13. **Sync Intelligence & Session Continuity** — Reuse this task's existing sync and validation results when their inputs match. Call `sync_engineering_knowledge` if a current sync result is missing and update only affected intelligence, graph artifacts, and AI-DLC artifacts. Call `validate_change` once if final validation has yet to run for the current inputs. Use its results for `env-vars`, `dead-exports`, `api-diff`, `migration-lint`, `api-snapshot`, `security-audit`, `rollback-readiness`, and `conventions`. Rerun individual gates when their inputs change, when confirming a repair, or when a separate check is required. Required unavailable gates block medium/high-risk completion. Record provider health and fallback, and use `session-handoff-engine` when pausing or approaching the context limit.
14. **Record Change** — Write `.graphward/changes/CHG-XXX-<summary>.md` referencing related reports and acceptance verification
15. **Review Gate** — For high-risk changes, run engineering-change review before completion

## Completion Report

Finish with:
- Code changes made (files, what changed)
- Tests run and results (pass/fail counts)
- Affected systems and services
- Synchronized intelligence artifacts
- Related reports (IMP-XXX, REV-XXX)
- Agile artifacts updated (backlog, stories, acceptance criteria, Definition of Done)
- Safety gates run (freshness, type, API, snapshots, migration, dependency, env, ADR, LLM, acceptance mapping, rollback)
- Unresolved risks or follow-ups
- AI-DLC breadcrumb (`AI-DLC: <phase> -> <stage> -> <status>`)


Read the active host capability profile under .graphward/providers/hosts/. Use its native question tool, or ask in the parent conversation. Subagents return unresolved questions to the parent. For every feature, discover repository facts, discuss requirements, confirm scope, prepare implementation context, then implement and validate. Prompt scores never authorize edits. Internal engines live in .graphward/engines. Preserve configured model and reasoning settings.
