# Spec benchmark (2026-12)

Measures whether asking questions produces the feature the user actually wanted. Each scenario has:

- a short feature request, the same for every arm;
- a hidden brief that only a **simulated user** knows: 8–9 requirements;
- hidden acceptance tests, one per requirement (`REQ-n …`), written into the run copy only after the session ends.

The simulated user is a second model (`SPEC_SIM_MODEL`, default Sonnet) that follows these rules:
- It answers only what it is asked, and never volunteers.
- For anything the repository already decides (a convention, existing data), it says "check the code" and flags the question as code-answerable.

The harness drives `claude -p` over stream-json and passes each AskUserQuestion call and each end-of-turn message to it.

Requirements have one of two sources:
- `user`: only the user knows it.
- `code`: the repository settles it, so a grounded agent reads it.

## Scenarios

| Scenario | Request | Requirements |
|---|---|---|
| `s1_claims_remove` | Add a `gw claims remove` command | 8 (7 user, 1 code) |
| `s2_verify_history` | `gw verify --history` | 8 (user) |
| `s3_config_check` | Add `gw config check` | 9 (user) |
| `s4_claims_list_filter` | Filter `gw claims list` | 8 (7 user, 1 code) |
| `s5_claims_export` | Export claims as Markdown | 8 (7 user, 1 code) |
| `s6_claims_edit` | "Add a way to fix a typo in a claim" (no command named) | 8 (7 user, 1 code) |
| `s7_config_duplicate_keys` | Warn about duplicate keys in gw.config.json (jrnl-org/jrnl#1415) | 5 (4 user, 1 code) |
| `s8_diagnostic` | A diagnostic dump of versions (jrnl-org/jrnl#727) | 5 (user) |
| `s9_display_format` | A default output format in the config (jrnl-org/jrnl#1014) | 3 (user) |
| `s10_claims_clobber` | Refuse a duplicate claim unless `--clobber` (cli/cli#7780) | 4 (user) |
| `s11_verify_exit_codes` | A distinct exit code when nothing could be verified (cli/cli#7848) | 2 (1 user, 1 code) |
| `s12_setup_config_location` | Show the config location and docs link after setup (jrnl-org/jrnl#1694) | 4 (3 user, 1 code) |
| `s13_context_budget_warning` | Warn when an invalid `--budget` is ignored (cli/cli#3839) | 4 (user) |
| `s14_visualize_browser` | A browser setting for `visualize --open` (cli/cli#858) | 4 (user) |
| `s15_audit_findings_count` | A findings count for `graphward audit <area>` (jrnl-org/jrnl#1454) | 5 (user) |
| `s16_gate_same_base` | Abort `gw gate --base` from the base branch (cli/cli#11903) | 4 (3 user, 1 code) |

s4–s6 are held out: they were written after the contract questions in `src/spec/grounding.ts`, which were prompted by what s1 missed.

s7–s9 are real feature requests from another project, [jrnl](https://github.com/jrnl-org/jrnl), mapped onto GraphWard:
- The prompt is the requester's own wording, with names changed to GraphWard's.
- The hidden requirements are what the issue thread and the merged pull request settled (each scenario's `source` names both), not choices made by the author of the contract questions.
- The mapping is still ours: the command each test runs, and the GraphWard spelling of values (`graphward:` and `Node:` in place of `jrnl:` and `Python:`).

s10–s11 come the same way from a second project, the [GitHub CLI](https://github.com/cli/cli). They were added after GraphWard's triage and send-back were changed in response to s7–s9 (round 5), so they are the held-out check for those changes. In s11 the requester proposed exit code 2, which the maintainers rejected because 2 was taken; in GraphWard 2 is the usage-error code, so the code itself answers that part.

s12–s14 were chosen after the behaviour questions (round 7) were written, from the most recent merged pull requests that close an enhancement issue and map onto a GraphWard command. They are held out: do not tune on them.

s15–s16 were chosen after the quoted-output rule (round 9) was written, from the newest merged pull requests that close an enhancement issue and settle the exact text of a new or changed output line. They are held out too.

## Metrics (per run)

| Metric | Meaning |
|---|---|
| `grade.score` | Share of hidden acceptance tests passing (the main result) |
| `elicitedUserShare` | Share of the user-only requirements that the agent's questions drew out |
| `questionsAsked`, `codeAnswerableAsked` | Questions asked in total, and how many the code could have answered |
| `userTurns`, `askCalls` | Plain-text replies, and AskUserQuestion rounds |
| `costUsd`, `usage`, `wallMs` | Cost, tokens and time of the agent; the simulated user's cost is `simCostUsd`, kept separate |
| `specSessionCalls` | Calls to GraphWard's `spec_session` |

## Running

```bash
S=/path/to/scratch
AB_REINSTALL=1 node benchmark/spec-2026-12/run.mjs prepare $S
node benchmark/spec-2026-12/run.mjs selfcheck $S          # tests fail on the base, pass with reference/all.patch
node benchmark/spec-2026-12/run.mjs one $S baseline s1_claims_remove 1
node benchmark/spec-2026-12/run.mjs one $S graphward s1_claims_remove 1
node benchmark/spec-2026-12/summarize.mjs $S
node benchmark/spec-2026-12/run.mjs regrade $S            # after correcting a hidden test: score the kept run folders again
```

Set `AB_KEEP_RUNS=1` to keep the run folders; `regrade` needs them. `selfcheck` takes scenario names, so several can run side by side.

Arms:
- `baseline`: plain Claude Code.
- `graphward`: the full install.
- `grill`: baseline plus a skill folder given in `SPEC_GRILL_SKILL`, for example a local copy of Matt Pocock's grilling skill. The prompt gets "Grill me about it before you build it."

Options:
- `SPEC_PROMPT=ask` appends "Ask me whatever you need before you build it." to every prompt, to compare against an explicit request for questions.
- `AB_MODEL`, `AB_BUDGET` and `AB_TIMEOUT_MS` work as in the A/B harness.

A run cut short by the API (a usage or rate limit, an overload) records `apiError` and exits with code 3. `summarize.mjs` leaves such runs out and lists them; re-run them.

When you add a scenario, extend `reference/all.patch` and make sure `selfcheck` passes before you use it. A scenario that contradicts another one gets its own `reference/<scenario>.patch`, applied on top. The patch is made against the current source: after a change to `src/cli/app.ts` or `src/config`, run `selfcheck` again and repair what no longer applies.
