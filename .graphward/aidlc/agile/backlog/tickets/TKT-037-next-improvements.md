# TKT-037 · Build the December improvement plan

- Feature: FEAT-014
- Status: done (2026-12-21); awaiting the user's benchmark (benchmark/GOAL-CHECK-2026-12.md, sections B–F)
- Type: improvement
- Estimate: L
- Risk: medium. The new hooks (SubagentStart, edit audit, early verify) add work to every session. Each can be turned off.
- Depends On: TKT-036
- Plan: docs/plans/2026-12-next-improvements.md
- Files Likely Affected: `src/hooks/index.ts`, `src/hooks/{signature-guard,task-state,edit-audit}.ts`, `src/verify/{observed-run,index,progress}.ts`, `src/context/{prompt-context,graph-rank}.ts`, `src/graph/{index,parsers/scip-index}.ts`, `benchmark/{ab-2026-11,retrieval}/`, and their tests.

## Acceptance Criteria

- Stop does not rerun tests that the agent's own passing run covered on the same bytes. The affected tests start before Stop.
- Competitor tools can be run as A/B arms with their setup timed apart.
- The context pack can be scored without a model, on a tune half and a held-out half.
- After an edit, the agent learns which callers still use a changed or removed function.
- Sub-agents get the context pack for their own task.
- The task state comes back after compaction.
- The pack is ranked by graph distance. It is tuned on the tune half only and is not worse on the held-out half for recall and any-hit.
- SCIP call edges are read when an index exists. Stale documents are skipped.
- The audit rules run on the lines an edit changed.
- The affected tests pass. The user runs the agent benchmarks.

## Result

| Item | Commit |
|---|---|
| Stop reuse and early verify | `c19288d` |
| Competitor arms | `d0cca9f` |
| Retrieval benchmark | `787b095` |
| Callers left behind | `b72d59f` |
| Sub-agent context | `83dbb0d` |
| Compaction state | `2af2fcf` |
| Graph ranking | `f2cf53f` |
| SCIP call edges | `89a1aef` |
| Audit on changed lines | `6b49466` |

Retrieval benchmark results:

| Half | Recall | Hit@1 | Any hit |
|---|---|---|---|
| Tune, before → after | 57% → 63% | 49% → 57% | 82% → 84% |
| Held out, before → after | 62% → 65% | 50% → 44% | 78% → 83% |

On the held-out half, the hit@1 drop is one item of 18.

No agent runs were done here. The edit audit costs about 0.2–0.4 s per JS/TS edit. No SCIP indexer was installed, so SCIP was tested only with a hand-encoded index.
