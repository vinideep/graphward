# Spec benchmark results (2026-12-04)

Setup: the agent and the simulated user both ran on Sonnet 5.5. Each scenario and arm ran 3 times, except where noted. Every run's prompt was the scenario's one-line request, unchanged.

## Before the fixes (scenario 1 only, one run per arm)

| Arm | Hidden tests | Questions | `spec_session` calls |
|---|---|---|---|
| Plain Claude Code | 3/8 | 0 | — |
| GraphWard | 3/8 | 0 | 0 |

The spec-lane instruction reached the model, and the model ignored it. In a separate check, Haiku ran `spec_session` with no way to ask, picked every recommended option itself, and recorded the session as settled.

## After the fixes (n=3 per cell)

The fixes:
- `spec_session` accepts only answers the user actually gave.
- A new command whose behaviour the request doesn't describe goes to the spec lane.
- The spec-lane instruction opens with "do not edit files yet".
- The first edit gets a reminder when no spec session has started.

| Scenario | Arm | Hidden tests | Requirements drawn out | Questions | Code-answerable asked | Cost | Minutes |
|---|---|---|---|---|---|---|---|
| `gw claims remove` | plain | 0.50 | 0.10 | 0.7 | 0 | $0.47 | 4.9 |
| `gw claims remove` | GraphWard | 0.67 | 0.38 | 1.7 | 0 | $0.18 | 2.2 |
| `gw claims remove` | GraphWard + shell reminder (runs 4–6) | 0.79 | 0.67 | 3.7 | 0 | $0.30 | 3.0 |
| `gw verify --history` | plain | 0.29 | 0.00 | 0.0 | 0 | $0.25 | 1.3 |
| `gw verify --history` | GraphWard | **1.00** | 0.92 | 4.7 | 0 | $0.79 | 9.2 |
| `gw config check` | plain | 0.56 | 0.00 | 0.0 | 0 | $0.63 | 4.4 |
| `gw config check` | GraphWard | **0.96** | 0.96 | 4.0 | 0 | $0.76 | 6.8 |

Over all nine runs per arm (runs 1–3):

| | Plain Claude Code | GraphWard |
|---|---|---|
| Hidden tests passed | **45%** | **88%** |
| Requirements drawn out | 3% | 75% |
| Questions per run | 0.2 | 3.4 |
| Code-answerable questions | 0 | 0 |
| Mean cost | $0.45 | $0.58 (+29%) |

## What the runs show

- **Plain Claude Code almost never asks**, and fails on what it guessed. In one run it chose `gw claims remove CLM-0001` (a positional ID) where the user wanted `--id`, and all eight tests failed. In every `config check` run it guessed the same wrong output (no "Config OK", no `--json` shape, no handling of a missing file).
- **When GraphWard runs the session, the user's requirements reach the code.** Both `verify --history` and `config check` scored 0.96–1.00 in every run, and no question was one the code could have answered.
- **`gw claims remove` was weaker,** because Sonnet edited through `python3` in Bash. The first-edit reminder only watched the Edit and Write tools, so it never fired, and none of runs 1–3 used `spec_session`. Shell writes to source files now trigger it too. In runs 4–6 all three runs used `spec_session` and scored 0.75, 0.75 and 0.875. The two requirements still missed (the `--json` shape, and never reusing a removed ID) were never asked about.
- **Cost is +29% per run.** Wall time is longer too, but it includes the simulated user's own model calls (about 10–30 s each). Two other things add time and tokens:
  - full sessions make 6–11 `spec_session` calls;
  - Stop's 60 s budget ran out on this repository's affected tests, so agents ran the whole suite themselves.

## Round 2: held-out scenarios (n=3 per cell)

The round 1 follow-ups:
- `spec_session` takes several updates per call (add questions, settle facts with evidence, record answers, skip categories).
- Grounding now suggests contract questions for a new command or endpoint:
  - the exact output and `--json` shape;
  - exit codes for bad input;
  - whether a removed ID can be reused;
  - what happens to the others when one of several items fails;
  - order and default limit for a list.

Three new scenarios were written **after** these questions, so they test whether the questions generalise:
- s4: filter `claims list`;
- s5: export claims as Markdown;
- s6: edit a claim. Its request, "Add a way to fix a typo…", names no command.

**The first attempt exposed a triage gap.** None of the three new requests reached the spec lane:
- "Let me filter…" was not read as a change.
- "I want to export…" lost its "I want to" before the wish was seen.
- "Add a way to…" was classed as a chore.

Capability phrasing now counts as a feature request. The results below are from after that fix.

Six sessions ran in parallel alongside the full test suite, and the machine ran out of memory: some session commands were killed (exit 137), and those sessions hit their time limits. The affected runs (12 GraphWard, 2 plain) were discarded and re-run three at a time.

| Scenario | Arm | Hidden tests | Requirements drawn out | Questions | Code-answerable asked | `spec_session` used | Cost | Minutes |
|---|---|---|---|---|---|---|---|---|
| s4 filter `claims list` | plain | 0.46 | 0.00 | 0.0 | 0 | — | $0.60 | 12.3 |
| s4 filter `claims list` | GraphWard | **0.88** | 0.81 | 3.3 | 0.7 | 2 of 3 | $0.54 | 8.0 |
| s5 export claims as Markdown | plain | 0.08 | 0.00 | 0.0 | 0 | — | $0.38 | 6.0 |
| s5 export claims as Markdown | GraphWard | **0.58** | 0.48 | 3.7 | 0 | 1 of 3 | $0.31 | 4.3 |
| s6 "a way to fix a typo in a claim" | plain | 0.54 | 0.00 | 0.0 | 0 | — | $0.33 | 3.0 |
| s6 "a way to fix a typo in a claim" | GraphWard | **0.75** | 0.43 | 3.0 | 0 | 2 of 3 | $0.26 | 3.3 |
| s1 `claims remove` (runs 7–9) | GraphWard | 0.71 | 0.52 | 2.0 | 0 | 0 of 3 | $0.21 | 2.0 |

Held out (s4–s6, nine runs per arm):

| | Plain Claude Code | GraphWard |
|---|---|---|
| Hidden tests passed | 36% | **74%** |
| Requirements drawn out | 0% | 57% |
| Questions per run | 0 | 3.3 |
| Code-answerable questions | 0 | 2 in 9 runs |
| Mean cost | $0.44 | $0.37 (−16%) |

What this round shows:
- **The gain holds on requests written after the changes.** Plain Claude Code asked nothing in 9 runs and guessed: it invented its own export format (two runs scored 0), and in one edit run it chose a different command shape (0.13).
- **GraphWard was cheaper this round.** Earlier answers stop the agent rebuilding things it guessed wrong.
- **Two code-answerable questions were asked** (s4: which kind rules to use), against none in round 1.
- **`spec_session` was used in only 5 of 12 GraphWard runs.** In the others the agent asked its own questions directly with AskUserQuestion, so the grounding and contract questions never reached it. Those runs drew out fewer requirements (0.43–0.57 vs 0.71–1.0 with a session). The s1 re-runs (0.71, against 0.79 for runs 4–6) all took this path, so they don't test the contract questions.
- **Still missed:**
  - details only the user would think of: `--out` refusing to overwrite without `--force` (s5), `N of M claim(s)` (s4), the exact success line (s6);
  - never reusing a removed ID (s1), in every run, because no session asked it.

## Round 3: sessions by default (GraphWard arm only, n=3 per cell)

Round 2's gap was agents asking without a session. Two changes:
- The first AskUserQuestion after a spec- or clarify-lane prompt, with no spec session started, is sent back once with directions to start one. Asking again goes through.
- The spec-lane note itself lists the contract questions: output and `--json` shape, bad input, and, where they apply, ID reuse and order and limits.

The plain Claude Code arm is unchanged by these hooks, so its round 2 numbers stand.

| Scenario | Hidden tests | Requirements drawn out | Questions | Code-answerable asked | `spec_session` used | Sent back | Cost | Minutes |
|---|---|---|---|---|---|---|---|---|
| s4 filter `claims list` | 0.92 | 0.90 | 4.7 | 0.7 | 3 of 3 | 1 | $0.44 | 8.9 |
| s5 export claims as Markdown | **1.00** | 1.00 | 4.3 | 0 | 3 of 3 | 1 | $0.46 | 7.9 |
| s6 "a way to fix a typo in a claim" | **1.00** | 1.00 | 4.0 | 0 | 3 of 3 | 0 | $0.34 | 3.8 |
| s1 `claims remove` (runs 10–12) | 0.96 | 0.90 | 4.7 | 0.3 | 3 of 3 | 1 | $0.37 | 5.3 |

Held out (s4–s6, nine runs per arm):

| | Plain Claude Code (round 2) | GraphWard round 2 | GraphWard round 3 |
|---|---|---|---|
| Hidden tests passed | 36% | 74% | **97%** |
| Requirements drawn out | 0% | 57% | 97% |
| Questions per run | 0 | 3.3 | 4.3 |
| `spec_session` used | — | 5 of 12 runs | 12 of 12 runs |
| Mean cost | $0.44 | $0.37 | $0.42 (−5% vs plain) |

What this round shows:
- **Every run used a session.** The send-back fired in 3 of 12 runs; the other 9 started one without it, most likely because the note now names the questions and says to put them in the session.
- **Never reusing a removed ID (s1 REQ-7) passed in all three runs.** It had been missed in every earlier run.
- **Still missed:** the `N of M claim(s)` header (s4, two runs: a detail only the user would think of), and the `--json` shape in one s1 run.
- **Code-answerable questions:** 3 in 12 runs, all about what `--json` should return, which the agent treated as a fact. The code doesn't say, so these were arguably fair questions.

Caveats:
- The same author wrote the contract questions and the held-out scenarios, so the scenarios may be closer to those questions than a stranger's requests would be.
- Three runs per cell. The round 2 and round 3 runs differ in time of day and machine load as well as in GraphWard.

## Round 4: real requests from another project (n=3 per cell)

To test the round 3 caveat, s7–s9 are real feature requests from [jrnl](https://github.com/jrnl-org/jrnl), a journal CLI. The prompt is the requester's wording with GraphWard names; the hidden requirements are what the issue thread and the merged pull request settled. Nothing in GraphWard was tuned for them before these runs.

| Scenario | Source | Arm | Hidden tests | Requirements drawn out | Questions | `spec_session` used | Cost | Minutes |
|---|---|---|---|---|---|---|---|---|
| s7 warn about duplicate config keys | jrnl#1415 / #1511 | plain | 0.87 | 0.00 | 0.0 | — | $0.29 | 9.6 |
| s7 warn about duplicate config keys | | GraphWard | 0.53 | 0.50 | 1.3 | 0 of 3 | $0.30 | 5.1 |
| s8 `--diagnostic` dump | jrnl#727 / #984 | plain | 0.13 | 0.13 | 0.7 | — | $0.55 | 1.9 |
| s8 `--diagnostic` dump | | GraphWard | 0.13 | 0.00 | 0.0 | 0 of 3 | $0.23 | 1.8 |
| s9 default output format in the config | jrnl#1014 / #1050 | plain | 0.67 | 0.00 | 0.0 | — | $0.30 | 4.9 |
| s9 default output format in the config | | GraphWard | 0.67 | 0.00 | 0.0 | 0 of 3 | $0.69 | 7.4 |

Over all nine runs per arm: **plain 56%, GraphWard 44%** of hidden tests passed. With three runs per cell the gap is within noise (one GraphWard s7 run scored 0), but GraphWard clearly did not help on these requests.

Why:
- **Triage missed two of the three requests.** s8 ("…it would be nice to have a general diagnostic dump… Can you create a diagnostic command line argument?") and s9 ("…it would be nice to be able to specify a default format in the config file") were read as questions ("no change is clearly requested"), so GraphWard added no note and asked nothing. The triage wording was built from requests written by the same author as s1–s6.
- **The send-back did not lead to a session.** In s7 it fired in two runs; both agents asked the same question again straight away, which goes through by design. No run used `spec_session`, so no grounded or contract questions were asked.
- **What was missed is outside the contract questions.** Nobody asked:
  - which commands should show the warning: one s7 run warned only in `doctor` and at session start, and scored 0;
  - that the warning gives the line number of the repeat (s7 REQ-4, missed in 5 of 6 runs);
  - the exact three-line diagnostic format (s8, every run built a richer report);
  - what an invalid format value should do (s9 REQ-3, missed in every run).

Two test problems were found and fixed during this round:
- The s7 test looked for the key on the same line as the word "duplicate", which rejected a valid header-plus-list warning.
- The s9 prompt had dropped the requester's example config, which named the key, so every run chose its own key name and scored 0.

The six affected first-pass runs (s7 and s9, both arms) were discarded and re-run; s8 was not affected.

## Round 5: triage and send-back changes, a second project (n=1 per cell)

Two changes after round 4:
- **Triage** now reads a wish or a "can you add/create…" that comes after some context ("…it would be nice to…", "Can you create a … argument?") as a feature request, and sends it to the spec lane.
- **The send-back starts the session itself.** When an agent calls AskUserQuestion before any `spec_session`, the hook starts the session for the stored request, adds the agent's own questions and the contract questions, and returns that round to ask instead.

s10–s11 are real requests from [GitHub CLI](https://github.com/cli/cli), unseen before these runs. To save tokens, each cell has one run, so these are examples, not rates. s7–s9 were not re-run.

| Scenario | Arm | Hidden tests | Questions | `spec_session` calls | Cost | Minutes |
|---|---|---|---|---|---|---|
| s10 `claims add` overwrite with `--clobber` | plain | 0.25 | 0 | — | $0.29 | 4.0 |
| s10 `claims add` overwrite with `--clobber` | GraphWard | **1.00** | 5 | 8 | $0.42 | 10.1 |
| s11 distinct exit code when nothing was verified | plain | **1.00** | 1 | — | $0.55 | 4.2 |
| s11 distinct exit code when nothing was verified | GraphWard | 0.00 | 0 | 0 | $0.24 | 2.8 |

- **s10:** the send-back worked as intended. The agent's first AskUserQuestion was turned into a session, the user's answers named `--clobber`, the refusal text and the `Changed <id>` line, and every hidden test passed. Plain Claude Code asked nothing, built a `--yes` flag, and passed one test of four.
- **s11:** the request proposed exit code 2. The GraphWard agent said the request was clear and used 2, which this CLI already uses for usage errors, so both tests failed. Plain Claude Code happened to ask a question, and the answer revealed the required code (8). GraphWard's contract questions do not yet check a value the request proposes against the codes and names the code already uses.

## Next

- Grounding: flag a value the request proposes (an exit code, a flag or key name) when the code already uses it for something else (s11).
- More runs only where a change needs them; s10–s11 have one run per cell.
- Plain Claude Code told to ask first ("Ask me whatever you need", `SPEC_PROMPT=ask`), to separate "asks at all" from "asks the right questions".
- The grilling-skill arm, which needs a local copy of that skill.
