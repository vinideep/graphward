# What to improve next, December 2026

The question: what would make GraphWard stronger than the other tools that give coding agents codebase context? This is an analysis only. Nothing here has been built or measured yet.

## Where GraphWard stands

### Our own measurements

These are against plain Claude Code on the same tasks.

| Work | Result | Source |
|---|---|---|
| Exploration questions | −30% to −65% tokens, same accuracy | rounds 5, 13 |
| All A/B tasks t1–t9, this repository | −37% to −38% tokens, −40% to −45% cost, −58% to −76% time; 90–100% pass vs 80–89% for plain (the gap is the vague task) | round 15 |
| The same without the vague task (t1–t8) | **only −13% tokens on Sonnet**; −25% on Haiku and Opus | round 15 |
| Another repository (o1–o4) | −29% to −32% tokens, +3 s | round 15 |
| Bug fix, rename, per task | 60–105 s **slower**, because Stop runs the affected tests (round 15 kept no per-task times) | round 13 |
| Vague features | 74% vs 36% hidden-test score; level with plain told "ask me" | spec rounds 8–9 |
| Held-out vague features | lost round 9 (wording) | spec round 9 |
| Audit | 12/12 for both; no recall edge | audit-2026-12 |
| Graph tools (`who_calls`, `find_symbol`) | agents never call them unprompted; all graph value comes from context the hooks inject | rounds 5–15 |

### What the others offer

Almost every number below is the vendor's own claim, and none was measured against GraphWard.

| Tool | What it does | Claimed result |
|---|---|---|
| [Claude Context](https://glama.ai/mcp/servers/@zilliztech/claude-context/blob/2484ae29b3a9c92815f1524cbb9924b3e241ec17/evaluation/README.md) (Zilliz) | Hybrid BM25 + vector code search over MCP | −39.4% tokens, −36.3% tool calls |
| [Augment Context Engine MCP](https://www.augmentcode.com/changelog/context-engine-mcp-in-ga) | Trained semantic retrieval, local or hosted, across repositories | +70–80% quality on 300 Elasticsearch PRs; −32% tokens |
| [Cursor semantic search](https://cursor.com/blog/semsearch) | Trained embeddings next to grep | +12.5% answer accuracy; grep plus semantic beats either alone |
| [Serena](https://pkg.go.dev/github.com/oraios/serena), [Claude Code LSP plugins](https://code.claude.com/docs/en/plugins/code-intelligence) | Language-server symbols: definition, references, live diagnostics | qualitative only |
| [Aider repo map](https://deepwiki.com/Aider-AI/aider/4.1-repository-mapping) | Tree-sitter graph ranked by personalised PageRank from the files in the chat, fitted to a token budget | not stated |
| [codebase-memory-mcp](https://arxiv.org/abs/2603.27277) | Tree-sitter graph of 66 languages in SQLite, 14 query tools | matches or beats an explorer agent on 19 of 31 languages |
| [GitHub Spec Kit](https://github.blog/ai-and-ml/generative-ai/spec-driven-development-with-ai-get-started-with-a-new-open-source-toolkit/), Kiro | Spec, then plan, then tasks, stored as markdown | not stated |
| [Greptile](https://www.greptile.com/benchmarks), CodeRabbit | Review with a whole-repository index | 51–61% F1 on Martian's review benchmark |

### What only GraphWard does

The others are **tools the agent has to choose to call**. GraphWard **acts through hooks**:
- it adds context before the agent searches;
- it asks before a vague feature is built;
- it lists importers and tests before an edit;
- it runs the affected tests before the turn ends.

Our own runs show why this matters: agents left the graph tools unused, and every saving came from what the hooks added. So the advantage to build on is **pushing the right fact at the right moment**, not adding more tools.

## Gaps, ranked

The rank is by how much each gap matters to the goal, judged per task type (≥30% saving, no accuracy loss, nothing >10% worse), against the effort.

### P1. Bug fixes and renames are likely slower than plain Claude Code

- **Evidence:** in round 13, the bug fix took 91 s vs 28 s for plain, and the rename 117 s vs 59 s. That fails the "nothing >10% worse" rule. Round 15 was faster overall, because plain agents there ran the whole suite, but it kept no per-task times, so this may still fail. Comment-only edits already skip verification (`331d4a4`); code edits do not.
- **Cause:** Stop builds and runs the affected tests itself. Often the agent has just run the same tests. GraphWard records the agent's test commands (`validationCommands` in `src/hooks/index.ts`) but never uses them.
- **Fix:**
  1. **Reuse the agent's own passing run.** Record it when the agent ran a command after its last edit that covers the affected tests and exited 0. Bind it to the content hashes at that moment; Stop then accepts it without rerunning. Any later edit makes it invalid.
  2. **Start early.** Start the affected tests in the background after an edit, once no further edit has come for a few seconds. Stop then usually finds the result ready (the background `gw verify` path already exists).
- **Expected effect:** t2 and t3 time falls to within 10% of plain, with the same safety net.
- **Effort:** S–M.
- **Checking it costs nothing:** a unit test can drive the hook events.

### P1. No competitor in the benchmark

- **Gap:** "better than the others" cannot be shown today. The harness has only plain, GraphWard, and GraphWard without hooks.
- **Fix:** add a competitor arm to `benchmark/ab-2026-11/run.mjs`. It would be plain Claude Code plus any MCP server, given as an environment variable such as `AB_ARM_MCP='{"name":"claude-context","command":…}'`. That covers Claude Context, Serena, codebase-memory-mcp, or Claude Code's LSP plugin.
- **Effort:** S. I write the harness code; you run it.

### P1. Retrieval can only be judged with agent runs

- **Gap:** every change to the context pack is measured with paid agent runs.
- **Fix:** a model-free retrieval benchmark, like Cursor's Context Bench.
  - Prompts come with the files and lines a correct answer needs, taken from the A/B tasks, the spec scenarios and past commits ("this commit's message → the files it changed").
  - Score recall@k and precision of the pack in about a second, as `benchmark/triage/run.mjs` does for routing, with a tune half and a held-out half.
- **Effort:** S–M. It makes the next item cheap to tune.

### P2. The edit note works per file, not per function

- **Gap:** before an edit, GraphWard names the file's importers and tests (`src/hooks/edit-context.ts`). The graph already holds 3,156 call edges, but they are not used here. LSP tools give exact references, but only when the agent asks.
- **Fix:**
  - **After an edit:** when an edit changes a function's parameters, removes or renames an export, or changes a return shape, list the call sites (file:line) the edit left unchanged. The agent sees them at once, without a build or a language server, in JS, TS and Python alike.
  - **Before an edit:** "`selectAffectedTests` has 14 callers in 6 files" instead of only file importers.
- **Expected effect:** fewer missed callers on renames and signature changes in large repositories, and fewer greps. This is the case where plain agents fail silently.
- **Effort:** M.
- **Model-free check:** planted signature changes in the 5,000-module fixture, scored on whether every broken call site is listed.

### P2. Sub-agents start without context

- **Gap:** Claude Code hands exploration to Explore and general-purpose sub-agents, and they get none of the prompt context. Opus and Fable delegate more than Sonnet, so this gap grows with stronger models.
- **Fix:** add the context to the sub-agent's prompt when the agent starts one. Use the host's SubagentStart context, or rewrite the Task/Agent input in PreToolUse. Check which one Claude Code supports first.
- **Effort:** S–M.

### P2. Compaction loses the task

- **Gap:** after `/compact` or automatic compaction, the agent loses what it learned: the answered questions, the decisions, the files changed, which tests passed. Long sessions are where plain agents slip most.
- **Fix:** when the session restarts after compaction, add a short task state from GraphWard's own records: the request, the answers given, the changed files, the affected tests and whether verification passed.
- **Effort:** S.

### P3. Ranking uses words, not the graph

- **Fix:** rank the pack by personalised PageRank (Aider's method), seeded by the symbols and files the prompt names and by the pins added in `5c76b33`. Code close to the seeds in the call graph then comes before code that only shares words.
- **Do this after** the retrieval benchmark exists, so it can be tuned without agent runs.
- **Effort:** M.

### P3. Precise call edges for Python and the other languages

- **Gap:** only TypeScript and JavaScript are compiler-backed. Python, the backend of algo-trading, uses lexical and tree-sitter edges.
- **Fix:** where a SCIP indexer is installed (scip-python, scip-java, rust-analyzer), read its index through the existing `src/graph/parsers/scip-bridge.ts` path.
- **Effort:** M.

### P4. The audit finds no more than plain Claude Code

- **Fix:** the route rules found 6 of 9 advisories with no model. Point them at the changed lines before Stop, as a cheap local review of the diff, instead of a separate audit run.
- **Effort:** M. Value is uncertain until measured.

## What not to do

- **More MCP tools:** agents do not call them unprompted.
- **Bigger context packs:** the pack is about 350 tokens and the problem was precision, not size.
- **Approval gates:** removed for good.

## Suggested order

1. The P1 items: faster verification, the competitor arm, the retrieval benchmark. They fix the one known pass-rule failure and make "better than the others" measurable.
2. Run the goal check (`benchmark/GOAL-CHECK-2026-12.md`), with the competitor arm added.
3. The P2 items, then P3, each checked first on the model-free benchmarks and then by your agent runs.

## Status, 21 December 2026 (TKT-037)

All nine items are built, each in its own commit on `feat/output-wording-question`. None has been checked with agent runs yet; that is the goal check's job (`benchmark/GOAL-CHECK-2026-12.md`, sections B–F).

| Item | Commit | What was built | Checked so far |
|---|---|---|---|
| P1 faster verification | `c19288d` | Stop reuses the agent's own passing test run on the same bytes. The affected tests start in the background once edits pause for 4 s. | Unit tests only |
| P1 competitor arm | `d0cca9f` | `cmp-<name>` arms from `competitors.json`, with setup timed apart | Harness test |
| P1 retrieval benchmark | `787b095` | `benchmark/retrieval`: 69 items from past commits, tune and held-out halves, about 5 s | It runs; the baseline is recorded |
| P2 edit note per function | `b72d59f` | After an edit, the call sites in other files that still use a changed or removed function | Unit tests |
| P2 sub-agents | `83dbb0d` | SubagentStart gives each sub-agent the context pack for its own task | Unit tests |
| P2 compaction | `2af2fcf` | SessionStart after compaction restores the request, answers, changed files, verification status and stale callers | Unit tests |
| P3 graph ranking | `f2cf53f` | Personalised PageRank over imports and calls, blended at 0.35; tests come after source | Tune half: recall 57→63%, hit@1 49→57%. Held out: recall 62→65%, hit@1 50→44% (one item of 18) |
| P3 SCIP call edges | `89a1aef` | Reads `index.scip` when an indexer wrote one; skips files newer than the index | Unit tests with a hand-encoded index; no indexer was installed here |
| P4 audit on changed lines | `6b49466` | The model-free rules run after each JS/TS edit and report only findings on changed lines | Unit tests; about 0.2–0.4 s per edit |

Open: the agent-run effect of each item, and whether the P4 cost per edit shows in wall time on edit-heavy tasks.
