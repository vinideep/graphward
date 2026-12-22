# Can a smaller model with GraphWard match Opus on hard work? (2026-12-23)

**On short tickets, yes, after two fixes** (section 4): Haiku + GraphWard passes 95% of the checks, Opus on its own 75%, and Opus told to ask 91%. With a full specification there is no gap to close. Sections 1 and 2 are the state before the fixes, when GraphWard asked too rarely (77%).

Most of these tickets were used to improve GraphWard, so read "What this does and does not show" before quoting a number.

Eight hard tasks (four logic, four cross-file) on a small backend written for this benchmark, graded by hidden tests. Models: Haiku 5.5, Sonnet 5.5 and Opus 5.5 at low effort. Everything ran in Claude Code 2.1.330.

## 1. The full specification in the prompt (plain Claude Code, 1 run per task)

| | Solved completely | Hidden checks passed | Cost per task |
|---|---|---|---|
| Haiku | 7/8 | 99.3% | $0.035 |
| Sonnet | 7/8 | 99.4% | $0.186 |
| Opus | 8/8 | 100% | $0.340 |

GraphWard was not run here: plain Haiku is already within one task of Opus, so nothing could be shown.

## 2. The same work as a short ticket (6 tasks)

The ticket names the functions and fields and leaves the detailed rules out. A simulated user knows them and answers only what it is asked.

| | Runs | Checks passed | Solved completely | Rules drawn out by questions | Cost per task |
|---|---|---|---|---|---|
| Haiku, plain | 12 | 72% | 0 | 6% | $0.033 |
| **Haiku + GraphWard** | 12 | **77%** | 2 | 28% | $0.037 |
| Haiku, told "Ask me whatever you need" | 12 | **90%** | 4 | 82% | $0.044 |
| Sonnet, plain | 6 | 75% | 1 | 0% | $0.214 |
| **Sonnet + GraphWard** | 6 | **75%** | 1 | 13% | $0.230 |
| Opus, plain | 6 | 75% | 1 | 3% | $0.419 |
| Opus, told to ask | 6 | **91%** | 3 | 81% | $0.484 |

- **Asking matters more than the model.** Haiku that asks (90%) is level with Opus that asks (91%) at a tenth of the cost, and ahead of Opus that guesses (75%).
- **GraphWard's gain is small and uneven:** 5 points on Haiku, none on Sonnet. With this few runs, neither is a proven difference.
- **GraphWard asked in 6 of 18 runs.** Those scored 93%, the other 12 scored 68%. Most of the 6 are the two tasks x4 and x6, so part of that difference is the task.
- **Why it did not ask, on the two tuning tickets that were looked into:** x3 was routed as a question ("no change is clearly requested"); x1 was routed as a bug fix, because of the words "can't be read" and "error", and the agent was told to make the change directly. (An earlier version of this report said x1 was taken for a database change that needs approval. That came from a check with the wrong settings.) In one x3 run Haiku opened the spec session and then skipped its questions.

## What would count as success

GraphWard makes Haiku ask without being told, and Haiku + GraphWard gets level with "told to ask" (about 90%) on tickets it was not tuned on.

## 3. After the first fix (commit 931e1fa, frozen before the held-out runs)

GraphWard now recognises "Let `x` take…" tickets, asks about the request's own rules first and keeps the answers it could match. Haiku, 2 runs per ticket, checks passed:

| | GraphWard before | GraphWard after | Plain, told to ask |
|---|---|---|---|
| Tuning tickets x1, x3 | 69% | **93%** | 86% |
| Held-out tickets x2, x4, x6, x8 | 82% | **78%** | 92% |
| All six | 77% | **83%** | 90% |

The gain is on the tuning tickets only. On x4 and x6 it asked 6 to 13 questions and passed 96%; on x2 and x8 it asked nothing in any run and passed 60%. The questions work; recognising the ticket does not generalise yet. From here on x2 and x8 are tuning tickets.

## 4. After the second fix (commit 17f75a8)

GraphWard now recognises a wide request by how much it names and how few rules it states, instead of by its wording. All six tickets get questions. x2 and x8 were run again; x1, x3, x4 and x6 are the runs of section 3, because nothing changed for them (same route, same instructions, same questions step).

| 6 tickets | Runs | Checks passed | Solved completely | Questions | Rules drawn out | Agent cost | Minutes |
|---|---|---|---|---|---|---|---|
| Haiku, plain | 12 | 72% | 0 | 0.9 | 6% | $0.033 | 1.7 |
| Haiku + GraphWard before | 12 | 77% | 2 | 2.1 | 28% | $0.037 | 1.8 |
| **Haiku + GraphWard now** | 12 | **95%** | 5 | 11.7 | 94% | $0.062 | 3.0 |
| Haiku, told "Ask me whatever you need" | 12 | 90% | 4 | 9.5 | 82% | $0.044 | 2.5 |
| Opus (low effort), plain | 6 | 75% | 1 | 0.5 | 3% | $0.419 | 1.3 |
| Opus (low effort), told to ask | 6 | 91% | 3 | 5.3 | 81% | $0.484 | 1.5 |

What this does and does not show:

- **What to ask generalises, as far as tested.** The questions step was tuned on x1 and x3 only and frozen before the others ran. On x2, x4, x6 and x8 it passed 96% (8 runs).
- **When to ask is shown without a model only.** x2 and x8 were used to widen the recognition, so their new runs are not held out for that. On 48 other short requests (`benchmark/triage/tickets.mjs`), 22 of 24 wide ones are recognised, 9 before; in the half set aside 10 of 12, 5 before. The same author wrote them.
- **Being level with "told to ask" is the claim, not beating it.** 95% against 90% and 91% is within chance for this many runs.
- **It costs the user time:** about 12 questions per ticket, twice as many as Opus asks.
- Sonnet and Opus with the new version were not run.

## Corrections made after seeing scores

Both are faults of the tests, and every kept run of every arm was graded again.

1. x8: a helper looked at `lines` in every test, so one misreading failed 15 of 17 checks. This lowered GraphWard's lead.
2. x3: the ticket does not say where `changes` goes. Two GraphWard runs used a third argument and scored as if nothing was built. Both readings are now accepted. This raised GraphWard's score.

## Limits

- 1 or 2 runs per cell. Differences below about 10 points should not be quoted.
- Opus ran at low effort; its plain score at normal effort may be higher.
- The project is small (about 30 files), so finding code in a large codebase was not tested.
- The tickets, tests and simulated user's rules have one author, who also works on GraphWard.
- x2, x4, x6 and x8 are held out: their transcripts were not read. Only their failed check names, returned values and question counts were.

## Running it

```bash
node benchmark/hard-2026-12/selfcheck.mjs      # the graders, no model
AB_GIT_SOURCE=<a git copy of project/> node benchmark/ab-2026-11/run.mjs prepare $S
AB_TASKS_FILE=benchmark/hard-2026-12/tasks.mjs AB_ARMS=baseline,graphward AB_MODEL=claude-haiku-5-5 node benchmark/ab-2026-11/matrix.mjs $S 2
SPEC_SCENARIOS_FILE=benchmark/hard-2026-12/scenarios.mjs AB_MODEL=claude-haiku-5-5 node benchmark/spec-2026-12/run.mjs one $S graphward x3_proration 1
node benchmark/hard-2026-12/summarize-tickets.mjs haiku=$S
```
