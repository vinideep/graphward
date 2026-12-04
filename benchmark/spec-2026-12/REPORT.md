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

## Next

- Fewer `spec_session` round trips, for example accepting add and resolve in one call.
- Questions that reach output formats and identifier lifecycles, which is where the claims misses were.
- 6–8 scenarios, and the grilling-skill arm.
