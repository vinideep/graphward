# Can a smaller model with GraphWard match Opus on hard work? (2026-12-23)

**Not yet.** With a full specification there is no gap worth closing. With a short ticket there is one, and asking questions closes it, but GraphWard asks too rarely.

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
