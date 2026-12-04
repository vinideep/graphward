# Plan: accurate specs and tickets through grounded questioning

Status: implemented 2026-12-04 (Phases 1–6). See "Implementation status" at the end.

## Why this matters

GraphWard's clearest win in the 2026-12 benchmark was the vague request (t9). Plain Claude Code guessed, over-built, and failed it on every model. GraphWard asked first and passed it in every Sonnet and Haiku run. The same ask-first idea, applied properly to specs and tickets, is where GraphWard can be most accurate. It already holds the facts that question-asking tools lack: the code graph, retrieval, the tests linked to each file, and the knowledge base.

## What the current tools do (December 2026)

| Tool | What it does that matters here |
|---|---|
| Matt Pocock's `grilling` (behind `grill-me` and `grill-with-docs`) | Builds a decision tree and works through it in rounds. Each round asks only the questions whose prerequisites are settled. Every question carries a recommended answer, worded so "yes" accepts it. Facts the agent can look up go to a subagent, never to the user. It stops only when every branch is resolved and nothing is silently assumed. |
| Pocock `domain-modeling` | Keeps `GLOSSARY.md` and ADRs up to date during the interview. Challenges terms that conflict with the glossary and checks what the user claims against the code. Offers an ADR only for decisions that are hard to reverse, surprising, and real trade-offs. |
| Pocock `to-spec` / `to-tickets` | The spec has a problem statement, solution, user stories, implementation decisions (no file paths), test decisions and out-of-scope. Tickets are tracer-bullet vertical slices, each sized for one fresh context and each listing what blocks it. The user is asked about granularity before tickets are published. |
| GitHub Spec Kit 1.0 | Commands run in order: specify → **clarify** → plan → **checklist** → tasks → **analyze**. `clarify` questions the spec against a coverage taxonomy. `checklist` is "unit tests for English" (completeness, clarity, consistency). `analyze` checks that spec, plan and tasks agree before implementation. |
| Kiro | Requirements are written in EARS form ("WHEN <event>, the system SHALL <response>"). Because each requirement is a logical statement, tests can be generated from it. Files: `requirements.md`, `design.md`, `tasks.md`, plus persistent "steering" files. |
| BMAD | Separate analyst, PM and architect roles produce the PRD and architecture through elicitation. The PRD is then split into self-contained stories. |
| Taskmaster | Scores each task's complexity from 1 to 10, expands complex tasks into subtasks, and validates dependencies (no cycles, no missing tasks). |

## What GraphWard has today, and where it falls short

GraphWard already ships most of these ideas, but only as prose:

- **Prompts:** `grill-me`, `scope-requirement`, `decompose-backlog` and `deliver-backlog`.
- **Skills:** `socratic-stress-tester`, `socratic-clarification-gate`, `requirement-scoper`, `question-file-engine`, `backlog-decomposition-engine` and `issue-tracker-sync-engine`.
- **Agent:** `product-analyst`.
- **Tools:** `assess_prompt_clarity` and `freeze_clarified_requirements`.

The gaps:

1. **No single interview method.** Ten documents describe questioning, and they disagree. One says ask 2–4 questions, another 3–5, another up to 8. Only some say to look facts up first or to give a recommended answer. Nothing keeps track of which decisions are open and which are settled.
2. **Clarity checks are keyword matching.** `assessPromptClarity` ([clarification.ts](../../src/aidlc/clarification.ts)) matches words like "auth" or "cache" and returns canned multiple-choice options. Those options ignore what the repository already does. The score is 100 minus 25 per keyword hit, which measures nothing about real ambiguity.
3. **Requests get the wrong label.** `requestIntent` ([catalog.ts](../../src/routing/catalog.ts)) looks mainly at the first verb. In this session the request for this plan was labelled "concrete feature, make the change directly", and "Yes, investigate" was labelled a refactor.
4. **Questions don't cite the code.** The graph knows each file's importers, the tests linked to it, and the patterns the codebase uses. None of that is used to answer questions or to write the recommended answer.
5. **Settled requirements are plain text.** `freeze_clarified_requirements` writes prose, so nothing links a requirement to a ticket, a ticket to a test, or a test back to the requirement.
6. **Nothing measures question quality.** The benchmark has one vague-request task. No metric counts questions the code could have answered, or requirements that were missed.

## Design principles

1. **Look it up before asking.** If the graph, the retrieval index, the knowledge base, git history or the tests can answer a question, answer it and record the evidence. Ask the user only about decisions. GraphWard can do this better than any of the tools above, because the facts are already indexed.
2. **Every question gives its evidence and a recommended answer.** For example: "`src/upload` already rate-limits per IP at 5/hour (`lib/upload-security.ts:26`). Use the same limit for the new endpoint? (recommended)"
3. **The interview is an explicit decision tree.** Questions have prerequisites. Each round asks the open questions whose prerequisites are settled, up to four per `AskUserQuestion` call. The session ends when nothing is open, and "not applicable" or "deferred" each need a reason.
4. **Shared vocabulary.** Domain terms go in a glossary, seeded from the code's own identifiers. A term that conflicts with the glossary or with the code becomes a question.
5. **Requirements must be testable.** Acceptance criteria use EARS form. Each one gets an ID that tickets and tests refer to.
6. **Check consistency against the code, not only against other documents.** Spec Kit's `analyze` compares the spec with the plan and tasks. GraphWard can also check that named symbols exist, that every affected consumer is covered by a ticket, and that no two parallel tickets edit the same files.

## Decisions (2026-12-04)

| Question | Decision |
|---|---|
| Pacing | Rounds of up to 4 questions (the `AskUserQuestion` limit). Each round asks every open question whose prerequisites are settled, each with a recommended answer. |
| Automatic trigger | New features and vague requests get a full session. Clear bug fixes and chores get zero or one question. `/grill-me` can always be run by hand. |
| Stop rule | Stop at full coverage: every category resolved, or marked not applicable with a reason. Then show a one-screen summary of decisions and assumptions for a final yes. |
| Storage | `docs/specs/<slug>/` (`spec.md`, decisions, tickets), committed with the code and reviewed in PRs. Phase 1–4 paths below that mention `.graphward/specs/` move here. |

Phase 5 (routing) was done first: planning and research requests are no longer routed to "make the change", and "yes, do that" follow-ups no longer go to the clarify lane.

## Plan

### Phase 1: one grilling engine, owned by code (the foundation)

- **Decision tree file:** `.graphward/specs/<slug>/decisions.json`. Each node holds its question, prerequisites, status (`open` / `answered` / `resolved-from-repo` / `n/a` / `deferred`), evidence (`file:line`, or a graph fact), recommended answer, the answer, and who answered (`user` or `repo`).
- **MCP tool `spec_session` with four actions:**
  - `start`: seed the tree from the request and the coverage taxonomy (Phase 2).
  - `frontier`: return the next questions to ask, after first trying to resolve each one from the repo.
  - `answer`: record answers, which may open follow-up questions.
  - `status`: show coverage.
- **Asking the user:** the agent shows the frontier with the host's question tool (`AskUserQuestion` in Claude Code, `ask_question` in Antigravity), recommended option first.
- **Fewer documents:** collapse the ten into three thin prompts on top of the engine:
  - `grill-me`: stress-test a plan.
  - `scope-requirement`: interview, then write a spec.
  - `decompose-backlog`: turn a spec into tickets.

  Delete the canned keyword patterns in `assessPromptClarity`.
- **Done when:** a vague request runs through one engine, asks no question the repo can answer, and leaves a decision file showing every node's status.

### Phase 2: a coverage taxonomy, plus questions found from the graph

- **Taxonomy:** use Spec Kit's categories with GraphWard's own added:
  - functional scope and non-goals
  - actors and permissions
  - data model and migrations
  - API contract and compatibility
  - user experience and flow
  - failure modes and limits
  - non-functional needs
  - integrations
  - observability
  - rollout and rollback
  - terminology
  - completion signal

  Coverage is the share of categories that are resolved or marked not applicable with a reason. This replaces the keyword score.
- **Questions found from the graph,** which are what generic interview tools cannot do:
  - **Blast radius:** files that import the code being changed lead to "May `X`'s callers see a behaviour change?", with the callers listed.
  - **Conflicting conventions:** if two patterns coexist (two validation styles, two error formats), ask which one to follow and show where each is used.
  - **Untested paths:** changed code with no linked tests leads to "Add tests here or accept the risk?"
  - **Glossary conflicts:** a request term that matches different identifiers in the code leads to "Do you mean `Order` (DB model) or `OrderDraft` (UI)?"
- **Done when:** on three real repos (this one, `onwo-2025`, one Python repo), coverage-driven questions find gaps that hand-written test requirements list. No more than 1 question in 10 could have been answered from the repo.

### Phase 3: a testable spec and an `analyze` check

- **Spec file:** `.graphward/specs/<slug>/spec.md` with problem, decisions (with evidence and who decided), glossary changes, EARS acceptance criteria (`REQ-001…`), out of scope, and test seams.
- **MCP tool `spec_check`, the checklist plus analyze step:**
  - every requirement is in EARS form and testable
  - no "TBD", and no vague words without a measure ("fast", "secure", "user-friendly")
  - every symbol and path the spec names exists in the graph
  - every affected consumer is covered by a requirement or marked out of scope
  - every decision in the decision file appears in the spec

  The check fails with a list of problems; it never fixes them quietly.
- **ADRs:** offered only for decisions that are hard to reverse, surprising, and real trade-offs. They are written to the knowledge base and linked from the spec.

### Phase 4: tickets with traceability

- **Slicing:** tracer-bullet vertical slices, each sized for one agent context, with preparatory refactors first.
- **Each ticket carries:**
  - the requirement IDs it covers
  - files it is likely to touch (from the graph)
  - tests likely to cover it (from the existing affected-test selection)
  - what blocks it
  - a complexity score (from fan-in, number of files, and test gaps)
  - a parallel-safe flag (no blocking link and no file overlap with other open tickets)
- **Checks:** a traceability matrix (requirement → tickets → tests) checked by `spec_check`. Every requirement must map to at least one ticket and one test.
- **Delivery:** when a ticket is delivered, the Stop hook already runs the affected tests. It also reports which of the ticket's requirements now have passing tests.
- **Issue trackers:** sync to GitHub with `gh`, keeping the local files as the source of truth (as `issue-tracker-sync-engine` already intends).

### Phase 5: fix request routing (small, and worth doing first)

- **Planning and research requests:** treat "build a plan", "investigate", "check … and let me know" and similar as planning or research requests, even when they also contain words like "build" or "make".
- **Short follow-ups:** a one-line reply such as "Yes, investigate" continues the previous request and should not be classified on its own.
- **Regression tests:** add this session's real prompts as tests.

### Phase 6: measure it

- **Benchmark tasks:** add 6–8 spec tasks to the A/B benchmark. Each task has a hidden brief of 8–12 true requirements.
- **Simulated user:** a second model answers only what the hidden brief says. It says "you can find that in the code" when the code holds the answer.
- **Metrics:**
  - requirements captured (out of the hidden ones)
  - questions asked, and how many the code could have answered
  - rounds taken
  - whether the final implementation passes hidden acceptance tests
  - tokens and wall time

  Compare plain Claude Code, Claude Code with Pocock's `grilling`, and GraphWard.
- **Targets:**
  - capture at least 90% of hidden requirements
  - ask at most 1 code-answerable question per session
  - pass more of the hidden acceptance tests than both other setups
  - spend no more tokens in total than they do (more questions should mean less rework)

## Order and rough size

| Order | Phase | Size | Why this order |
|---|---|---|---|
| 1 | Phase 5, routing | small (1 day) | Cheap, and it currently misroutes exactly these requests |
| 2 | Phase 1, grilling engine | medium (3–4 days) | Everything else builds on the decision tree |
| 3 | Phase 6, measurement harness | medium (2–3 days) | Measure before tuning Phases 2–4 |
| 4 | Phase 2, coverage and graph questions | medium (3 days) | The accuracy gain unique to GraphWard |
| 5 | Phase 3, spec and `spec_check` | medium (3 days) | Makes requirements testable |
| 6 | Phase 4, tickets with traceability | medium (3–4 days) | Links requirements to tickets, tests and the Stop hook |

## Risks

- **Too many questions annoy users.** Mitigations:
  - Look up before asking.
  - Recommend an answer so "yes" settles most questions.
  - Proportional depth: a clear bug fix gets zero or one question; a new feature gets the full tree.
  - The existing `promptTriage` lanes stay in charge of which mode runs.
- **Host differences.** `AskUserQuestion` allows up to 4 questions per call and only runs in the main conversation, not in subagents. Other hosts have different tools. The engine returns plain data, and the prompt for each host turns it into that host's question tool.
- **Keeping it lean.** This must not bring back the task gate that was removed. The interview is opt-in for features, or triggered by a vague request, and it never blocks edits.

## Sources

- [mattpocock/skills README](https://raw.githubusercontent.com/mattpocock/skills/main/README.md), [Claude plugin listing](https://claude.com/plugins/mattpocock-skills)
- [Spec Kit quick start](https://github.github.io/spec-kit/quickstart.html), [Agentic SDD reference](https://github.github.com/spec-kit/reference/agentic-sdd.html)
- [Kiro feature specs](https://kiro.dev/docs/specs/feature-specs/), [Kiro: from chat to specs](https://kiro.dev/blog/from-chat-to-specs-deep-dive/)
- [BMAD method concepts](https://www.mintlify.com/bmad-code-org/BMAD-METHOD/concepts)
- [Taskmaster README](https://app.unpkg.com/task-master-ai@0.20.0/files/README-task-master.md)
- [AskUserQuestion for spec-based development](https://www.atcyrus.com/stories/claude-code-ask-user-question-tool-guide)

## Implementation status (2026-12-04)

| Phase | Status |
|---|---|
| 5, routing | Done. Plan and research requests and follow-ups are routed correctly. New surfaces with no described behaviour, and "I'd like…" wishes, go to the spec lane. |
| 1, grilling engine | Done: `spec_session` (start, add, resolve, answer, skip, next, confirm), `docs/specs/<slug>/decisions.json` and `.md`. Answers must match what the user said (AskUserQuestion responses or quoted messages, recorded by the hooks). Not done: deleting the overlapping question skills and the keyword patterns in `assessPromptClarity`. |
| 2, coverage and graph questions | Done: 11 coverage categories, plus grounding on `start` and `ground` (importers and covering tests as facts; blast-radius, untested-code and glossary-conflict suggestions). Contract questions for new commands: output and `--json` shape, bad-input exit codes, ID reuse, partial failure, list order and limit. Not done: detecting two conventions side by side. |
| 3, spec and check | Done: `check` (EARS, vague words, TBD, decisions reflected, `file:line` citations, unmentioned consumers, required sections). Not done: offering ADRs. |
| 4, tickets | Done: `tickets` (requirement ids, blocking links, likely files and tests from the graph, complexity, order, parallel-safe flag, traceability matrix checked by `check`). Not done: Stop reporting which requirements have passing tests, and GitHub issue sync. |
| 6, measurement | Done: `benchmark/spec-2026-12/` with a simulated user, hidden briefs and hidden acceptance tests (6 scenarios, 3 of them held out, `selfcheck`). Held out, plain Claude Code 36% of hidden tests passed; GraphWard 74% in round 2 and 97% in round 3, once asking without a session was sent back once and the spec note carried the contract questions (sessions used in 12 of 12 runs, cost −5% vs plain; `REPORT.md`). On real requests from jrnl (s7–s9, round 4) GraphWard did not help: 44% vs 56%, because triage read two of three as questions and the send-back was retried past. Not done: the grilling-skill arm, which needs a local copy of that skill. |
