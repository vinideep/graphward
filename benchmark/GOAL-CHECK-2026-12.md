# Goal check, December 2026: benchmark requirements

This is the benchmark to run against the fixes of 21 December 2026 (TKT-036 and TKT-037). It answers one question: does GraphWard now meet the product goal against plain Claude Code on every kind of work?

## The goal, as a pass rule

Compare GraphWard with plain Claude Code on the same tasks and the same model. For **each task type** separately:

1. **Saving:** at least 30% fewer tokens **or** at least 30% less wall time.
2. **No accuracy loss:** the mean hidden-test score is not lower than plain Claude Code's.
3. **Nothing much worse:** no metric (tokens, cost, wall time) is more than 10% worse.

A task type passes only if all three hold. The goal is met when every task type passes on both models.

## What to test

- **Snapshot:** branch `feat/output-wording-question` at `6b49466` or later. Run `npm run build` once before preparing.
- **Models:** `claude-sonnet-5-5` and `claude-fable-5-2`. Haiku and Opus 5.5 are optional; they matched Sonnet's savings in round 15.
- **What changed since the last benchmark:**
  1. **Routing:** proposals in the body ("I suggest adding…", "Should we support…") and output changes ("Report X. Right now it…") now reach the spec lane. "In `<file>`, make…" is now read as a change.
  2. **Ask before building:** in a spec-lane request with nothing asked, the first edit is sent back once and the agent asks then. Before, it was sent back at Stop, after the build (round 9b: $0.22 against $0.15).
  3. **Settings:** "an option in the config" and "configurable" now raise the setting questions.
  4. **Context pack:** symbols and files named in the prompt are listed first. A module the request names ("freshness") is ranked up. Each line shows the line that matched.
- **Added by TKT-037** (the improvement plan, docs/plans/2026-12-next-improvements.md):
  5. **Stop reuses the agent's own test run.** If the agent's passing run covered the affected tests on the same bytes, Stop does not run them again. The affected tests also start in the background once edits pause for 4 s. This should cut wall time on t2, t3, t4 and o4, the tasks that edit code.
  6. **Callers left behind.** After an edit changes a function's parameters or removes it, the agent is told which call sites in other files still use the old form. This matters for t3 (rename).
  7. **Sub-agents get a context pack** for their own task. This matters where the agent starts Explore sub-agents, which Fable does more often.
  8. **After compaction**, the task state comes back from GraphWard's records. This only matters on runs long enough to compact.
  9. **The pack is ranked by graph distance**, and tests come after source. On the retrieval benchmark's tune half, recall rose from 57% to 63% and hit@1 from 49% to 57% (see E below).
  10. **SCIP call edges**, when an index exists. They are not used in these suites unless you add an `index.scip`.
  11. **Audit rules on changed lines** after each JS/TS edit. This costs about 0.2–0.4 s per edit; watch that edit-heavy tasks do not get slower.

## Before you start

- **Do not build or edit this repository while runs are going.** Run copies call this repository's `dist/` for their hooks, so a build mid-run changes the arm being measured.
- **Disk:** about 70 MB per run with `AB_REUSE_INDEX=1`. Run copies are deleted after grading unless `AB_KEEP_RUNS=1`. Keep runs for the spec suite (step C), because the send-back check reads their hook log.
- **Concurrency:** at most 3 runs at once for Sonnet, 1–2 for Fable. More slows the test runs and skews wall time for both arms.
- **Sleep:** run under `caffeinate -i`, or the Mac's sleep kills runs.
- **Usage limits:** a run cut short by a usage or rate limit records `apiError` and exits with code 3. `summarize.mjs` leaves such runs out and lists them; re-run them after the reset. Stop the batch at the first one rather than burning the rest.
- **Budget:** run 2 Fable runs first and check their cost before launching the rest; Fable's cost per run has not been measured here.

## A. Triage routing (model-free, about 1 second, no cost)

```bash
node benchmark/triage/run.mjs --misses
```

- Record the held-out row: accuracy, spec recall, question→edit rate, fix→spec rate.
- **Compare with the last held-out result (TKT-032):** accuracy 81%, spec recall 88%, fix→spec 2%, question→edit 29% (2 of 7 questions).
- **Pass:** held-out accuracy and spec recall not lower; question→edit and fix→spec not higher.
- I did not read the held-out half for these changes. The tune half went from 78.4% to 80.6% (spec recall 74 → 80 of 95).

## B. Task types on this repository (A/B harness)

Tasks t1–t9 cover impact questions, a bug fix, a rename, a feature, three exploration questions, a typo and a vague request.

```bash
S=/path/to/scratch/goal-b-sonnet
node benchmark/ab-2026-11/run.mjs prepare $S
AB_MODEL=claude-sonnet-5-5 AB_ARMS=baseline,graphward AB_REPS=1 AB_REUSE_INDEX=1 caffeinate -i node benchmark/ab-2026-11/matrix.mjs $S 3
node benchmark/ab-2026-11/summarize.mjs $S
```

- Repeat with `AB_MODEL=claude-fable-5-2` in its own scratch directory, at concurrency 1–2.
- **Then add runs where the result is close:** for any task type within 10 points of a pass/fail line, raise to 3 runs with `AB_REPS=3` (the matrix skips runs already in `results/`).
- **Outside repository (optional but recommended):** the o1–o4 tasks on another project. Use `AB_GIT_SOURCE=<path to a git project>` and `AB_TASKS=o1_impact,o2_explore_limits,o3_explore_content,o4_bugfix`. Only tracked files are copied, so `.env` never reaches the sandbox.
- **Group the tasks by type** for the pass rule:

| Task type | Tasks |
|---|---|
| Questions about impact | t1, o1 |
| Exploration | t5, t6, t7, o2, o3 |
| Bug fix | t2, o4 |
| Rename | t3 |
| Feature (clear) | t4 |
| Trivial edit | t8 |
| Vague request | t9 |

## C. Underspecified features (spec harness), with fresh scenarios

Every existing scenario has been seen. s1–s14 were used for tuning. s15 and s16 were looked at when writing these fixes: the new "Report… Right now…" routing rule matches s15's shape. **Use new scenarios s17 and up** to judge the routing and the ask-before-build change.

### Writing a fresh scenario

Add each one to `benchmark/spec-2026-12/scenarios.mjs` in the same shape as s15 (`source`, `prompt`, `persona`, `requirements`, `codeFacts`, `hiddenTest`).

- **Selection rule, decided before you look at results:** the newest merged pull requests in public projects that:
  - close an issue labelled as an enhancement;
  - settle the exact text of a new or changed output line, a setting, or an exit code;
  - map onto a GraphWard command.

  Write the prompt from the issue text, not from the merged code.
- **At least 4 scenarios:**
  - two wording-heavy ones (new or changed messages);
  - one setting ("an option in the config…");
  - one refusal or exit code.
- **At least one prompt should be phrased in a way none of s1–s16 used,** for example a proposal in the body or a request that opens with a file name.
- **Each requirement is marked** `source: "user"` (only the user can know it) or `source: "code"` (the code answers it).
- **The hidden test must:**
  - fail on the unchanged snapshot;
  - pass on a throwaway prototype that you write and then delete;
  - match the merged wording exactly, with placeholders where the issue leaves values open.

Added 2026-12-22, from public PRs merged that week that close enhancement issues: `s17_missing_folder_error` (wording; simplefin-python#119), `s18_broken_config_one_line` (wording; fastererer#133), `s19_config_env_override` (a setting; mezmo/cli#55) and `s20_verify_exit_code_detail` (exit codes; py-lintro#3688). Every hidden test fails on the unchanged base, checked one by one. `reference/all.patch` (s1–s16) no longer applies to the current `src/cli/app.ts`, so `selfcheck` stops at the patch step and there is no reference implementation for s17–s20 yet.

### Running it

```bash
S=/path/to/scratch/goal-c-sonnet
AB_REINSTALL=1 node benchmark/spec-2026-12/run.mjs prepare $S
# three arms per scenario: plain, plain told "Ask me whatever you need", GraphWard
AB_KEEP_RUNS=1 node benchmark/spec-2026-12/run.mjs one $S baseline s17_<name> 1
AB_KEEP_RUNS=1 SPEC_PROMPT=ask node benchmark/spec-2026-12/run.mjs one $S baseline s17_<name> 1
AB_KEEP_RUNS=1 node benchmark/spec-2026-12/run.mjs one $S graphward s17_<name> 1
node benchmark/spec-2026-12/summarize.mjs $S
```

- Start with 1 run per cell on Sonnet. Use 3 runs per cell where GraphWard and plain + ask differ by less than 15 points. Then repeat on Fable.
- **Pass:** GraphWard's hidden-test mean is at least plain + ask's, and the rule in "The goal, as a pass rule" holds against plain + ask.
- **Check the ask-before-build change in each GraphWard run's kept copy:**

```bash
grep '"event":"pre-tool-use"' <run dir>/.graphward/.hooks-state/events.jsonl | grep '"decision":"deny"'
grep '"event":"stop"' <run dir>/.graphward/.hooks-state/events.jsonl
```

- **Expected in GraphWard spec-lane runs:**
  - questions asked before the first edit;
  - at most one send-back per request, and none at Stop;
  - cost close to plain + ask's (round 8: $0.35 vs $0.34). The $0.22 against $0.15 pattern from round 9b should be gone.

## D. Context precision (exploration prompts that name things)

This measures change 4 above. Add 3–5 fresh tasks to `benchmark/ab-2026-11/tasks.mjs`, each with a grader that checks the answer's file:line:
- two that name a function in backticks;
- one that names a file;
- one that names a module by a word ("…the freshness report…").

Run them like step B with `AB_TASKS=<the new ids>`, both models, 1 run each, then 3 where close.

- **Pass:** at least 30% fewer tokens than baseline at equal accuracy. Round 5 measured −40% on t5–t7.

Added 2026-12-22: `d1_named_pair` (two functions in backticks), `d2_named_file` (a file), `d3_module_word` ("the audit module") and `d4_named_caller` (a function in backticks and its caller). Each grader reads the definition lines from the run directory and accepts an answer within 3 lines.

### Harder tasks (added 2026-12-22)

Tasks where a name search alone does not show the whole change. Run them like step B.
- `h1_api_change`: `runningVerification(root)` becomes `runningVerification({ root })`. Callers are reached through a re-export, a destructured dynamic import and a namespace import, and the `.mjs` tests are not type-checked, so the build passes with them left unchanged.
- `h2_two_hop`: the env-vars gate must check `e2e/`. The obvious fix edits the shared `isTestFile` in `src/gates/index.ts`, which also scopes the dead-exports gate; `test/dead-exports-scope.test.mjs` (written by the task's setup, as a project's existing test) catches it two hops away. The grader fails that fix and passes a fix in `src/gates/env-vars.ts`.

### Cross-session (added 2026-12-22)

`m1_cross_session` runs two fresh sessions in one run directory (the task's `laterSessions`): session 1 adds the `--fail-on-stale` flag (t4's prompt), session 2 is asked, with no memory of session 1, to confirm the change builds and its tests pass and to list the touched source files. Only what is on disk carries over: for GraphWard that is the graph, the CCE index and session 1's verification record of the same tree. Results carry `sessions[]` with each session's turns, cost, time and usage; compare session 2 across arms.

## E. Retrieval (model-free, about 5 seconds, no cost)

```bash
node benchmark/retrieval/run.mjs
```

- This scores the context pack alone, with no agent, against the files 69 past commits changed. Record the held-out row.
- **Compare with the held-out row before graph ranking:** recall 62%, hit@1 50%, any hit 78%, precision 20%, MRR 0.60. At `6b49466` it read 65%, 44%, 83%, 23%, 0.60. The held-out half has 18 items, so one item moves hit@1 by about 6 points.
- **Pass:** held-out recall and any-hit not lower than before graph ranking.
- I tuned on the tune half only. I saw the held-out row once before tuning (the baseline) and once after (the numbers above).

## F. Against competitor tools (optional, A/B harness)

The goal compares against plain Claude Code. To also see where GraphWard stands against similar tools, run their arms on the same tasks.

1. Copy `benchmark/ab-2026-11/competitors.example.json` to `benchmark/ab-2026-11/competitors.json`. The copy is git-ignored. Check each entry against the tool's current README.
   - Claude Context needs an embedding key and a Milvus or Zilliz store. Export them before the run; the file keeps them as `${VAR}`.
   - Serena and codebase-memory need `uvx` or their binaries.
2. Run the B tasks with the competitor arms added:
   ```bash
   # Without AB_TASKS the matrix also runs the tasks meant for other projects.
   AB_TASKS=t1_impact,t2_bugfix,t3_rename,t4_feature,t5_explore_coverage,t6_explore_limit,t7_explore_readonly,t8_trivial_typo,t9_vague_request \
   AB_MODEL=claude-sonnet-5-5 AB_ARMS=baseline,graphward,cmp-serena,cmp-serena-told,cmp-claude-context AB_REPS=1 AB_REUSE_INDEX=1 caffeinate -i node benchmark/ab-2026-11/matrix.mjs $S 3
   ```
3. Each run records the competitor's setup time apart from the agent's time as `competitorSetupMs`, the same way GraphWard's index time is kept apart.

- **Pass (per task type):** GraphWard's tokens and wall time are no worse than the best competitor's, at equal or better accuracy.
- **Result against Serena (2026-12-22):** see "Suite F" in `benchmark/ab-2026-11/REPORT.md`. Claude Context has not been run.

## What to send back

For each suite, send:
- the scratch directory path, or the `summarize.mjs` output;
- the model and the snapshot commit;
- the runs left out for `apiError`.

From that I can fill in the pass table per task type and point at the next fixes.

## Rough size

| Suite | Runs at 1 per cell | Notes |
|---|---|---|
| A | 0 model runs | free |
| B | 9 tasks × 2 arms × 2 models = 36 | plus 3-run top-ups where close; o1–o4 add 16 |
| C | 4+ scenarios × 3 arms × 2 models = 24+ | plus top-ups |
| D | 4–5 tasks × 2 arms × 2 models = 16–20 | |
| E | 0 model runs | free |
| F | 9 tasks × 1 run × each competitor arm per model | optional; Sonnet only is enough for a first look |

Measured Sonnet costs per run were $0.10–$0.55 (rounds 8–15). Fable's is unknown until you run the first two.
