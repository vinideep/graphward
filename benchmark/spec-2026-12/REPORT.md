# Spec benchmark: pilot results (2026-12-04)

The agent and the simulated user both ran on Sonnet 5.5, with one run per scenario and arm (n=1). Treat this as a pilot, not a measurement.

## Before the fixes

These runs used only the first scenario.

| Arm | Hidden tests | Questions | `spec_session` calls |
|---|---|---|---|
| Plain Claude Code | 3/8 | 0 | — |
| GraphWard | 3/8 | 0 | 0 |

The spec-lane instruction reached the model, and the model ignored it. In a separate check, Haiku ran `spec_session` but had no way to ask the user. It picked every recommended option itself and recorded the session as settled.

## After the fixes

The fixes:
- `spec_session` accepts only answers the user actually gave.
- A new command whose behaviour the request doesn't describe goes to the spec lane.
- The spec-lane instruction opens with "do not edit files yet".
- The first edit gets a reminder if no spec session has started.

| Scenario | Arm | Hidden tests | Requirements drawn out | Questions | Code-answerable asked | Cost | Minutes |
|---|---|---|---|---|---|---|---|
| `gw claims remove` | plain | 6/8 | 1/7 | 1 | 0 | $0.55 | 1.6 |
| `gw claims remove` | GraphWard | 6/8 | 4/7 | 2 | 0 | $0.19 | 2.3 |
| `gw verify --history` | plain | 3/8 | 0/8 | 0 | 0 | $0.23 | 1.3 |
| `gw verify --history` | GraphWard | **8/8** | 7/8 | 6 | 0 | $1.36 | 11.8 |
| `gw config check` | plain | 5/9 | 0/9 | 0 | 0 | $0.67 | 2.8 |
| `gw config check` | GraphWard | **8/9** | 8/9 | 5 | 0 | $0.79 | 8.5 |

| Totals | Plain Claude Code | GraphWard |
|---|---|---|
| Hidden tests passed | 14/25 (56%) | 22/25 (88%) |
| Requirements drawn out | 5% | 78% |
| Questions per run | 0.3 | 4.3 |
| Code-answerable questions | 0 | 0 |
| Mean cost | $0.48 | $0.78 (+62%) |

## What the runs show

- **Where the gain comes from.** When GraphWard runs the session, the user's real requirements reach the code. Plain Claude Code guessed: it never asked about the JSON shape, limits, messages or exit codes, and the hidden tests failed on exactly those.
- **The claims run went differently.** GraphWard asked once with AskUserQuestion, without `spec_session`. It never reached the areas behind the two requirements it missed: the `--json` output and never reusing a removed ID.
- **Cost and time.** The two full sessions made 10–11 `spec_session` calls. Each run also spent minutes on verification: Stop's 60 s budget ran out on this repository's affected tests, so the agent ran the whole suite itself. That overhead is unrelated to the questions.
- **To do next:**
  - more runs per cell;
  - 6–8 scenarios;
  - the grilling-skill arm;
  - fewer `spec_session` round trips, for example accepting add and resolve in one call.
