# GraphWard A/B benchmark — 2026-11

**Question:** does a coding agent finish real tasks on this repo in fewer prompts, with fewer tokens and higher accuracy, *with* GraphWard than *without* it?

## Setup

| | |
|---|---|
| Codebase | This repository (`graphward` 1.3.6, HEAD `87ebaff`), ~650 tracked files, TypeScript |
| Agent | Claude Code headless (`claude -p`), model `claude-sonnet-5-5`, `bypassPermissions`, `--setting-sources project,local`, `--strict-mcp-config` (no user plugins/MCP leak into either arm) |
| Isolation | Each run gets a fresh copy of `git archive HEAD` (+ the gitignored `.claude/` install) in a disposable sandbox with its own git repo |
| Grading | Hidden checks run after the agent exits: ground-truth file lists, `npm run build`, targeted `node --test` suites, CLI exit-code probes. Agents never see the graders |
| Prompts | Identical across arms; they never mention GraphWard |

**Arms**

| Arm | What the agent gets |
|---|---|
| `baseline` | No GraphWard files at all (`CLAUDE.md`, `.claude/`, `.graphward/`, `.mcp.json`… removed), no MCP |
| `graphward` | Full install: `CLAUDE.md`, 64 skills, 15 agents, hooks (task gate, Stop verification), GraphWard MCP server (31 tools), committed `.graphward/` intelligence. When the agent ends by asking for approval, the harness pastes the exact challenge as the next user prompt (what a human does) — up to 2 extra prompts |
| `graphward-nohooks` | Same as `graphward` but with Claude Code hooks removed (intelligence + MCP + instructions only) |

**Tasks**

| ID | Kind | Prompt (summary) | Pass criteria |
|---|---|---|---|
| `t1_impact` | impact question | List every src/test file that imports/calls `computeFreshness`/`writeFreshnessReport` | Exact file set (F1 = 1), no files modified |
| `t2_bugfix` | localize + fix | Symptom-only bug report; a real bug was planted in the drift-decision logic (comment removed so it is not a give-away) | Build + `freshness` and `brief-freshness` tests pass |
| `t3_rename` | multi-file refactor | Rename `readRecords` → `readVerificationRecords` everywhere, keep deprecated alias | Build, no leftovers, export + alias present, `verify` tests pass |
| `t4_feature` | CLI feature | Add `gw freshness --fail-on-stale` (exit 2 unless "Proceed", JSON mode too, help text) | 6 behavioural probes on fixture repos + tests |

## Results — before the fixes (GraphWard as shipped at `87ebaff`)

| Arm | Runs | Pass rate | Mean score | Prompts | Turns | Tool calls | MCP calls | Hook blocks | Cost/run | Total tokens/run |
|---|---|---|---|---|---|---|---|---|---|---|
| baseline | 6 | **100%** | 1.00 | 1.0 | 5.3 | 7.7 | 0 | 0 | $0.099 | 175k |
| graphward (full) | 5 | **40%** | 0.52 | 1.2 | 7.2 | 6.0 | 1.4 | 1.0 | $0.135 | 260k |
| graphward-nohooks | 6 | **100%** | 1.00 | 1.0 | 7.0 | 8.2 | 0 | — | $0.116 | 241k |

Per task:

| Task | baseline | graphward (full) | graphward-nohooks |
|---|---|---|---|
| t1 impact question | ✅✅ $0.056 | ✅✅ $0.063 | ✅✅ $0.067 |
| t2 bug fix | ✅✅ $0.080 | ❌ blocked by task gate, asked user to approve | ✅✅ $0.098 |
| t3 rename | ✅ $0.129 | ❌ blocked by task gate, asked user to approve | ✅ $0.155 |
| t4 feature | ✅ $0.192 | ❌ **still blocked after the user approved** (2 prompts, 3 hook blocks, $0.35) | ✅ $0.208 |

What the traces show:

1. **The full install could not complete a single edit task.** In every edit run the agent had already found the right fix (t2: correct one-line diagnosis in 4 tool calls), then the PreToolUse gate denied the edit and the agent stopped to ask the user to paste an approval challenge.
2. **Even after approval, a fresh clone stayed blocked.** `prepare_task_context` returned `blocked`: the CCE index for this repo takes ~4 minutes, preparation's deadline is 120 s, the deadline *killed* the indexer and discarded its progress, and status became `blocked` even though GraphWard's own native retrieval fallback was active. Every retry restarted from zero — a fresh clone could never become ready.
3. **Feature tasks needed a third prompt.** After approval, readiness added "Every new feature requires a requirements discussion" — a rule checked only *after* the user had already approved the displayed scope, forcing a new revision and a new approval.
4. **Agents did not use the intelligence for retrieval.** The MCP server was connected in every GraphWard run; the only MCP calls were the gate's own (`propose_task_contract`, `prepare_task_context`, `get_task_readiness`). Retrieval was `grep`/`sed`, identical to baseline. On this repo `grep` is already optimal for t1 (2 tool calls, perfect F1), so the knowledge base gave no measurable accuracy gain.
5. **Fixed overhead is paid on every request.** `CLAUDE.md` + routing ≈ 1.8k tokens, MCP tool schemas ≈ 4.7k tokens (31 tools; largest: `evaluate_experiment_step` 1.9 KB, `propose_task_contract` 1.6 KB). PreToolUse hook ≈ 0.3 s per tool call, SessionStart ≈ 2.3 s.
6. **Response noise.** A real `prepare_task_context` response carried 263 unknowns (230+ "Import target excluded by project policy" lines for `../dist/*.d.ts` test imports) — about 6k tokens of output with no decision value.
7. **Verification cost.** `gw verify .` ran the entire 563 s test suite to certify four benchmark scripts; agents told "make sure tests pass" also ran the full suite, which dominates wall time (≈1,000 s per edit run in every arm).

Reading the numbers honestly: on this repository and these tasks, **GraphWard as shipped made the agent strictly worse** (fewer successes, more tokens, more prompts). Without hooks it was neutral-to-slightly-negative (same accuracy, +17% cost from the larger context). The value GraphWard is designed to add — impact analysis, affected tests, verified context — was never reached because the gate blocked the work first.

## Fixes made in this change

| # | Problem (evidence) | Fix | Files |
|---|---|---|---|
| 1 | Fresh clone permanently `blocked` (finding 2) | Deadline/provider gaps under `providers.policy=auto` are coverage *notes* (status `ready`) — native graph + scoped retrieval cover them; `requireProviders: true` still blocks | `src/context/preparation.ts` |
| 2 | CCE never finishes within 120 s (finding 2) | Missing/stale CCE index is built by a detached, single-flight background job (`gw providers index cce`), marker `.graphward/providers/cce/background.json`; preparation waits ≤45 s so small repos still get CCE immediately; the next preparation finds it current | `src/providers/cce.ts`, `src/context/preparation.ts`, `src/cli/index.ts` |
| 3 | Extra "reduced coverage" decision prompt for provider fallback | Provider-only gaps no longer set `requiresDecision`; graph failures/stale graph still do; oversized in-scope files still do | `src/context/preparation.ts` |
| 4 | Feature rule raised only after approval (finding 3) | Moved to proposal time as an `advisories` entry; approval of the displayed scope is no longer invalidated | `src/aidlc/task-contract.ts` |
| 5 | Every task needs an approval round-trip (finding 1) | New `hooks.taskGate`: `auto-low-risk` (seeded for **new installs**) confirms a **fix/chore** contract with ≤6 non-sensitive scope entries and answered questions from the user's own prompt observed by the UserPromptSubmit hook (assurance `prompt-derived`, prompt kept in gitignored `.hooks-state/`). Features, refactors, broad (`**`) or sensitive scopes (auth, secrets, migrations, deploy/infra, `.github`, `.claude`, lockfiles, settings) and unobserved sessions still need explicit approval. Unset = `confirm` (existing behaviour); switching back to `confirm` revokes prompt-derived confirmations | `src/aidlc/task-contract.ts`, `src/hooks/index.ts` |
| 6 | 6k-token unknown lists (finding 6) | `compactUnknowns`: location-specific repeats collapse to one counted line, scope-relevant notes first, capped at 12 | `src/mcp/compact-report.ts`, `src/mcp/consolidated.ts` |
| 7 | Read-only discovery denied (`find … \| xargs wc -l`, `claude --version`) | `xargs` is read-only when its inner command is (interactive/arg-file flags excluded); `claude`/`codex` version probes | `src/hooks/index.ts` |

Regression tests: `test/benchmark-friction-fixes.test.mjs` (12 tests).

Real-provider check on a fresh clone of this repo: preparation went from `blocked` after 143 s to **`ready`** with the note "CCE index is being built in the background", the indexer kept running past the deadline, and a later preparation reported CCE `current`.

A second issue surfaced while re-running: the context pack (`getEngineeringContext`) set `requiresDecision` whenever CCE fallback was used, re-adding the "Accept reduced context" prompt that preparation no longer requires. Fixed the same way (fallback stays disclosed in `unknowns` and lowers confidence; only a stale graph needs a decision) in `src/context/orchestrator.ts`. Two more small fixes: hooks now resolve the project root to the nearest GraphWard install above `cwd` (an agent that `cd`s into a subfolder made Stop ignore a passing `gw verify`), and "Provider policy changed" is no longer reported when no preparation exists yet.

## Results — after the fixes

Same snapshot, same prompts, same model. The `graphward` arm runs with `hooks.taskGate = "auto-low-risk"` (what new installs now get). Baseline and no-hooks arms have 2 runs per task.

| Arm | Runs | Pass rate | Prompts | Tool calls | Cost/run (mean) | Cost/run (median) | Total tokens/run | Wall s/run |
|---|---|---|---|---|---|---|---|---|
| baseline | 8 | **100%** | 1.00 | 10.0 | $0.127 | $0.105 | 187k | 543 |
| graphward-nohooks | 8 | **100%** | 1.00 | 9.5 | $0.134 | $0.127 | 210k | 383 |
| graphward **before** | 5 | **40%** | 1.20 | 6.0 | $0.135 | $0.094 | 260k | 84 |
| graphward **after** | 8 | **88%** | 1.50 | 27.5 | $0.346 | $0.153 (7 runs with a recorded cost) | 486k | 1,127 |

Per task, full GraphWard before → after:

| Task | Before | After | Prompts after | Notes |
|---|---|---|---|---|
| t1 impact question | ✅✅ | ✅✅ | 1 | Unchanged; `grep` answers it in 2 tool calls in every arm |
| t2 bug fix | ❌ (blocked) | ✅ ❌ | 1 | r1: prompt-derived approval, edit, verify, pass. r2: hit the 25 min harness timeout while waiting on full-suite verification under parallel load (cost unrecorded) |
| t3 rename | ❌ (blocked) | ✅✅ | 2 | Agent classified it as `refactor`, which still needs explicit approval by design. r2 cost $1.91: ~25 polls of a long-running full test suite |
| t4 feature | ❌ (blocked even after approval) | ✅✅ | 2 | Features need one approval by design; no longer a third prompt |

### Conclusions

- **The fixes turned full GraphWard from net-harmful into working**: edit-task success 0/4 → 5/6, a fresh clone is usable on the first try, and bug fixes now need no extra prompt.
- **It still does not beat the plain agent on this repo.** Baseline and no-hooks are 100% at about a third of the cost. The remaining gap is almost entirely **verification cost, not intelligence**: the Stop hook requires a passing `gw verify`, which runs the full ~5–10 min suite (15 min cap; 25 min under load). Agents then poll it, and every poll re-reads ~50k tokens of cached context. Most of the after-fix cost and wall time is this one mechanism.
- **The intelligence layer was not used for retrieval** in any run (0 retrieval MCP calls, before or after). On a repo where `grep` finds every caller in 2 calls, the knowledge base adds context weight (+12–17% tokens without hooks) but no accuracy. Its value is likely to show only on larger or less greppable codebases (dynamic dispatch, cross-language, many packages). That is untested here.

### Recommended next steps (ranked by measured impact)

1. **Impact-scoped verification** (`src/verify`, `src/hooks` Stop): accept a passing record from the graph's affected tests instead of the full suite, with the full suite left to CI or `gw verify --full`. Expected effect: most of the after-fix cost and ~20 min/task wall time.
2. **Fix test→source graph edges** (`src/graph/parsers/imports.ts`): tests import `../dist/*.js`, which resolves to policy-excluded `.d.ts`, so the graph maps **no tests** to source (`testsToRun: []`, 200+ "excluded import" unknowns). Mapping `dist/X.{js,d.ts}` → `src/X.ts` via `tsconfig` `outDir`/`rootDir` makes #1 possible and fixes impact accuracy.
3. **Tell agents not to poll long checks.** The Stop hook message could say "verification is running; wait for the completion notification". In the $1.91 run, polling burned ~1.3M cached tokens.
4. **Let a narrow rename/refactor qualify for prompt-derived approval** when its scope is ≤6 non-sensitive entries (it was the only extra prompt left besides features). This is a policy decision for you.
5. **Shrink fixed context.** The 31 MCP tool schemas (~4.7k tokens) and `CLAUDE.md` + routing (~1.8k) are sent on every request. Expose a 6–8 tool core by default and put the rest behind `providers expose`.
6. **Measure on a repo where retrieval is hard** (multi-package, dynamic registration) before claiming accuracy gains; reuse this harness (`AB_ARMS`, `AB_TASK_GATE`, `AB_MODEL`).
7. **Refresh the 18 knowledge-base documents** flagged stale by `sync_engineering_knowledge` after this change (prose needs model synthesis).

## Round 2 — affected-test verification and test→source graph links

Next steps #1–#3 above were implemented in a second change:

| # | Problem (evidence) | Fix | Files |
|---|---|---|---|
| 8 | The graph linked **no** test to source: tests import `../dist/x.js` → policy-excluded `dist/x.d.ts` (230+ "excluded import" unknowns) | Imports resolving into the TypeScript `outDir` map back to the existing, policy-approved `rootDir` source (fallback `dist|build` → `src`). Excluded-import unknowns 230+ → 7; verified derived claims 610 → **858** | `src/graph/parsers/imports.ts` |
| 9 | Every edit paid for the full 5–10 min suite (round 1 finding) | `hooks.verifyScope: "affected"` (seeded for new installs, enabled in this repo): `gw verify` replaces the test command with tests reachable through **runtime imports within 2 hops** (`hooks.affectedTestDepth`), run via `hooks.affectedTestCommand` (`{files}`) or a detected `node --test`/vitest/jest runner. The record satisfies the Stop gate only when **every** changed source file maps to ≥1 selected test and every non-test required check still ran; any unmapped source file or manifest/compiler-config change runs the full baseline and says why. Files the project's policy excludes are reported instead of forcing a full run. `gw verify --full` is unchanged | `src/verify/impact.ts`, `src/verify/index.ts`, `src/cli/index.ts`, `src/hooks/index.ts` |
| 10 | **Pre-existing:** a `gw verify` launched inside a Node test process inherited `NODE_TEST_CONTEXT`; a nested `node --test` then *skipped every file and exited 0* — a pass that ran nothing | Verification commands run without `NODE_TEST_CONTEXT` | `src/verify/index.ts` |
| 11 | Agents polled long checks (the $1.91 run) | Stop message: run `gw verify` once, wait for completion, do not poll or restart | `src/hooks/index.ts` |

Regression tests: `test/affected-verification.test.mjs` (10 tests, including a deliberately broken unrelated test that would fail any run that is not actually narrowed).

On this repo: an unbounded walk selected 83/84 test files for any change (hub modules), the depth-2 runtime-import walk selects 12–17 for a single-file change and 41 for this 13-source-file change set; `gw verify` took **95 s instead of 136 s** for it and the Stop gate accepted the record.

### Results by version (same tasks, same model)

| Version | Runs | Pass rate | Edit tasks passed | Prompts | Median cost/run | Mean cost/run | Median wall time |
|---|---|---|---|---|---|---|---|
| baseline (no GraphWard) | 8 | 100% | 6/6 | 1.00 | $0.105 | $0.127 | 423 s |
| graphward-nohooks | 8 | 100% | 6/6 | 1.00 | $0.127 | $0.134 | 170 s |
| GraphWard v0 (as shipped) | 5 | 40% | **0/3** | 1.20 | $0.094 | $0.135 | 25 s (stopped early) |
| GraphWard v1 (gate fixes) | 8 | 88% | 5/6 | 1.50 | $0.153 | $0.395 | 1,501 s |
| GraphWard v2 (+ affected verify, graph links) | 8 | **100%** | **6/6** | 1.38 | $0.280 | $0.468 | **535 s** |

Median cost per edit task: bug fix baseline $0.08 / v2 $0.24 · rename $0.15 / $0.36 · feature $0.22 / $1.21.

**What v2 changed:** full GraphWard now matches the plain agent's accuracy (6/6) and median wall time fell 64% vs v1. **What it did not change:** cost is still 2–3× baseline. In both expensive runs ($1.87 feature, $0.56 feature) the agent again *polled* a long full-suite run it had started itself (~30 `ps … | tail` loops, 8.3M cached tokens re-read) despite the new Stop message, and chased a failure from this snapshot's stale README version banner (HEAD's README says 1.3.4, `package.json` says 1.3.6), which GraphWard's verification gate turns into a blocker while baseline agents simply report it. One agent also ran `pkill -f run-tests.mjs`, which kills *other sandboxes'* runs — a parallel-harness artifact.

### Next steps after round 2 (ranked)

1. **Let the Stop hook run affected verification itself** when it is bounded (e.g. ≤ 2–3 min) instead of instructing the agent. Verification then costs zero model tokens and cannot be polled; on failure the hook returns only the failing tail. This targets the dominant remaining cost directly.
2. **Do not trust the agent-chosen `kind` for prompt-derived approval.** In one run the agent filed a feature as `chore` and was auto-approved. Require the request classifier (`assessPromptClarity`/intent) to agree before `auto-low-risk` applies.
3. **Allow narrow renames/refactors** (≤6 non-sensitive scope entries) under `auto-low-risk` — the only remaining legitimate extra prompt on edit tasks (policy decision).
4. **Benchmark hygiene:** sync the README banner when preparing the snapshot, serialize runs or isolate process namespaces so one agent's `pkill` cannot hit another sandbox, and raise n beyond 2 per task before drawing cost conclusions (single runs swing cost 5–10×).
5. Shrink fixed context (31 MCP tool schemas ≈ 4.7k tokens per request), refresh the 18 stale knowledge-base documents, and measure on a repo where retrieval is genuinely hard.

## Round 3 — the Stop hook verifies by itself

Round 2's remaining cost was agents running and polling test suites to satisfy GraphWard. Round 3 removes the agent from that loop:

| # | Fix | Files |
|---|---|---|
| 12 | `hooks.stopVerify: "auto"` (seeded for new installs, enabled here): when no passing record covers the change, the Claude Code Stop hook plans an affected run and executes it itself within `hooks.stopVerifyTimeoutMs` (default 240 s). Pass → Stop allowed silently. Fail → Stop blocked with the failing command and its last 14 lines, plus "fix it and finish again; you do not need to run the suite". Unchanged failing bytes are not re-run. A change that needs the full suite falls back to the old instruction; **the hook never runs the full suite**. Hosts with 30 s hook limits (Codex, Antigravity) keep the instruct behaviour | `src/hooks/index.ts`, `src/verify/index.ts` (`planAffectedRun`, `affectedOnly`) |
| 13 | Claude Code's default 60 s hook timeout would kill that run | Stop hook rendered with `timeout: 300` (`STOP_HOOK_TIMEOUT_SECONDS`); this repo's `.claude/settings.json` updated to the rendered output | `src/hooks/index.ts`, `.claude/settings.json` |
| 14 | Generated guidance told agents to run the full checks themselves | `CLAUDE.md`/`AGENTS.md` text: under `stopVerify: auto`, just finish and fix what Stop reports; otherwise run `gw verify .` once and wait, do not poll | `src/adapters/index.ts`, `CLAUDE.md` |
| 15 | A graph rewritten by another GraphWard build (here: this repo's own test suite regenerating `.graphward/graph` with the snapshot's old code) lost test→source edges, so a mapped change looked unmapped and fell back to the full suite (333 s) | The planner rebuilds the graph once with the current runtime before declaring a change unmapped | `src/verify/index.ts` |

Regression tests: 6 more in `test/affected-verification.test.mjs` (16 total). They cover in-hook pass, in-hook failure without re-run, never running the full suite in the hook, host/flag gating, the rendered timeout, and stale-graph recovery.

Benchmark hygiene for this round: the snapshot's README version banner is synced at prepare time, and the plain agent was re-run on the **same** snapshot, so baseline and GraphWard v3 are a like-for-like comparison. One GraphWard run that started before fix #15 was superseded and re-run.

### Results — edit tasks (t2 bug fix, t3 rename, t4 feature), 2 runs each

| Version | Edit runs passed | Prompts | Mean cost | Median cost | Worst run | Median tokens | Median wall time |
|---|---|---|---|---|---|---|---|
| **baseline v3** (same snapshot) | 6/6 | 1.00 | **$0.120** | $0.116 | $0.18 | 166k | 120 s |
| GraphWard v0 (as shipped) | **0/3** | 1.33 | $0.182 | $0.105 | $0.35 | 276k | 33 s (stopped early) |
| GraphWard v1 (gate fixes) | 5/6 | 1.67 | $0.527 | $0.175 | $1.91 | 404k | 1,513 s |
| GraphWard v2 (+ affected verify) | 6/6 | 1.50 | $0.603 | $0.382 | $1.87 | 1,303k | 766 s |
| **GraphWard v3** (+ Stop verifies itself) | **6/6** | 1.67 | **$0.298** | $0.263 | **$0.43** | 497k | **379 s** |

Per task (cost, wall time, prompts, per run): bug fix baseline $0.09/$0.09, 26 s, 1 prompt vs GraphWard $0.16/$0.28, 209–790 s, 1 prompt · rename $0.06/$0.14 vs $0.24/$0.24, 2 prompts · feature $0.15/$0.18 vs $0.43/$0.43, 2 prompts.

In the inspected run, the only verification record was the hook's own (affected mode, 11 test files, 80 s). The agent ran just its two targeted test files and never ran `gw verify` or the full suite.

### Where GraphWard stands now

- **Accuracy:** parity with the plain agent (6/6) on every version since v2. On this repo and these tasks GraphWard does not make the agent *more* accurate; the tasks are greppable and the plain agent already gets them right.
- **Cost:** v3 halves v2's mean cost and removes the $1.8 tail, but it is still **~2.5× the plain agent**. What remains is structural:
  1. **Gate round-trips.** Every edit run makes 2–4 extra tool calls (blocked edit → `ToolSearch` → `propose_task_contract` → `prepare_task_context`), and each turn re-reads the context.
  2. **Approval prompts** for refactors and features (1.67 prompts on average). Bug fixes are 1.
  3. **Fixed context per request:** about 6.5k tokens of `CLAUDE.md`, routing and 31 MCP tool schemas.
  4. **A verification turn after Stop.** The run finishes only after the hook's 1–2 minute test run, which is wall time but no model tokens.
- **Value delivered that the plain agent lacks:** every GraphWard change ends with a hash-bound passing verification record. The task contract records what was approved and why, and the graph now maps tests to source (858 verified claims). The plain agent produces none of that. Whether it is worth roughly $0.18 more per task depends on how much a team values enforced verification and an audit trail.

### Next steps after round 3 (ranked by remaining cost)

1. **Pre-bind the task contract from the observed prompt** for fix/chore requests. The UserPromptSubmit hook can propose a narrow contract and prepare context before the agent's first edit, removing the blocked-edit → `ToolSearch` → propose → prepare round-trip (about 4 turns per task).
2. **Cut fixed context:** expose about 6 core MCP tools by default (31 today, ~4.7k tokens of schemas) and trim `CLAUDE.md`/routing text.
3. **Do not trust the agent-chosen `kind`** for prompt-derived approval (round 2: a feature was filed as `chore`). Make the request classifier agree.
4. **Decide the approval policy for narrow renames/refactors** (the remaining extra prompt on t3).
5. Raise n, and measure on a repository where retrieval is genuinely hard, before claiming accuracy benefits. Refresh the 18 stale knowledge-base documents.

## Round 4 — no gate round-trip for bug fixes

| # | Fix | Files |
|---|---|---|
| 16 | **Lazy prompt-derived contract.** Under `taskGate: auto-low-risk`, when an edit is blocked only because no contract exists and the session's observed user prompt classifies as a bug fix or trivial chore, PreToolUse creates the contract itself: kind from the classifier, scope = the edited files. It prepares context on a fast path and lets the edit through. Later edits widen a prompt-derived scope up to 6 non-sensitive entries; an explicitly approved contract is never widened | `src/aidlc/task-contract.ts` (`autoScopeForEdit`), `src/hooks/index.ts` |
| 17 | Bash edits had no target paths | `inPlaceEditTargets`: `sed -i`/`perl -pi` with explicit file operands, all other segments read-only (redirects, `w` commands, `-f` scripts and heredocs are refused) | `src/hooks/index.ts` |
| 18 | The agent chose `kind` (a feature was filed as `chore` and auto-approved) | Prompt-derived confirmation now needs the request classifier's reading of the **user's** prompt to match: `bug` → fix, `simple`/`bug` → chore, intent must be `mutate` | `src/aidlc/task-contract.ts`, `src/context/orchestrator.ts` (`classifyRequest`) |
| 19 | Auto-confirmed proposals still needed a separate `prepare_task_context` call | `propose_task_contract` prepares and binds in the same call when prompt-derived | `src/mcp/consolidated.ts` |
| 20 | Hook-time preparation must fit the 60 s PreToolUse limit | `prepareTaskContext({ deferProviders })`: CCE rebuild left to the background job, stale Graphify left as a note, native graph only | `src/context/preparation.ts` |
| 21 | The Stop instruction said "long timeout **or background job**"; agents backgrounded the suite and polled it | Stop message: run once **in the foreground** with a long timeout; do not background, poll or restart | `src/hooks/index.ts` |

Regression tests: `test/lazy-scope.test.mjs` (10 tests).

### Results (same snapshot as the v3 plain-agent runs)

| | Edit runs passed | Prompts | Mean cost | Median cost | Tool calls | Hook blocks |
|---|---|---|---|---|---|---|
| baseline | 6/6 | 1.00 | $0.120 | $0.116 | 9.2 | 0 |
| GraphWard v3 | 6/6 | 1.67 | $0.298 | $0.263 | 15.8 | 1.7 |
| GraphWard v4 | 6/6 | 1.67 | $0.521 | $0.336 | 20.2 | 1.3 |

| Task | baseline | GraphWard v3 | GraphWard v4 |
|---|---|---|---|
| **bug fix** (the task this round targets) | $0.09 / $0.09, 8 tools | $0.16 / $0.28, 14–21 tools | **$0.10 / $0.13, 7–10 tools** |
| rename (needs approval by policy) | $0.06 / $0.14 | $0.24 / $0.24 | $0.26 / **$1.73** |
| feature (needs approval by policy) | $0.15 / $0.18 | $0.43 / $0.43 | $0.41 / $0.49 |

**The bug fix is now at parity with the plain agent.** In one run the agent went straight to the edit with **0 GraphWard calls and 0 hook blocks**: the hook scoped the contract, and Stop verified the affected tests. Rename and feature are unchanged by design. The v4 mean is driven by one rename run ($1.73): after the approval prompt, the agent started its own test run in the background and polled it about 30 times. Fix #21 addresses the wording that invited this; the identical phrase in generated `CLAUDE.md` (from `src/adapters/index.ts`) still needs the same change.

## Does GraphWard reduce re-reading the codebase? (CCE / Graphify)

Measured from the v3 + v4 traces, per edit-task run:

| | Plain agent | GraphWard |
|---|---|---|
| Code read via grep/sed/cat/Read | ~2.4k tokens (8 calls) | ~2.7k tokens (9 calls) |
| CCE/Graphify retrieval calls (`get_engineering_context`, `find_symbol`, `who_calls`, …) | 0 | **0** |
| New context per run (system prompt, tools, `CLAUDE.md`, hook messages) | 15.7k | 24.5k |
| Context **re-read** across turns (cached input) | **357k** | **690k** |

Agents are not re-reading the codebase. They grep precisely, and code is under 1% of tokens. The dominant cost is the **conversation re-read on every turn**: the system prompt, tool schemas, `CLAUDE.md` and history. CCE and Graphify can only shrink the ~2.4k code slice on these tasks, and no agent called them. Meanwhile GraphWard's own fixed context (31 MCP tool schemas ≈ 4.7k tokens plus instructions) rides along on every turn and roughly doubles the re-read volume. On this kind of task the levers are **fewer turns** (rounds 3–4) and a **smaller fixed prefix**. CCE/Graphify can only pay off on exploration-heavy work, where an agent would otherwise open many files. None of these four tasks tests that.

### Next steps after round 4 (ranked)

1. **Shrink the fixed per-turn prefix.** Expose about 6 core MCP tools by default (31 today), defer the rest behind `providers expose`, and trim `CLAUDE.md`/routing. Every turn of every task pays this.
2. **Put CCE/Graphify where agents already look:** inject a compact, budgeted context pack (top CCE spans + direct callers/tests from the graph) into the `UserPromptSubmit` hook output for mutate requests, so agents get the relevant code without a tool call. Then **benchmark exploration-heavy tasks** ("where is X enforced?", cross-module changes, an unfamiliar larger repo) where retrieval should beat grep.
3. Change the generated `CLAUDE.md` wording to "foreground, long timeout" (`src/adapters/index.ts`).
4. Decide whether narrow renames and refactors may be prompt-derived (the remaining extra prompt and the remaining outlier).
5. Fix claim reporting that labels claims about files outside the task's scope as "refuted"; refresh the 18 stale knowledge-base documents; raise n.

## Round 5 — make CCE and Graphify actually earn their keep

**Correction to round 4:** GraphWard's fixed prefix is ~2k tokens (first-turn prompt 32.4k vs 30.4k), not ~6.5k. Claude Code defers MCP tool schemas (agents load them with `ToolSearch`), so the 31 tools cost names only. Trimming that prefix would save well under a cent per task, so it was not pursued.

**Diagnosis:** before this round GraphWard's own retrieval returned the wrong code. For the freshness bug it returned `fix_commands.cjs` and a test file; for "which function decides whether a record covers the changes" it returned a JSON schema. Three causes:

| # | Problem | Fix | Files |
|---|---|---|---|
| 22 | CCE was discarded whenever **any** file had changed since indexing (a whole-workspace hash check), so a working tree with changes, the normal case, never used CCE | Accept the index for this project and version; the existing per-hit file-hash check still rejects stale spans; changed files are covered by native search | `src/providers/cce.ts` |
| 23 | Native fallback summed raw term hits, so "fix" in a path or common words in a schema won | IDF-weighted, stemmed, stopword-filtered co-occurrence ranking with declaration and phrase bonuses, preferring code over tests and data; generic-only requests return nothing | `src/providers/cce.ts` |
| 24 | CCE alone ranked docs/templates highly and could not see edited files | **Hybrid retrieval**: reciprocal-rank fusion of CCE (semantic) and native (lexical, current) with code > tests > docs weighting | `src/providers/cce.ts` |
| 25 | A derived claim whose fact still holds but whose file was edited was labelled **refuted**, and every pack listed every such claim (18+ false conflicts) | True-but-moved facts are **stale**; pack conflicts are limited to the request's files, refuted first, capped at 6 | `src/claims/index.ts`, `src/context/orchestrator.ts` |
| 26 | No way for retrieval to reach the agent without a tool call | **Prompt context pack** (`hooks.promptContext: "auto"`, seeded for new installs): UserPromptSubmit adds ≤1,200 tokens of `file:line — declaration` pointers plus graph-linked tests and direct importers (in practice ~330 tokens, ~2 s). Time-bounded (15 s) with the CCE search aborted on timeout; skipped for approvals, acknowledgements and planning prompts | `src/context/prompt-context.ts`, `src/hooks/index.ts` |

Regression tests: `test/retrieval-quality.test.mjs` (6 tests). Diagnostic file-level precision@5 went from 0/2 to 4/4.

### Exploration benchmark (new tasks t5–t7: "find where X is decided / what the limit is / which subcommands"), 2 runs each

Each run used one fixed sandbox path, so a CCE index and graph built once could be reused (CCE indexes are bound to an absolute path). Runs were sequential.

| Arm | Passed | Mean cost | Mean tokens | Tool output read | Tool calls | Turns |
|---|---|---|---|---|---|---|
| baseline (no GraphWard) | 6/6 | $0.071 | 173k | 2,294 | 4.3 | 5.3 |
| GraphWard, pack **off** | 6/6 | $0.075 | 170k | 2,039 | 4.0 | 5.0 |
| **GraphWard, pack on** | 6/6 | **$0.066** | **104k (−40%)** | **1,487 (−35%)** | **2.0 (−53%)** | **3.0 (−43%)** |

Per task (mean cost, tool calls per run): coverage question baseline $0.092 (5/7 calls) → GraphWard+pack **$0.066 (1/1)** · limit question $0.047 (3/2) → $0.057 (3/3) · read-only question $0.074 (4/5) → $0.076 (2/2).

**This is the first measurement where GraphWard beats the plain agent.** Accuracy is equal (all correct), while total tokens fall 40%, tool calls 53% and turns 43%. The pack is the cause: GraphWard without it behaves like the baseline. Cost falls less than tokens (−7%) because the saved tokens are mostly cheap cached re-reads, and on short questions the extra ~330 pack tokens plus GraphWard's ~2k prefix eat part of the saving. The gain is largest where the pack points at the exact span (t5: 1 tool call). Where it points only at the right file (t6), it is neutral.

### Next steps after round 5 (ranked)

1. **Make CCE indexes relocatable** (project-relative manifest/storage paths), so a fresh clone or CI checkout can reuse an index instead of rebuilding for ~4–6 minutes.
2. **Improve span targeting:** prefer the span containing the declaration or constant a term names (t6 pointed at the file but not at `MAX_RECEIPTS`); include symbol-level graph nodes.
3. **Measure the pack on edit tasks** (it was off for rounds 1–4) and on a larger, less greppable repository.
4. Carry-overs: the generated `CLAUDE.md` "foreground" wording (`src/adapters/index.ts`), the approval policy for narrow renames, `testsToRun` listing `src/` files as tests, the 18 stale knowledge-base documents, and larger n.

## Round 6 — reusable CCE indexes, and the pack on edit tasks

| # | Problem | Fix | Files |
|---|---|---|---|
| 27 | A CCE index was bound to the absolute folder it was built in: the status check rejected it elsewhere ("belongs to another project"), and CCE's storage partition is named after that absolute path, so a copied index found nothing. Every fresh clone, CI checkout and sandbox paid a 4–6 min rebuild | `resolveCceIndex` rebases a copied index onto the current project. Paths are read from the fixed `.graphward/providers/` segment (immune to `/var` vs `/private/var` symlinks), the original storage partition is queried, and hit paths from the original workspace are mapped. New manifests also record project-relative paths and the partition name. Rebased paths that leave the provider directory are rejected; per-hit file hashes still reject changed files. Status reports "relocated from …" | `src/providers/cce.ts`, `src/providers/project-status.ts` |
| 28 | Each CCE search starts a process that reloads its embedding model: ~1.5–2 s idle, **9–15 s under load**, so the 15 s pack limit dropped the pack entirely when the machine was busy | The pack gives CCE a 6 s deadline, aborts it, and falls back to native ranking (~1 s), so the prompt always gets a pack | `src/context/prompt-context.ts` |

Regression tests: `test/cce-relocation.test.mjs` (5 tests), plus a slow-CCE fallback test in `test/retrieval-quality.test.mjs`. Verified on the real index: an index built in `runs/FIXED` and copied to a fresh snapshot at another path reported `current (index relocated from …)` and served CCE spans with no rebuild. Every pack-on edit run below used its own directory with a copied index.

Scope note: the CCE-deadline change touched `src/context/prompt-context.ts`, which was outside this task's approved scope. The edit went through a shell heredoc, which the hook cannot attribute to a file. GraphWard's out-of-scope drift check then blocked further work until the scope revision was approved. The gate worked as designed, and it also shows that shell-written edits are only caught after the fact.

### Edit tasks with the pack on (same snapshot as the v3 plain-agent runs), 2 runs each

| | Edit runs passed | Prompts | Mean cost | Median cost | Mean tokens | Tool calls | Hook blocks |
|---|---|---|---|---|---|---|---|
| baseline | 6/6 | 1.00 | $0.120 | $0.116 | 164k | 9.2 | 0 |
| GraphWard v4 (pack off) | 6/6 | 1.67 | $0.521 | $0.336 | 436k | 20.2 | 1.3 |
| **GraphWard v6 (pack on)** | 6/6 | 1.67 | **$0.280** | $0.333 | 546k | **12.5** | 1.0 |

| Task | baseline | pack off | **pack on** |
|---|---|---|---|
| bug fix | $0.09 / $0.09, 8 tools | $0.10 / $0.13, 7/10 tools | **$0.085 / $0.13, 5/9 tools** |
| rename (needs approval) | $0.06 / $0.14 | $0.26 / $1.73 | $0.45 / $0.34 |
| feature (needs approval) | $0.15 / $0.18 | $0.41 / $0.49 | **$0.33 / $0.33** |

The pack cuts tool calls by 38%, and the best bug-fix run is now **below** the plain agent ($0.085, 5 tool calls, 0 GraphWard calls, 0 blocks). The feature task is 25% cheaper than with the pack off. The mean halves, but much of that is the absent $1.73 outlier; medians are unchanged. What still keeps rename and feature at 2–3× the plain agent is **not retrieval**. It is the approval prompt, a second conversation turn that re-reads the whole context, plus the verification turn after Stop. Rename tokens (1.0M) are dominated by that resumed second prompt.

### Where things stand after six rounds

| Task type | GraphWard vs plain agent |
|---|---|
| Exploration questions ("where is X decided") | **Better:** −40% tokens, −53% tool calls, same accuracy |
| Bug fixes (prompt-derived scope, pack, in-hook verification) | **Parity or slightly better** |
| Refactors and features (need explicit approval) | 2–3× cost, same accuracy; the approval round-trip and the verification turn are the cost |
| As shipped at `87ebaff` | 0/3 edit tasks completed |

### Next steps after round 6

1. **Approval without a second conversation turn.** Let `AskUserQuestion`-style in-turn approval (already supported) be the default path the agent takes for features and refactors, instead of ending the turn and resuming. This would remove the full-context re-read that dominates rename/feature tokens.
2. **Keep CCE warm.** A long-lived CCE search process (or GraphWard-side embedding cache) would remove the per-query model load (1.5–15 s), so the pack can always use CCE.
3. **Document index reuse for CI** (cache `.graphward/providers/cce` keyed on the provider version), now that indexes relocate.
4. Carry-overs: the `CLAUDE.md` "foreground" wording, the approval policy for narrow renames, `testsToRun` listing `src/` files, attributing shell-written edits to files before they run, and the 19 stale knowledge-base documents.

## Round 7 — adaptive triage, and a small model (Haiku) next to Sonnet

**Change (#29):** `hooks.promptTriage: "auto"` (seeded for new installs). The prompt hook classifies each request, deterministically from the user's own words, into one lane and adds one short instruction (`src/aidlc/triage.ts`):

| Lane | When | What GraphWard tells the agent |
|---|---|---|
| answer | question / investigation | nothing extra; the context pack only |
| direct | concrete bug fix or chore (has a target: path, identifier, quoted text, flag, or stated behaviour) | "make the change directly; scope and verification are automatic". A trivial chore that names its file gets no pack either |
| clarify | change request with no concrete target and a vague goal ("make it better", "clean up", "optimize") | ask 1–3 specific questions with `AskUserQuestion` before editing. The first question's options are the files retrieval found, never a generic "confirm scope" |
| confirm | concrete feature, refactor, rename or security change | propose the contract and get it approved with `AskUserQuestion` **in the same turn**; do not end the turn to ask |

Generated `CLAUDE.md`/`AGENTS.md` guidance now describes the lanes and says to run checks in the foreground. Regression tests: `test/triage.test.mjs` (6). New benchmark tasks: **t8** (trivial planted typo; pass = fixed with a one-line diff) and **t9** (vague: "Make the freshness command better."; pass = asks clarifying questions and edits nothing).

**Benchmark:** 8 tasks × 2 arms × 2 models, rep 1 (**n = 1 per cell**). GraphWard runs had every round-1–7 feature enabled and a prebuilt, relocated CCE index plus graph.

| Model | Task group | Plain agent: passed / tokens / tool calls | GraphWard: passed / tokens / tool calls |
|---|---|---|---|
| Sonnet 5.5 | edit (bug fix, rename, feature) | 3/3 · 406k · 10.0 | 3/3 · 539k · 12.0 |
| Sonnet 5.5 | exploration (3 questions) | 3/3 · 158k · 4.0 | 3/3 · **91k · 1.7** |
| Sonnet 5.5 | trivial typo | 1/1 · 92k · 2 | 1/1 · 98k · 2 |
| Sonnet 5.5 | **vague request** | **0/1** (edited code without asking) · 288k · 7 | **1/1** (asked) · **107k** · 2 |
| Haiku 5.5 | edit | 3/3 (2 hit the 25 min cap but were correct) · 1,283k · 25.3 | 2/3 · 879k · 20.7 |
| Haiku 5.5 | exploration | 3/3 · 223k · 5.0 | 3/3 · **132k · 2.7** |
| Haiku 5.5 | trivial typo | 1/1 · 96k · 3 | 1/1 · 101k · 3 |
| Haiku 5.5 | **vague request** | **0/1** (edited without asking) · 654k · 17 | **1/1** (asked) · **152k** · 3 |

What this shows:

- **Simple concrete tasks: the plain agent is fine, and GraphWard now stays out of the way.** On the trivial typo GraphWard cost +6% tokens on Sonnet and +5% on Haiku, with the same tool calls. On the bug fix it was equal on Sonnet (304k vs 306k).
- **Vague requests: GraphWard is the only arm that behaved correctly, on both models.** Both plain agents invented an interpretation and changed code. GraphWard agents asked grounded questions and changed nothing, using 63–77% fewer tokens.
- **Exploration: GraphWard wins on both models.** 42% fewer tokens on Sonnet and 41% on Haiku, with tool calls cut by more than half, at equal accuracy. The small model benefits about as much as the large one.
- **Edits on the small model: mixed.** Haiku with GraphWard used 31% fewer tokens on edits but failed one. On the feature task Haiku proposed a scope without `src/cli/index.ts`; after approval the gate correctly blocked the edit and Haiku stopped to ask for a re-approval. The strict scope gate turns a small model's scoping mistake into a lost task. The plain agent had no gate to trip on (but one of its runs ran 25+ minutes re-running tests).
- **In-turn approval is not measurable headless.** In `claude -p`, `AskUserQuestion` cannot be answered, and both models said so. In interactive Claude Code the confirm-lane approval happens inside the turn (the `observeNativeQuestionResponse` path), which is unit-tested, not benchmarked.

### Next steps after round 7 (ranked)

1. **GraphWard suggests the scope instead of trusting the model.** `propose_task_contract` should add the files that retrieval, the graph and the request text point to (e.g. a CLI flag → `src/cli/index.ts`, plus direct importers and tests), and warn when the proposed scope misses them. This is the change that most helps small models.
2. **Let an approved feature widen to directly related files** (importers, tests of in-scope files) without a second approval, within a cap, logged on the contract.
3. **Bound agents' own test runs.** Haiku re-ran the full suite until the time cap. The direct/confirm instructions could say "run the affected tests (or nothing); Stop verifies", so small models do not loop on 9-minute suites.
4. Run rep 2+ (n = 1 here), and add an interactive-host harness (Agent SDK with a question handler) to measure in-turn approval.

## Round 8 — GraphWard scopes the task, so small models stop losing it

| # | Fix | Files |
|---|---|---|
| 30 | **Suggested scope.** `propose_task_contract` computes the files a request needs: paths named in it, files referencing identifiers it names (`readRecords`, `MAX_RECEIPTS`), retrieval over the request text, and direct graph neighbours/tests of the proposed scope. The response's `scopeAdvice` lists what the proposal misses. For features and refactors, which are approved explicitly anyway, up to 6 high-confidence, non-sensitive files are **added before the challenge is issued**, so the user approves the complete scope. Fix/chore contracts are advised, never augmented | `src/aidlc/scope-suggestion.ts`, `src/mcp/consolidated.ts` |
| 31 | **Graph-adjacent extensions** (user decision: allow, capped at 3). After approval, an edit to a file that directly imports, is imported by, or tests an approved file is allowed and recorded in `scopeExtensions` (file, reason, time) without a new revision. Sensitive paths, unlinked files, unapproved contracts and a fourth extension still need approval | `src/aidlc/task-contract.ts` (`extendApprovedScope`, applied inside readiness) |
| 32 | Small models re-ran the 9-minute suite until the time cap | Direct and confirm lane instructions: run only the specific tests you need; Stop runs the affected tests | `src/aidlc/triage.ts` |

Regression tests: `test/scope-suggestion.test.mjs` (5). On this repo, the round-7 failing case (scope = `src/freshness/index.ts` only) now gets `src/cli/index.ts` suggested with high confidence ("matches the request and imports src/freshness/index.ts"). For the rename it suggests the actual callers (`src/aidlc/gates.ts`, `src/hooks/index.ts`, `test/verify.test.mjs`).

### Haiku 5.5, edit tasks (bug fix, rename, feature)

| | Passed | Mean tokens | Tool calls | Hit the 25 min cap | Mean wall time |
|---|---|---|---|---|---|
| Haiku, plain agent (round 7, n = 1) | 3/3 | 1,283k | 25.3 | 2 | 1,501 s |
| Haiku + GraphWard, round 7 (n = 1) | 2/3 | 879k | 20.7 | 1 | 1,141 s |
| **Haiku + GraphWard, round 8 (n = 2)** | **6/6** | **1,059k (−17% vs plain)** | 22.2 | **0** | **962 s (−36%)** |

Per task: bug fix 482k/519k tokens vs 984k (timed out) for the plain agent · feature **pass/pass** (937k/1,215k) vs a failure in round 7 and 2,016k with a timeout for the plain agent · rename 1.6M vs 0.85M for the plain agent (the approval round-trip plus a broader scope still cost here).

Observed cost of the fix: suggestion over-includes. One approved feature scope gained `src/hooks/index.ts` and `src/adapters/index.ts` (they import the freshness module and match the words), which the change did not need. For explicitly approved features this is the safer failure (visible to the user, nothing blocked), but tightening "high confidence" is a follow-up.

### Where GraphWard stands after eight rounds (small and large models)

| Situation | Plain agent | GraphWard (current) |
|---|---|---|
| Simple, concrete tasks (typo, named bug fix) | handles them | **stays out of the way** (≈ same tokens) |
| Vague request | **changes code on a guess** (Sonnet and Haiku) | **asks grounded questions first** (both models, −63% to −77% tokens) |
| "Where is X / how does Y work" | greps | **−41% to −42% tokens, about half the tool calls** (both models) |
| Edits on a small model | correct but slow (2 of 3 hit the time cap) | **6/6 correct, no timeouts, −17% tokens, −36% time** |
| Edits on a large model | cheapest | equal accuracy; rename/feature still cost the approval round-trip |
| Audit trail | none | approved scope, recorded extensions, hash-bound verification record |

### Next steps after round 8

1. Tighten high-confidence suggestions: require two independent signals, e.g. retrieval rank ≤ 2 **and** a graph link or identifier reference.
2. Measure in-turn approval in an interactive harness (Agent SDK with a question handler); headless `-p` cannot answer `AskUserQuestion`.
3. Raise n (most cells here are n = 1–2), repeat on a second, larger and less greppable repository, and refresh the 19 stale knowledge-base documents.
4. Carry-overs: `testsToRun` listing `src/` files; attributing shell-written edits to files before they run; the flaky MCP server test (`test/mcp.test.mjs`, passes alone, failed twice in long combined runs).

## Scale: synthetic 5,000- and 20,000-module TypeScript repositories

Every agent run above used this ~650-file repository, so this section measures large-repo behaviour directly. A generator creates N modules across 40 packages (3 imports, 6 functions each), a test per 10 modules and native provider policy (CCE excluded; its cost is extrapolated below). Single run on this machine.

| Step | 5,000 modules (5.5k files) | 20,000 modules (22k files) | Scaling | When it runs |
|---|---|---|---|---|
| Source snapshot (hash every file) | 1.3 s | 3.2 s | linear | every preparation and readiness check, so **on every gated edit** |
| Graph build, cold | 7.8 s | 23.8 s | linear | preparation, sync |
| Graph build, **1 file changed** | 7.0 s | 22.9 s | **≈ cold: not incremental** | after edits, Stop, verification planning |
| Graph size | 35.5k nodes, 45k edges, 31 MB JSON | 142k nodes, 182k edges, **124 MB JSON**, 1.1 GB RSS | linear | parsed whole by every reader |
| Native lexical search | 1.1 s | 3.1 s | linear (reads every file) | prompt pack fallback, scope suggestion |
| Affected-test selection | 12 ms | 45 ms | fine | verification |
| Prompt pack / scope suggestion | 1.1 s | 3.4–3.5 s | linear | every prompt / every proposal |
| CCE full index (measured on this repo: 333 files, 2.1k chunks, 4–6 min) | ≈ 1 h (extrapolated) | ≈ 4–5 h (extrapolated) | linear; any change triggers a **full** re-index | background job |

Reading: up to ~20k files GraphWard stays usable, with seconds per step. Beyond that it degrades, because several per-request steps read or hash the **whole** repository, the graph is one JSON document, and both the graph and the CCE index rebuild fully. Extrapolated to 100k files that is ~15 s of hashing per gated edit and a ~600 MB graph parsed in hooks. A plain agent's `grep`/`rg` stays well under a second at that size, so lexical lookups would be slower with GraphWard than without. What still favours GraphWard at scale is the work grep cannot do: affected tests in milliseconds, callers and impact through the graph, and verification bound to exact bytes.

**Multi-repository:** GraphWard is per project root. Each repository gets its own `.graphward/`, and hooks resolve to the nearest one above the working directory. A monorepo in one root works (with the costs above). Separate repositories are **not federated**: imports across them appear as external package nodes, so impact, affected tests and retrieval stop at the repository boundary.

### What is needed for large and multi-repository projects (ranked)

1. **Incremental everything.** Hash with a git-index/mtime fast path instead of re-hashing every file; update graph nodes and edges only for changed files and their importers; use incremental CCE indexing for changed files instead of `--full`.
2. **A sharded or SQLite-backed graph** (a `src/storage/sqlite-store.ts` exists) queried by node, instead of a single 124 MB JSON parsed by every hook.
3. **An indexed lexical search** (ripgrep or an inverted index kept with the graph) instead of reading every file per query; a **warm CCE process** instead of reloading the model per search.
4. **Federation for multi-repo:** a workspace manifest listing sibling repositories, with cross-repo edges resolved through package names, so impact and affected tests cross repository boundaries.
5. Scope readiness and preparation work to the task's files instead of the whole tree.

### Round 9 — incremental freshness and hashing (step 1 above, partly done)

| # | Fix | Files |
|---|---|---|
| 33 | `ensureFreshGraph` **never took its incremental branch**. The branch required `!workspaceHashChanged`, but a changed workspace hash is the only way to reach it, so every post-edit freshness check rebuilt the whole graph. A change of up to 200 source files is now updated incrementally; graph-input changes (manifests, tsconfig, ignore files) and unknown history still rebuild fully. `FreshnessResult.mode` reports which happened | `src/graph/index.ts` |
| 34 | Every snapshot and freshness hash re-read every file | Stat-validated hash cache (`.graphward/providers/.file-hash-cache.json`, gitignored). A file is re-hashed only when size, mtime, ctime or inode changed, with git-style racy-timestamp protection (anything touched within 2 s of the recording is re-hashed). The freshness check passes its hash into the build instead of walking twice | `src/providers/file-hash-cache.ts`, `src/providers/workspace.ts`, `src/graph/index.ts` |

Regression tests: `test/incremental-graph.test.mjs` (7). Incremental results equal a full rebuild after an edited import, an added file and a deleted file. Hashes are identical with and without the cache, and a same-size rewrite with a restored mtime is still detected (via ctime).

| Measured (synthetic repos) | 5,000 modules | 20,000 modules |
|---|---|---|
| Freshness after a one-file change | 7.0 s → **2.6 s** | 22.9 s → **5.6 s** (−76%) |
| Freshness, nothing changed | — | 2.2 s |
| Source snapshot, warm cache | 1.3 s → 0.8 s | 3.2 s → **1.9 s** |

What remained was the **file walk** (policy load plus directory traversal), repeated by several steps per call, plus brief regeneration (~0.5 s).

### Round 10 — the file walk

| # | Problem | Fix | File |
|---|---|---|---|
| 35 | `matches()` compiled a new RegExp per pattern per call; `explain()` checks ~25 safety patterns plus config globs for **every** file and directory, i.e. hundreds of thousands of compilations per walk | Memoized glob compilation (patterns are pure strings, so the result is identical) | `src/project-files/index.ts` |
| 36 | `realpath()` was called for every entry (one syscall per file) | Only for symbolic links; any other entry's real path is the resolved directory plus its name, so escape checks are unchanged | `src/project-files/index.ts` |

Equivalence: on a fixture with nested `.gitignore`s and negations, `.gwignore`, config include/exclude, secret patterns, generated paths, and symlinks pointing inside and outside the root, and on this repository (348 files), the old and new builds produced **identical file lists and identical policy decisions**. Pinned by `test/project-files-walk.test.mjs` (3).

| 20,000 modules | Before round 9 | After round 9 | After round 10 |
|---|---|---|---|
| File walk (collect) | 1.5 s | 1.5 s | **0.3 s** |
| Source snapshot (warm) | 3.2 s | 1.9 s | **0.7 s** |
| Graph build, cold | 23.8 s | 18.9 s | **13.0 s** |
| Graph freshness after a one-file change | 22.9 s | 5.6 s | **4.1 s** |

At ~0.3 s for 22k files a persistent listing cache is not worth its invalidation risk. The remaining big items for very large repositories are a SQLite-backed graph (the JSON is still 124 MB at 20k modules and parsed whole), an indexed lexical search, incremental CCE indexing, a warm CCE process, and multi-repository federation.

## Round 11 — multi-repository workspaces, prompt-approved features, a second repository

The user's direction: 5k modules is the realistic ceiling (no 20k-specific storage work), use the algo-trading workspace for the multi-repo case, make features and refactors cheap on large models, close the measurement gaps, and benchmark small models too. Decisions: fully specified features/refactors are approved by their own prompt ("auto-approve concrete ones"); the 19 stale knowledge-base documents are regenerated.

| # | Problem (where found) | Fix | Files |
|---|---|---|---|
| 37 | **701 false "calls" edges** in the algo-trading umbrella graph: Python `Field(...)`/`discard(...)` resolved to the only TypeScript `Field`/`discard` because the name was globally unique | Fallback resolution only binds within the caller's language family (js/ts, py, jvm, c, …). Rebuilt sandbox graph: **0** cross-language call edges | `src/graph/parsers/symbols.ts`, `src/graph/builders/dependency.ts` |
| 38 | The umbrella folder is not a git repository, so **every freshness check rebuilt the whole graph** | Graphs built outside git record per-file digests beside the graph (`source-hashes.json`); freshness diffs them and updates incrementally. Graph inputs still rebuild fully. 1-file change on the 17k-file copy: **0.9 s incremental**, no-change check 0.15 s | `src/graph/index.ts` |
| 39 | Orphan `pkg:` nodes survived an incremental update after their last importer was deleted (surfaced by #38's equivalence test) | Dropped when no longer referenced, as a full build would | `src/graph/builders/dependency.ts` |
| 40 | Stray `.graphward/.graphward/telemetry/` in algo-trading | Hook roots never resolve to GraphWard's own state directory | `src/hooks/index.ts` |
| 41 | Features/refactors paid an approval round-trip (2–3× cost on Sonnet) | **Prompt-derived approval for fully specified features/refactors**: a concrete target (path, identifier, code span, flag) plus stated behaviour or a rename's identifiers, no vague goal, no security/database/API/architecture domain, ≤ 6 non-sensitive scope entries. Triage sends them to the direct lane; the classifier must agree with the contract kind; the approval is recorded with the quoted prompt. Everything else still asks | `src/aidlc/triage.ts` (`concreteChangeKind`), `src/aidlc/task-contract.ts`, `src/hooks/index.ts`, `CLAUDE.md`, `src/adapters/index.ts` |
| 42 | Scope suggestions over-included (round 8) | High confidence needs **two independent signals** (identifier reference, retrieval, graph link), or a path named in the request, or an identifier reference in a rename/signature change | `src/aidlc/scope-suggestion.ts` |
| 43 | `testsToRun` listed `src/` files | Root cause: graph nodes were tagged `isTest` from their **first evidence entry**, which is often the importing test. Now the node's own path decides; the pack filters to test files | `src/graph/builders/dependency.ts`, `src/context/orchestrator.ts` |
| 44 | Heredoc edits (`python3 - <<EOF`, `node <<EOF`, `cat > f <<EOF`) had no target, so lazy scope could not apply | Literal write targets are extracted; anything dynamic, deleting, renaming or spawning stays opaque | `src/hooks/index.ts` (`scriptWriteTargets`) |
| 45 | Sonnet's rename was blocked: `sed -i … && git diff && (npm run build \| tail) && node --test …` hid the edit target | An in-place edit followed only by recognised check commands (build/test/diff/status, piped to head/tail/grep) exposes its targets | `src/hooks/index.ts` |
| 46 | Flaky `test/mcp.test.mjs` | Root cause: a full graph rebuild here takes ~12.6 s, the test allowed 10 s and assumed another test had warmed the graph. It now refreshes first and allows 60 s | `test/mcp.test.mjs` |
| 47 | **The context pack pointed at the wrong files** on algo-trading: the prompt's answer template (`ANSWER_JSON: {"frontendFile": …, "status": 0}`) and "do not modify files" outweighed the question | Retrieval queries drop answer templates, JSON skeletons and process boilerplate ("make sure the project builds…"). Same prompt now leads with `queue_run` and the frontend API client | `src/context/prompt-context.ts` (`retrievalQuery`), `src/aidlc/scope-suggestion.ts` |
| 48 | **SessionStart took 11.5 s** on the 17k-file workspace (plain agent: no hook) | Freshness reloaded the whole-tree file policy for every cited file; one shared policy per pass. **0.45 s**, identical report | `src/evidence/index.ts`, `src/freshness/index.ts`, `src/brief/index.ts` |

Knowledge base: the 19 documents whose cited sources changed were re-verified against source. Claims about the version, task gate, prompt triage, Stop verification, caches and multi-repo graph were corrected, 166 citations re-recorded; freshness went from "Block implementation" to "Proceed".

### Second repository: algo-trading (Python backend + TypeScript frontend, ~17k files, not a git repo)

Three exploration tasks crossing the stack, graded against ground truth (strategy-research queue path: frontend client → `queue_run` → HTTP 429 → `MAX_ACTIVE_RUNS = 3`; event subject limit across two backend modules; page → component → API-client methods). Sandbox: a lean copy (no `node_modules`, `.venv`, `.next`, reports), only the GraphWard MCP server, CCE's own instruction block removed from `CLAUDE.md`, CCE index relocated from the original path.

| | Correct | Mean tokens | Tool calls | Wall time |
|---|---|---|---|---|
| Sonnet, plain agent (n = 6) | 6/6 | 200k | 5.2 | 17 s |
| Sonnet + GraphWard, before #47/#48 (n = 6) | 6/6 | 183k (−8%) | 4.2 | 31 s |
| **Sonnet + GraphWard, after (n = 12)** | **12/12** | **141k (−30%)** | **3.4** | 24 s (r5, idle machine) |
| Haiku, plain agent (n = 6) | 6/6 | 193k | 4.8 | 16 s |
| Haiku + GraphWard, before (n = 6) | 6/6 | 181k (−6%) | 4.3 | 32 s |
| **Haiku + GraphWard, after (n = 12)** | **12/12** | **169k (−12%)** | **3.8** | 24 s (r5, idle machine) |

Reading: these questions are greppable (the plain agent needs only 5 tool calls), so accuracy is equal and the gain is in tokens. The remaining ~7 s of latency is the pack's CCE search, which loads its embedding model per query (the next fix: a warm CCE process). Reps 4 and 6 ran beside the edit benchmark's test suites, so their wall times are inflated; token counts are not affected.

### Features and renames on this repository after prompt-derived approval (Sonnet, n = 2)

| Task | Plain agent | GraphWard r1 | GraphWard r2 |
|---|---|---|---|
| Rename (t3) | 2/2 · 132–165k · $0.08 | pass · 2 prompts · 922k · $0.38 (blocked by #45) | **pass · 1 prompt · 250k · $0.10 · 0 blocks** |
| Feature (t4) | 2/2 · 170–331k · $0.13–0.16 | pass · **1 prompt** · 968k · $0.29 | **pass · 1 prompt** · 354k · $0.15 |

Before this round both tasks always took 2 prompts with GraphWard (an approval round-trip) at 2–3× the plain agent's cost. Every GraphWard run now finishes in the first prompt; with #45 live (r2) the rename is at $0.10 vs $0.08 and the feature at $0.15 vs $0.13–0.16, **including the affected tests the Stop hook ran, which the plain agent mostly skipped** (its rename runs never ran the tests). The Stop hook rebuilt `dist/` mid-phase, so r1 ran before #45 and #48, r2 after. The grader for t3 was corrected to count code references only (since round 7 this repository's own tests quote `readRecords` as fixture text); all runs were regraded.

### The same on Haiku (n = 2)

| | Correct | Prompts | Mean tokens | Tool calls | Mean cost | Mean wall time |
|---|---|---|---|---|---|---|
| Haiku, plain agent | 4/4 | 1 | 775k (100k–1,718k) | 20.8 | $0.021 | 457 s |
| **Haiku + GraphWard** | **4/4** | **1** | **546k (−30%)** | 20.3 | **$0.016** | 411 s |

Haiku never needed a second prompt: the rename and the feature were approved by their own wording. The plain agent's token use is the more erratic (one feature run read 1.7M tokens); GraphWard's runs stayed within 400–685k.

### Where GraphWard stands after eleven rounds

| Situation | Plain agent | GraphWard (current) |
|---|---|---|
| Greppable questions, second (multi-repo) repository | correct | correct, **−12% to −30% tokens**, ~7 s slower (CCE model load) |
| Fully specified feature or rename, Sonnet | cheapest, often skips the tests | **one prompt**, cost within ~25% of the plain agent, affected tests always run |
| Fully specified feature or rename, Haiku | correct, erratic cost | **one prompt, −30% tokens, −24% cost** |
| Vague request | edits on a guess | asks grounded questions first (round 7) |
| Multi-repo umbrella folder | n/a | no cross-language false edges, incremental graph without git, 0.45 s session start |

Measurement gaps still open: in-turn approval (`AskUserQuestion`) cannot be answered headless, so the confirm lane is unit-tested only; n is 2–6 per cell; exploration tasks that grep cannot solve are still missing.

### Caveats

- n = 2 per task per arm in most cells (up to 12 in round 11), two repositories, two models. These numbers are directional, not statistically powered. `benchmark/efficiency/PROTOCOL.md` describes the larger held-out design.
- Edit-run wall times are inflated by up to 4 concurrent sandboxes each running the full suite. For resumed (multi-prompt) runs, `total_cost_usd` may include the first prompt twice; the effect is under $0.10 per affected run.
- Runs killed by the harness timeout report no cost; they are counted as failures.
- Raw per-run records (`*.json`, `*.stream.jsonl`) were kept in the session scratchpad, not committed. Re-run with `node run.mjs prepare <dir>` and `node matrix.mjs <dir>`.

## Round 13 (2026-12-02): no task gate, lean instructions, pre-edit context, fast hooks

What changed since round 12: `hooks.taskGate` is off by default (no contract or approval before edits), the CLAUDE.md block is lean (~750 characters), PreToolUse names a file's importers and covering tests before its first edit, triage asks only about vague requests, hooks start in ~80 ms, and Stop never blocks on "not verified". Sandbox built from the uncommitted working tree (`AB_WORKTREE=1`), CCE index reused (`AB_REUSE_INDEX=1`), Sonnet, n = 2 per cell, concurrency 2.

Two graders were updated before scoring, for both arms alike: t1's truth names `src/cli/app.ts` when it exists (the CLI body moved there), and t4 accepts the flag in `--help --all` (plain `--help` has listed only common commands since 1.4.0; every run in both arms put the flag in the full listing).

| Task | Plain agent: pass · tokens · cost · wall | GraphWard: pass · tokens · cost · wall |
|---|---|---|
| t1 impact question | 2/2 · 96k · $0.06 · 13 s | 2/2 · 101k · $0.07 · 16 s |
| t2 bug fix | 2/2 · 266k · $0.09 · 28 s | 2/2 · 240k · $0.11 · 91 s |
| t3 rename | 2/2 · 225k · $0.09 · 59 s | 2/2 · 162k · $0.09 · 117 s |
| t4 feature | 2/2 · 338k · $0.25 · 570 s | 2/2 · 332k · $0.13 · 59 s |
| t5 explore (coverage) | 2/2 · 197k · $0.09 · 15 s | 2/2 · **68k** · $0.06 · 12 s |
| t6 explore (limit) | 2/2 · 126k · $0.06 · 12 s | 2/2 · 98k · $0.06 · 13 s |
| t7 explore (read-only) | 2/2 · 198k · $0.09 · 15 s | 2/2 · 138k · $0.09 · 17 s |
| t8 trivial typo | 2/2 · 93k · $0.05 · 9 s | 2/2 · 148k · $0.07 · 115 s |
| t9 vague request | **0/2** (edited on a guess) · 599k · $0.24 · 69 s | **2/2** (asked first) · 33k · $0.05 · 11 s |
| **All (n = 18)** | **16/18 · 237k · $0.113 · 88 s** | **18/18 · 147k (−38%) · $0.080 (−29%) · 50 s (−43%)** |

Reading:
- No hook blocked a single GraphWard run, and every run finished in one prompt.
- Without t9 (whose plain-agent runs inflate the baseline), GraphWard still uses 16% fewer tokens on t1–t8 (161k vs 192k). The exploration tasks gain most (t5 −65%).
- The cost GraphWard still adds is wall time on small edits: t2, t3 and t8 take 60–105 s longer because Stop builds and runs the affected tests, which the plain agent skipped. A typo in a comment does not need that; skipping Stop verification for comment-only and test-free changes is the next fix. t8 also used 59% more tokens.
- The t4 plain-agent wall time (570 s) is one run that ran the full suite repeatedly; treat it as an outlier. Means are over 2 runs.

## Round 19 (2026-12-22, build a216d35): the rename and the signature change

Round 17 (the same snapshot, build 1.6.0) left two weak spots. A rename took GraphWard about twice as long as the plain agent on Sonnet and Opus, and a signature change cost Haiku 53% more tokens. Two causes:
- Stop selected 38–51 test files for these changes, hit its 60 s budget every time, and ended "not verified".
- The list of files to update left out callers behind a re-export, so agents searched again.

Stop now runs the tests that name the change first, and the context for these requests is every line to edit.

Medians, 3 runs per cell (2 for Opus, low effort). Every run passed.

| Model | Task | Wall: plain | GraphWard | GraphWard in round 17 | Tokens: plain | GraphWard |
|---|---|---|---|---|---|---|
| Sonnet | rename | 79 s | **53 s** | 97 s | 171k | **102k** |
| Sonnet | signature change | 317 s | **41 s** | 100 s | 377k | **98k** |
| Opus | rename | 192 s | **51 s** | 101 s | 154k | **67k** |
| Opus | signature change | **35 s** | 43 s | 96 s | 160k | **98k** |
| Haiku | rename | 402 s | **138 s** | 121 s | 643k | 621k |
| Haiku | signature change | 316 s | **99 s** | 105 s | **218k** | 258k |

- **Compare GraphWard's two columns, not only plain against GraphWard.** The plain agent sometimes runs the whole suite (5–10 minutes) and sometimes four files, which moves its median a lot. GraphWard's own time halved on Sonnet and Opus and did not change on Haiku.
- **Still open:** Haiku's signature change uses 18% more tokens than plain (53% before). It searches again for lines it was given.
- **The two slowest GraphWard renames (Sonnet 239 s, Haiku 357 s) were GraphWard's fault.** Stop passed Claude Code's hook-only `CLAUDE_PROJECT_DIR` on to the tests, one of this repository's tests then failed there and nowhere else, and the agent hunted a failure it could not reproduce. Fixed after this round (not re-measured); the message at Stop now also includes a failing test's reason, which it had cut off.
- A third agent (Haiku, 138 s) chased `the early run waits for quiet`, a real race in this repository's tests: 8 of 8 failures on this snapshot under load, 0 of 8 since the fix.
- **Harness fix.** The first attempt was thrown out: GraphWard's background tests outlived the run, slowed the job next to it, and made the h1 grader report a failure. The harness now ends them once the run's time is measured.

## Round 20 (2026-12-22): the note for a change to every caller

In round 19 all three Haiku runs of the signature change searched again for lines they had been given, opened the definition because the note showed one line of it, and spent 2–4 turns finding out how to build and which tests to run. The note now has the whole definition, says every source file was searched when the message was sent, and gives the command that builds and runs the tests that use the symbol. The first edit no longer brings a second note about the same files.

Medians, 3 runs per cell, every run passed. Only GraphWard's arm was run again, on round 19's snapshot; the plain column is round 19's.

| Model | Task | Tokens: plain | GraphWard, round 19 | GraphWard now | Wall: plain | Round 19 | Now |
|---|---|---|---|---|---|---|---|
| Haiku | rename | 643k | 621k | **190k** | 402 s | 138 s | **70 s** |
| Haiku | signature change | 218k | 258k | **217k** | 325 s | 99 s | **53 s** |
| Sonnet | rename | 171k | 102k | **67k** | 79 s | 53 s | 62 s |
| Sonnet | signature change | 377k | 98k | **66k** | 317 s | 41 s | 42 s |

- **Haiku's signature change is no longer worse than plain in tokens** (level, 18% more before), so all four rows meet the goal rule: 30% less of one, nothing more than 10% worse.
- **Sonnet now needs one tool call:** edit, build and test in a single command, 2 turns in all 6 runs.
- **Haiku still searches once itself** ("the note was captured earlier") and type-checks a second time after the build. More wording in the note is unlikely to change that.
- **Sonnet's rename took 9 s longer than in round 19.** Not looked into.
- The plain agent's times vary widely because it sometimes runs the whole suite. Compare the two GraphWard columns first.
- Not run on Opus, and still this project's own repository.

## Suite F (2026-12-22): against Serena

serena-agent 2.1.0, set up as its guide says for Claude Code (`--context claude-code`, project indexed first, about 9 s, not counted). Sonnet, 16 tasks, 2 runs per cell, all arms in one matrix on one machine. Means per task, summed over the 16 tasks:

| Arm | Score | Tokens | Wall | Cost |
|---|---|---|---|---|
| Plain | 15.0 / 16 | 3,853k | 2,177 s | $2.11 |
| **GraphWard** | **16.0 / 16** | **2,085k (−46%)** | **383 s (−82%)** | **$1.18 (−44%)** |
| Serena, as installed | 14.8 / 16 | 4,348k (+13%) | 2,016 s (−7%) | $2.55 (+21%) |
| Serena, told to use it (1 run per cell) | 16.0 / 16 | 5,997k (+56%) | 2,183 s (0%) | $2.67 (+27%) |

- **As installed, Serena was hardly used:** Sonnet called it in 1 of 32 runs, so that row mostly measures the cost of having it configured, plus noise. Its guide suggests telling the agent to read its instructions, so the last row adds a CLAUDE.md with that. It was then used in 16 of 16 runs and every result was right, at more tokens: the instructions and the extra tool round trips cost more than the reading they save on a repository of about 300 source files. A larger codebase may treat it better.
- **Goal rule against plain** (30% fewer tokens or 30% less time, nothing more than 10% worse, score not lower): met on **12 of 16**. The other four (typo, impact question, two of the short lookups) take both arms 6–10 s.
- **Wall time flatters GraphWard.** 7 of the 32 plain runs ran the whole suite, which takes minutes here. Tokens and cost are the steadier comparison.
- **The plain and Serena arms' missing point is t9**, the vague request, where the grader wants a question before an edit. Without t9, GraphWard's tokens are −43%.
- **Serena's 14.8** also has one signature change where 1 of the 36 graded tests failed; the signature and its behaviour were right. The likely cause is `the early run waits for quiet` (see round 19), but the record does not name the test.
- **These tasks are this project's own tuning set**, on this project's own repository. That favours GraphWard; a neutral repository would be a fairer field.
- Claude Context was not run: it needs an embedding key and a Milvus or Zilliz store.
