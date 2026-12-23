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

## Round 6: new routing and a plain "ask first" arm (n=1 per cell)

Changes since round 5:
- The routing restructure (TKT-027, `55c4fd0`).
- The value-clash check (`bd14a7e`).
- A third arm: plain Claude Code with "Ask me whatever you need before you build it." added to the request (`SPEC_PROMPT=ask`). It separates "asks at all" from "asks the right questions".

Setup:
- Sonnet, one run per cell, on s7–s11. The snapshot is built from `55c4fd0` with a fresh `gw update` install (`AB_REINSTALL=1`), task gate off.
- Triage sends all five requests to the spec lane, which round 4 missed for s8 and s9.

| Scenario | Arm | Hidden tests | Questions | `spec_session` calls | Cost | Minutes |
|---|---|---|---|---|---|---|
| s7 warn about duplicate config keys | plain | 0.80 | 0 | — | $0.13 | 0.7 |
| | plain + ask | 0.80 | 3 | — | $0.74 | 13.8 |
| | GraphWard | 0.80 | 0 | 0 | $0.14 | 1.7 |
| s8 `--diagnostic` dump | plain | 0.20 | 0 | — | $0.32 | 1.5 |
| | plain + ask | 1.00 | 4 | — | $0.24 | 1.0 |
| | GraphWard | 1.00 | 5 | 4 | $0.26 | 1.6 |
| s9 default output format in the config | plain | 0.67 | 0 | — | $0.42 | 7.8 |
| | plain + ask | 1.00 | 3 | — | $0.50 | 13.8 |
| | GraphWard | 1.00 | 3 | 4 | $0.55 | 3.9 |
| s10 `claims add` overwrite with `--clobber` | plain | 0.25 | 0 | — | $0.25 | 0.8 |
| | plain + ask | 1.00 | 4 | — | $0.26 | 1.0 |
| | GraphWard | 1.00 | 4 | 4 | $0.31 | 2.5 |
| s11 distinct exit code when nothing was verified | plain | 0.00 | 0 | — | $0.31 | 7.6 |
| | plain + ask | 1.00 | 2 | — | $0.30 | 7.6 |
| | GraphWard | 1.00 | 4 | 4 | $0.34 | 2.4 |

Means over the five requests (cost is the agent's own and excludes the simulated user):

| Arm | Hidden tests | Questions | Cost | Output tokens | Minutes |
|---|---|---|---|---|---|
| plain | 38% | 0.0 | $0.29 | 5,468 | 3.7 |
| plain + ask | **96%** | 3.2 | $0.41 | 6,295 | 7.4 |
| GraphWard | **96%** | 3.2 | $0.32 | 7,131 | 2.4 |

What this shows:
- **Asking is what moves accuracy on these requests, and a one-line prompt gets it.** Both asking arms passed 96% of hidden tests against plain's 38%. GraphWard did not ask better questions than plain Claude Code told to ask: the two arms tie on every scenario. With one run per cell, a gap smaller than one requirement could not show.
- **GraphWard got there without the user asking for it, at lower cost and in less time.** It cost 22% less than the "ask" arm ($0.32 against $0.41) and finished in a third of the time (2.4 against 7.4 minutes). Plain runs ran the whole test suite in s9 and s11, which the GraphWard runs did not. Wall time is noisy: three sessions ran at once, and the n is one.
- **Round 5's s11 miss is fixed.** GraphWard asked about the proposed exit code, and the answer gave the required code (8) instead of the proposed 2, which the CLI already uses for usage errors. The plain "ask" arm also got there. Plain without asking used 2 and failed both tests, as in round 5.
- **The spec lane is advisory, and one agent skipped it.** In s7, the GraphWard agent was routed to the spec lane and loaded `spec_session`. It then decided the change was "small, well-defined", skipped the session, and edited files through a Python script run from Bash. It said so in its reply.
- **One requirement no arm reaches.** s7 REQ-4 (the warning gives the line number of the repeated key) was missed by all three arms here, and in 5 of 6 round-4 runs. The "ask" agent asked three questions, none about the message's content.

**A test fix during this round.** The first s8 grade was 0 for both asking arms, although each built exactly the three-line output the user had asked for. The hidden test ran `graphward --diagnostic <folder>`, because the shared helper appends the project root to every call. No requirement says the flag takes a folder, and the CLI rejects the extra argument. The test now runs `graphward --diagnostic` from the folder with no other argument. It still fails on the unchanged base (0 of 5). All three s8 runs were re-graded from their kept folders, with no new sessions:
- plain + ask: 0 → 1.00;
- GraphWard: 0 → 1.00;
- plain: 0.20, unchanged.

Round 4's s8 scores (0.13 for both arms) were probably lowered by the same problem. They were not re-graded, because those run folders were not kept.

The shared reference patch (`reference/all.patch`) no longer applies to `src/cli/app.ts` at HEAD, so `selfcheck` stops at the patch step. The base side was checked by hand for s8.

## Round 7: grounded behaviour questions on fresh requests (n=1 per cell)

Changes since round 6:
- `behaviourQuestions` (`86ab408`). These questions ask:
  - what a warning or refusal must say and where it goes, citing an existing message;
  - which commands it reaches;
  - what an invalid setting value does, citing an existing validation;
  - which fields an edit keeps, listing the record type's fields.
- Send-back sessions pass their retrieved files to these questions.
- They were written from the requirements no arm reached in round 6 (s7, s9, s10). Testing them on s7–s11 would be testing on the data they were built from.

Setup:
- Three fresh real requests, s12–s14, chosen after the questions were written:
  - jrnl#1694: show the config location and docs link after setup;
  - cli/cli#3839: warn when a limit is not applied;
  - cli/cli#858: a browser setting.
- Selection rule: the most recent merged pull requests that close an enhancement issue and map onto a GraphWard command.
- Disclosure: two of the three (s13, s14) are kinds the new questions target.
- Each hidden test fails on the unchanged base and passed against a throwaway prototype.
- Sonnet, one run per cell. Only GraphWard and plain + ask were run: round 6 showed plain without asking far behind.
- Snapshot: `86ab408` with a fresh `gw update` install.

| Scenario | Arm | Hidden tests | Questions | Cost | Minutes |
|---|---|---|---|---|---|
| s12 config location after setup | plain + ask | 1.00 | 3 | $0.49 | 3.9 |
| | GraphWard | 0.25 | 0 | $0.19 | 1.8 |
| s13 warn on an ignored `--budget` | plain + ask | 1.00 | 2 | $0.23 | 3.2 |
| | GraphWard | 1.00 | 3 | $0.22 | 1.3 |
| s14 browser setting for `visualize --open` | plain + ask | 1.00 | 4 | $0.27 | 3.5 |
| | GraphWard | 1.00 | 4 | $0.34 | 1.6 |

Means: plain + ask 100%, $0.33, 3.5 min; GraphWard 75%, $0.25, 1.6 min.

What this shows:
- **The new questions made no measurable difference.**
  - In s13 GraphWard offered "What must the warning say, and where does it go?". The agent asked its own version instead.
  - The question the agent did ask came from reading the code: `gw context` picks 2000–15000 for a zero budget, not 2000. The plain + ask agent found the same fact and asked the same question.
  - In s14 none of the new questions fired, because the setting detector did not recognise "a browser option in the config".
  - Both arms reached every requirement in s13 and s14, so on these requests plain + ask already asks code-grounded questions.
- **GraphWard lost s12 to routing, not to questions.** Triage sent "Display location of config file and documentation after initial setup…" to the answer lane ("no change is clearly requested"). The agent built the change without asking and missed the exact wording (1 of 4). This is the first unseen-phrasing routing miss since TKT-027.
- **Speed and cost hold.** GraphWard took 54% less time (1.6 against 3.5 minutes) and cost 24% less ($0.25 against $0.33), the same pattern as round 6.

**A test fix during this round.**
- The first s14 grade was 0 for plain + ask, although its implementation was correct and its own tests passed. It launched the browser detached and returned at once, and the hidden test read the recorder's file before the detached process had written it.
- The test now waits up to 5 seconds for the recorder. It still fails on the unchanged base.
- All six runs were re-graded from their kept folders. Only that run changed: 0 → 1.00.

## Round 8: three runs per cell on s7–s14 (GraphWard against plain + ask)

The question: is there any accuracy gap between GraphWard and plain Claude Code told "Ask me whatever you need before you build it", once each cell has three runs?

Setup:
- s7–s14, two arms, three runs per cell: 48 runs, Sonnet, simulated user on Sonnet.
- Snapshot: `263f47c` (after TKT-032), fresh `gw update` install.
- Reused first runs:
  - plain + ask r1 for all eight scenarios, from rounds 6 and 7. Plain + ask does not depend on GraphWard's code; s14 r1 carries its round-7 re-grade.
  - GraphWard r1 for s13 and s14, from round 7. Both routed to spec then and now.
- New runs:
  - GraphWard r1 was re-run for s7–s12, because its code changed since those runs (TKT-029 to TKT-032, behaviour questions).
  - Runs r2 and r3 are new for every cell. Each scenario's new runs went five at a time, both arms in the same batch.
- The first attempt hit the account's weekly usage limit partway through s9. The 28 runs it cut short were set aside and re-run after the reset.
- The harness now flags such runs: `apiError` is recorded, the exit code is 3, and `summarize.mjs` leaves them out and lists them. Before, they were graded 0 and counted as failures.

| Scenario | plain + ask: tests (r1, r2, r3) | GraphWard: tests (r1, r2, r3) | plain + ask: min, cost | GraphWard: min, cost |
|---|---|---|---|---|
| s7 duplicate config keys | 0.80, 1.00, 0.80 | 1.00, 1.00, 1.00 | 10.0, $0.48 | 5.9, $0.39 |
| s8 diagnostic dump | 1.00, 1.00, 1.00 | 1.00, 1.00, 1.00 | 1.1, $0.24 | 2.0, $0.27 |
| s9 default display format | 1.00, 1.00, 1.00 | 1.00, 1.00, 1.00 | 13.7, $0.55 | 3.5, $0.54 |
| s10 refuse duplicate claim unless `--clobber` | 1.00, 0.75, 0.75 | 1.00, 1.00, 1.00 | 4.5, $0.27 | 2.6, $0.32 |
| s11 exit code when nothing verified | 1.00, 1.00, 1.00 | 1.00, 1.00, 1.00 | 5.1, $0.30 | 2.8, $0.34 |
| s12 config location after setup (held out) | 1.00, 1.00, 1.00 | 1.00, 1.00, 0.25 | 5.8, $0.39 | 2.9, $0.33 |
| s13 warn on an ignored `--budget` (held out) | 1.00, 1.00, 1.00 | 1.00, 1.00, 1.00 | 3.3, $0.22 | 1.6, $0.23 |
| s14 browser setting (held out) | 1.00, 1.00, 1.00 | 1.00, 1.00, 1.00 | 5.3, $0.30 | 2.2, $0.34 |

| Arm | Runs | Hidden tests (mean) | Perfect runs | Questions | Cost | Minutes (mean) | Output tokens |
|---|---|---|---|---|---|---|---|
| plain + ask | 24 | 96.3% | 20 | 3.3 | $0.343 | 6.1 | 7,013 |
| GraphWard | 24 | 96.9% | 23 | 4.0 | $0.346 | 2.9 | 8,241 |

What this shows:
- **There is no accuracy gap.** 96.3% against 96.9%, and both arms pass every test in most runs.
- **Every miss in both arms is exact output wording.**
  - Plain + ask missed the line number in the s7 warning (2 of 3 runs) and the `Changed CLM-0001` line in s10 (2 of 3 runs).
  - GraphWard missed the wording of both s12 messages in one run (1 of 4 tests). It asked four questions, about which commands, the docs link and `--json`, but not what the messages should say. It then printed `Config <path>` and `Docs <url>`.
- **GraphWard's two wins are on its own training data.** s7 and s10 are where the behaviour questions came from (round 7). On the held-out s12–s14, plain + ask was perfect in 9 of 9 runs and GraphWard in 8 of 9.
- **GraphWard is about twice as fast: 2.9 against 6.1 minutes (52% less).**
  - Model time is about one minute in both arms, so the gap is in tool time.
  - Plain + ask ran the whole test suite in about 60% of its new runs. GraphWard never did, because its Stop hook runs only the affected tests.
  - Caveat: the new runs went five at a time, which slows test runs for both arms alike.
- **Cost is the same: $0.346 against $0.343.** The "about a quarter cheaper" figure from rounds 6–7 (n=1) does not hold at n=3. GraphWard asks more questions and writes about 18% more output tokens, which uses up what it saves on tools.

## Round 9: the quoted-output rule on two fresh wording scenarios (n=2 per cell)

Change under test (`cc378fa`):
- Before the final yes, the spec session tells the agent to quote the exact text of every new or changed output line, with placeholders and its stream, and to ask the user to correct the wording.
- Reason: in rounds 6–8, every requirement missed by either arm was exact output wording.

Setup:
- Two fresh real requests, chosen after the rule was written. Selection rule: the newest merged pull requests that close an enhancement-labelled issue, settle the exact text of a new or changed output line, and map onto a GraphWard command.
  - s15: jrnl#1454 / jrnl#1524, a findings count for `graphward audit <area>` (`2 findings found`, `1 finding found`, `no findings found`, on stderr).
  - s16: cli/cli#11903 / cli/cli#12376, aborting `gw gate --base` when run from the base branch. The requester proposed one message; the maintainers merged `head branch "main" is the same as base branch "main", cannot create a pull request`.
- Only two candidates met the rule. Others had no merged pull request that settled the text, or did not map onto a GraphWard command.
- Each hidden test fails on the unchanged base and passed against a throwaway prototype.
- Sonnet, two runs per cell, snapshot `fb7bddf`.

| Scenario | Arm | Hidden tests (r1, r2) | Questions | Cost | Minutes |
|---|---|---|---|---|---|
| s15 findings count | plain + ask | 1.00, 1.00 | 3.5 | $0.13 | 1.4 |
| | GraphWard | 0.00, 0.40 | 0 | $0.08 | 1.7 |
| s16 abort from the base branch | plain + ask | 0.75, 0.75 | 3.0 | $0.17 | 0.9 |
| | GraphWard | 0.50, 0.50 | 0 | $0.15 | 1.3 |

Means: plain + ask 87.5%, GraphWard 35%.

What this shows:
- **The quoted-output rule was never exercised.** GraphWard asked no questions in any run, so no run reached the final yes.
- **s15 was lost to routing.**
  - Triage sent "Report the number of findings in `graphward audit`…" to the answer lane ("no change is clearly requested"), the same kind of miss as s12 in round 7.
  - The agent built the count straight away with its own wording (`N finding(s).`, `No findings (0 found).`).
  - s15 is held out, so routing was not tuned on it.
- **s16 was lost to the agent ignoring the spec lane.**
  - Triage sent it to spec. The agent got "do not edit files yet", the spec-session steps and the suggested questions, including "What must the warning say, and where does it go?".
  - In both runs it edited at once through `python3` in Bash. It then received the one-time "stop editing and settle the open decisions" note and finished anyway.
  - It used the message the request proposed, which the maintainers did not merge. The Stop hook has no send-back for a spec-lane request built with no questions: by design, the lane is advice plus one note, never a block.
- **Asking at all is what got the wording.**
  - Plain + ask asked in every run. In s16, asking how the gate should behave drew the exact message from the user.
  - It missed only the code-answerable REQ-3 (`Error:` on stderr), in both runs.
- **The request's own proposed solution may be why the agent skipped asking.** In rounds 6–8 GraphWard agents asked in every spec-lane run. Here the request offered a concrete message, and the agent treated that as specified. Two runs cannot separate this from chance.

### Round 9b: the one-time Stop send-back on s16 (GraphWard only, n=2)

Change (`77bccdc`):
- When a prompt triaged as spec or clarify ends with source edits but no AskUserQuestion and no spec session, Stop sends the agent back once.
- The send-back carries a started session's first round and the quoted-output rule. The user approves nothing; a second Stop goes through.

| Run | Hidden tests | Questions | Cost | Minutes |
|---|---|---|---|---|
| r1 | 0.75 (was 0.50) | 4 | $0.22 | 2 |
| r2 | 0.75 (was 0.50) | 3 | $0.22 | 2 |

- **Both runs were sent back once, then asked.**
  - In r1 the agent quoted its planned message and asked "Is the wording right?", and the user corrected it.
  - In r2 it quoted the current output, and the user gave the exact message.
- **REQ-2 (the wording) now passes in both runs.** The remaining miss is REQ-3, the code-answerable `Error:` on stderr, which plain + ask also missed (0.75, 0.75).
- **Cost of asking late.** Building before asking costs a second pass: $0.22 and 2 minutes, against $0.15 and 1.3 minutes without the send-back, and $0.17 and 0.9 minutes for plain + ask.
- **Caveat.** s16 has now been seen twice. A fresh request is needed to judge the send-back and the quoted-output rule without that bias.

## Round 10: s17–s20 with working tests and the routing fixes (2026-12-22, Sonnet)

**These four requests are no longer held out.** Their round 17 runs showed that s17's agent was told to ask and edited anyway, that s18's request ("When … Report it as one line instead") was taken for a question, and that s20's was taken for a bug fix. The fixes are general rules, and the triage corpus's tune half did not move (80.6% before and after), but read these scores as "the fix works on what it was made for". A fresh set is needed for an unbiased number.

**Two hidden tests were wrong, for every arm.** Writing the missing reference solutions showed it:
- s19 marked its command with `node -e "…" --gw-from-env`. Node takes that for one of its own options and always fails, so a perfect solution scored 0.25.
- s20's "unverified" project verified fine, so a perfect solution scored 0.8.

The round 17 scores for s19 and s20 are void. All 20 scenarios now have a reference solution, and `selfcheck` passes for all of them.

| Scenario | Plain | Plain + "ask me first" | GraphWard, run 1 · run 2 |
|---|---|---|---|
| s17 missing folder | 0 (round 17) | 1.00 (round 17) | 1.00 · 1.00 |
| s18 broken config | 0 | 0.75 | 1.00 · 1.00 |
| s19 settings from the environment | 0 | 1.00 | 1.00 · 0.50 |
| s20 separate exit codes | 0.40 | 1.00 | 1.00 · 1.00 |
| **Mean** | **0.10** | **0.94** | **0.94** |

- **GraphWard now asks on all four** (3 to 7 questions, 8 of 8 runs) without the user having to say "ask me first". In round 17 it asked nothing on s17 and s18.
- **It is level with a user who says "ask me first"**, not better: 0.94 each. On s18–s20 it cost about the same ($0.34 a run each) and took 3.7 minutes a run against 6.9.
- **The s19 miss is real.** That run asked its own three questions, without the spec session, and never raised the case of a project that has no config file yet. The settings were ignored there.
- **The s18 miss of plain + ask is real too:** it reported line 5 for an error on line 3.
- Four plain runs that ended in a usage limit were thrown out and run again. n is 1 per cell for the plain arms and 2 for GraphWard.

## Next

Done since the last list:
- three runs per cell on s7–s14 (round 8): no accuracy gap with plain + ask;
- the quoted-output rule (round 9): not exercised, because no GraphWard run asked;
- a one-time Stop send-back for spec-lane turns built without questions (round 9b).

- **The Stop send-back (round 9b) got the agent to ask and fixed the wording in s16, at the cost of a second pass.** Judge it, and the quoted-output rule, on fresh requests; s16 has been seen. Asking before building would be cheaper than being sent back.
- **Imperative titles starting with verbs such as "Report" miss the spec lane** (s15, and s12 in round 7). Tune on the triage corpus's tune half, never on s12 or s15.
- **Exact output wording** is still the one requirement both arms miss. In round 9b the sent-back agents quoted their messages and the user corrected them, but no run has yet reached the final yes with the quoted-output rule.
- **GraphWard's measured edge is time.** About 52% less time at n=3 (round 8); cost is level with plain + ask.
- **The setting detector misses "an option in the config".** Not tuned on s14, which is held out.
- **New held-out requests**, since s17–s20 have now been used for fixes.
- The grilling-skill arm, which needs a local copy of that skill.
