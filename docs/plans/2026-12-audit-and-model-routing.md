# Plan: code audit (logic, business logic, security) and model routing

Status: proposed, 2026-12-05. Nothing here is built yet.

## Why

GraphWard prevents bugs in new work: spec questions before building, affected tests after. It does not find bugs that are already in the code:
- `review-engineering-change` reviews a diff, not existing code.
- The `security-audit` gate only checks that a security review file exists when sensitive files change. It does not look for vulnerabilities.

A tool people trust has to find real problems in existing code. It also has to ask before calling something a bug, because odd-looking logic is often on purpose or relied on by another system.

## Decisions (settled with the user)

| Question | Decision |
|---|---|
| What one audit run covers | The area the user names (`/graphward audit src/billing`), or the changed files if none is named. The graph ranks what to look at first, within a token budget. The whole repository is an explicit `audit all`, done area by area. |
| Where answers are kept | A findings log committed to git, in `.graphward/findings/`. Each finding records its evidence, an example, the user's answer and its fix status. A finding answered "intended" is not raised again while that code is unchanged. The whole team shares the answers. |
| Models by role | The top model (Opus) analyses and makes decisions. The middle model (Sonnet) writes code and fixes. The small model (Haiku) searches, runs tests and reads logs. Configurable in `gw.config.json`. Hosts that cannot set a model per agent use the main model. |
| After a finding is confirmed as a bug | GraphWard suggests a fix and a failing test. The user picks which findings to fix, then the coding model applies them and the affected tests run. |

## Part A: `/graphward audit`

### What the user sees

```
/graphward audit src/billing
```

1. **Scan.** GraphWard ranks the code in the area and analyses the top units.
2. **Questions.** Findings it is unsure about come back as questions, a few at a time, each with a concrete example:
   > `applyDiscount` (src/billing/discount.ts:42) lets a 100% coupon stack with a loyalty discount, so the total goes to -$5.00 for a $20 order with coupon FREE100 and 25% loyalty.
   > Is this on purpose? **Bug, fix it** / **Intended** (say why) / **Another system relies on it** (name it)
3. **Report.** Findings are grouped by severity. Each has its evidence (file:line), its example (input → actual → expected), a suggested fix, and whether a failing test confirmed it.
4. **Fix.** The user picks findings. For each one, a failing test is written first, then the fix, then the affected tests run.

`/graphward audit` without an area audits the files changed on the branch. `/graphward audit all` audits the repository one area at a time, highest risk first.

### How it finds issues

Four layers. The cheap ones run first, so the expensive model only reads code worth reading.

**1. Ranking (graph only, no model, no tokens).** Each function or handler in the area gets a score from:
- entry points: CLI commands, HTTP routes, message handlers, exported API;
- callers: many callers means a large blast radius;
- tests: no covering test;
- sensitivity: auth, payments, secrets, permissions, migrations (the same classifier as `SENSITIVE_SCOPE`);
- churn and complexity from git history and the graph.

The top N units (default 15) go on to the next layers.

**2. Deterministic checks (no model).** Rules that cost nothing and are rarely wrong:
- **Security sinks:**
  - user input reaching `eval`, a shell command, raw SQL or a file path without a visible check;
  - hard-coded secrets;
  - weak cryptography;
  - missing `await` on authorization checks.
- **Error handling:** empty `catch` blocks, errors that are logged and swallowed, a promise that is not awaited on a write path.
- **Value clashes:** the exit-code and flag checks from `proposedValueClashes`, extended to status codes and enum values used in two meanings.
- **Peer inconsistency (the strongest business-logic signal).** A route, handler or command that skips something its siblings all do: an auth check, input validation, an audit-log write, a transaction, a rounding rule. The graph knows the siblings (same folder, same router, same base class). Business-logic bugs are often one place that differs from the rest.

**3. Model analysis (Opus).** For each ranked unit, the analysis agent reads:
- the code;
- its callers and tests (graph);
- similar code elsewhere (CCE search);
- the project's recorded business rules and earlier findings answers.

It returns findings in a fixed schema: category (logic / business / security), severity, confidence, evidence, a concrete example, the suggested fix, and an `intentQuestion` when it cannot tell whether the behaviour is on purpose. It is told to report nothing rather than guess. Every finding must cite a line and give an example input.

**4. Confirmation (Sonnet or Haiku).** For a logic or business finding, a small agent writes a test that should fail if the finding is real, and runs it.
- **Confirmed by test:** shown first.
- **Suspected:** the test passed or could not be written. Shown lower, and labelled so.

This is what separates a trustworthy report from a list of guesses.

### Questions about intent and external use

A finding becomes a question instead of a verdict when:
- the analysis agent sets `intentQuestion`;
- the code is exported, public API, or a route with no internal caller, so another system may rely on it. The graph shows "no caller in this repository", and the question names that;
- the finding contradicts a recorded business rule, or another part of the code does the same thing on purpose.

The questions go through the spec-session machinery: one `AskUserQuestion` call per round, answers checked against what the user actually said, and the agent never answers for the user. The options are always **Bug, fix it** / **Intended** (with the reason) / **Another system relies on it** (named) / **Not sure, keep it open**.

### The findings log

`.graphward/findings/` is committed:
- `findings.json` is the index. Each entry has an id (`FND-0001`), a fingerprint, its category, severity, status, evidence, example, suggested fix, the answer and who gave it, and dates.
- `FND-0001-<slug>.md` is a readable page for each finding that has an answer or a fix.

The status is one of: `open`, `confirmed`, `intended`, `external`, `fixed` or `wontfix`.

The fingerprint is the rule, the symbol and a hash of the unit's code:
- An `intended` or `external` answer suppresses the finding until that code changes. Then it is asked again, with the earlier answer shown.
- A `fixed` finding links the commit and the test that proves it.

`intended` and `external` answers also become business rules in the project knowledge. That is how the next audit, and the spec sessions for new features, learn them.

### Surfaces

| Surface | What it does |
|---|---|
| `/graphward audit [area\|all]` | The full flow above, inside the existing `graphward` command (no new listed command, like `/graphward feature`). |
| MCP `audit` tool | `start` (ranking and deterministic checks, returns the units to analyse), `record` (a finding from the analysis agent, validated against the schema and the file), `next` (the next round of questions), `answer`, `fix`, `list`. Modelled on `spec_session`. |
| `graphward audit <path> --json` | Ranking and deterministic checks only, with no model. Usable in CI and fails on new high-severity findings. |
| Stop hook | Unchanged. A fix from a finding runs the affected tests like any other edit. |

### Token budget

- Ranking and deterministic checks cost no tokens.
- Opus reads only the top N units, each with a compact context pack (code, callers' signatures, test names), not whole files.
- Confirmation tests run on the small model.
- Default cap: 15 units per run. `audit all` asks before starting an area when more than one area is left.
- Answered findings are not analysed again while their code is unchanged.

## Part B: model routing

### How it works in Claude Code

GraphWard cannot change the model of the main session; the user picks that. It can hand steps to subagents with a fixed model. Claude Code subagents in `.claude/agents/*.md` take `model: opus | sonnet | haiku | inherit`. GraphWard installs three:

| Agent | Model | Used for |
|---|---|---|
| `graphward-analyst` | opus | audit analysis, spec decisions on large features, impact on high-risk changes |
| `graphward-builder` | sonnet | implementing a confirmed spec, applying confirmed fixes |
| `graphward-scout` | haiku | finding files, running tests and reading their output, writing confirmation tests |

The tiers live in `gw.config.json` as `"models": { "analyse": "opus", "build": "sonnet", "scout": "haiku" }`, and setup writes them into the agent files. `"inherit"` for any tier turns that split off.

**Cost honesty.** Subagents start without the conversation, so each one costs a fresh context.
- Routing saves tokens when the main session runs on Opus and large coding or test-reading work moves to Sonnet or Haiku.
- It costs more when the main session is already on Sonnet and analysis moves up to Opus. That is the point: better findings.

GraphWard passes each subagent a compact context pack instead of letting it search, and Phase 0 measures the net effect before routing becomes the default.

### Other hosts

Per-agent model support differs by host and changes often, so each row is verified against the host's current docs before it is built.

| Host | Planned mechanism | To verify |
|---|---|---|
| Claude Code | `.claude/agents/*.md` with `model:` | known to work |
| Codex | `.codex/agents/*.toml` with `model` and `model_reasoning_effort` | field names in the current Codex docs |
| GitHub Copilot (VS Code) | `.github/agents/*.agent.md` with `model:` | which surfaces honour it |
| Gemini CLI | `.gemini/agents/*.md` subagents with `model:` | whether subagents are still experimental |
| Cursor | `.cursor/agents/*.md` subagents, if they take a model | whether a model field exists |
| Antigravity / Antigravity CLI | `.agents/agents/<name>/agent.md` | whether a model can be set per agent |
| Roo Code | custom modes tied to API profiles | whether a mode can select a model from a file |
| Cline, Command Code, generic | none known | fall back to the main model; the audit still works |

Where a host cannot route, the audit and spec flows work the same on the main model. The routing only changes cost.

## Bugs found while planning (fix first)

1. **The send-back cuts the agent's options short.** "Opus analyse, Sonnet code, Haiku search (Recommended)" reached the agent as "Opus analyse, Sonnet code, Haiku". Two causes:
   - `askQuestions` in `src/spec/session.ts` keeps the first 5 words of every label, which suits the session's own long option sentences but not an agent's short labels;
   - `startSessionForAsk` drops each option's description.

   The fix is to keep an agent's labels and descriptions as given.
2. **The send-back names a tool the agent may not have.** In a session whose GraphWard MCP server predates `spec_session`, the hook still said to record answers with `spec_session`. The hook should send back only when the running server lists that tool, and otherwise let the question through.

## Phases

Each phase ends with its targeted tests. Benchmark runs are kept to the minimum (one run per cell, more only if the result is unclear).

| Phase | Work | Done when |
|---|---|---|
| 0 | Fix the two bugs above. Build a seeded-bug benchmark: two projects, about 10 planted bugs (logic, business, security) and 2 deliberate quirks that should produce intent questions, not bug reports. | The benchmark runs plain Claude Code once per project and records recall, false positives and cost. |
| 1 | Findings log, fingerprints, the `audit` MCP tool (`start`, `record`, `list`), ranking, and the deterministic checks including peer inconsistency. `graphward audit --json` for CI. | Deterministic checks find their planted bugs with no model. Unit tests per rule. |
| 2 | Model analysis and confirmation tests in Claude Code. Intent and external-use questions through the spec session. Answers suppress repeats and become business rules. | On the seeded benchmark, GraphWard finds more planted bugs than plain Claude Code asked to review the same area, with fewer false positives, and asks about both quirks instead of reporting them. |
| 3 | Model routing in Claude Code: the three agents, the `models` config, context packs for subagents. | The benchmark shows the cost with routing against without, and no drop in findings. |
| 4 | Fix flow: pick findings, failing test first, apply, mark fixed with the commit. | A confirmed planted bug is fixed end to end, and its finding shows `fixed`. |
| 5 | Other hosts: the audit flow through each host's `graphward` command, and routing where the verified mechanism exists. | Adapter tests per host. One audit run on Codex. |

## Risks

- **False positives destroy trust faster than misses.** Hence the confirmation tests, the "report nothing rather than guess" instruction, and the suspected/confirmed split. Phase 2's bar includes false positives, not only recall.
- **Opus cost on large areas.** It is capped by ranking and the unit limit, and every run reports what it spent.
- **Host drift.** Per-agent model fields change between host versions, so each one is checked against current docs at build time.
