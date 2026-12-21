# Audit Log
<!-- freshness: last_checked=2026-07-13 -->

Append-only chronological log of decisions, tool checks, and transitions.

## 2026-07-13 — Initialization

| Time | Event | Detail |
|---|---|---|
| T0 | Command invoked | `/initialize-graphward` (Claude Code) |
| T1 | Seed step run | `npx gw user-profile .` → profile written to `.graphward/memory/users/vinithkarthi100_gmail_com/user-intelligence.md`; 5 commits analysed; primary language MD; test preference "always" |
| T2 | Seed step run | `npx gw freshness .` → 1 document scanned (pre-existing `dependency-graph.json` only); drift decision "Proceed" |
| T3 | Seed step run | `npx gw git-analysis .` → 17 commits in last 90 days; 20 hotspots; 30 coupled pairs; report at `.graphward/reports/GIT-intelligence.md` |
| T4 | Discovery | Read src/cli, src/types, src/mcp, src/graph (index/schema/builders/parsers), src/adapters, src/installer, src/hooks, src/gates (all 5 files), src/claims, src/context, src/freshness, src/git-analysis, src/user-profile, src/telemetry, src/manifest, src/validation, src/templates, src/installer/blocks, src/visualizer (partial), package.json, tsconfig.json, .gitignore, .github/workflows, README.md (partial), aidlc-lifecycle-engine/SKILL.md, graph-engine/SKILL.md, change-history-engine/SKILL.md |
| T5 | Verification | `grep -rn "TODO\|FIXME\|XXX" src/` run directly — confirmed no genuine debt markers (2 false positives documented) |
| T6 | Knowledge base written | 16 documents (00-project-overview through 15-validation-report) |
| T7 | Memory written | 5 documents (architecture-decisions, business-rules, coding-patterns, project-constraints, technology-decisions) |
| T8 | Context written | 6 documents (module-map, service-map, runtime-map, critical-paths, dangerous-areas, dependency-map) |
| T9 | Events written | 5 documents (api-changed, schema-changed, auth-changed, feature-added, infrastructure-changed) |
| T10 | Graph built | `npx gw map .` → 61 nodes, 63 edges, 42 source files scanned; real dependency-graph.json overwritten (pre-existing one was seeded from an earlier install-time run) |
| T11 | Graphs hand-authored | service-graph.json, runtime-graph.json, business-flow-graph.json written from direct source evidence; all 4 JSON files validated with `node -e "JSON.parse(...)"` |
| T12 | Architecture map written | architecture-map.md — Mermaid diagrams derived from the 4 JSON graphs |
| T13 | AI-DLC state initialized | This audit log, aidlc-state.md, open-questions.md, execution-plan.md, checkpoints.md |

## Decisions Made

- **Workspace classified brownfield** (see aidlc-state.md) — based on existing 29-file source tree, published npm version 2.3.0, and multi-phase git history.
- **No epic/feature backlog decomposed** — initialization scope only; `agile/backlog/` left empty pending an explicit `decompose-backlog` invocation.
- **Confidence levels assigned per-document** in `15-validation-report.md` rather than a single blanket confidence claim — two files (`token-optimizer.ts`, `visualizer/index.ts`) were only partially read and are flagged accordingly.

## Unknowns

- N/A — this log reflects only actions actually taken this session.

## 2026-09-02 — EPIC-001 approval and construction start

| Event | Detail |
|---|---|
| User approval | User supplied the complete revised plan and explicitly instructed `PLEASE IMPLEMENT THIS PLAN`; FEAT-001 through FEAT-005 are recorded approved. |
| Baseline validation | 154 maintained unit tests and 11 integration tests passed before implementation; package dry-run passed using a temporary npm cache. |
| Freshness gate | Current freshness returned `Block implementation`; 49/77 KB references drifted and claims were empty. The approved plan explicitly replaces stale trust with source verification and post-edit regeneration. |
| Impact | Current graph impact was captured for setup, context, graph, installer, MCP, CLI, validation, and templates. Existing graph pollution from ignored benchmark/build files was confirmed. |
| Safety boundary | Existing user-owned `package.json`, `benchmark/`, and `scripts/` changes will be preserved. No administrator prerequisite is installed silently and no dead export is removed without proof. |

## 2026-09-03 — Issue Tracker Sync

| Event | Detail |
|---|---|
| Tracker resolution | GitHub remote detected (`vinideep/graphward`). |
| Backlog scanned | 1 Epic (`EPIC-001`), 5 Features (`FEAT-001` to `FEAT-005`), 10 Tickets (`TKT-001` to `TKT-010`). |
| Sync mapping | Recorded in `.graphward/aidlc/agile/backlog/sync/tracker-sync-map.md` (status: pending, 16 items ready for GitHub Issue publication). |

## 2026-10-10 — explicit autorouter rollback and repair planning

User requested reverting the last two commits and a complete reliability repair plan. IMP-010 recorded scope before mutation. Exact original dirty files and patch were preserved with verified hashes. Revert commits a602021 and a4a0ba1 restore the predecessor product tree. Clean build/default437 and integration16 checks pass. Scoped native graph/brief/derived-claim sync ran; 490/490 claims verify. Doctor still reports18 errors; direct launch remains0644; strict SDK MCP initialization and unknown-command rejection failed and are added to R5. The generated probe-only routing directory was cleaned. PLAN-011 defines R1–R6 and A0–A14; no repair completion, publication, provider index freshness or actual Codex acceptance is claimed. Detailed evidence: construction/autorouter-rollback/build-and-test/build-and-test-summary.md and reports/rollback-2026-10-10/.

- 2026-10-11: User explicitly requested implementation of the complete A–F plan. Preserved preexisting changes; baseline 437/437; IMP-012 computed impact recorded. Started sequential construction through installed engineering-orchestrator.

## 2026-10-11 — reliability implementation validation

Root completed sequential A–F product changes after the installed orchestrator's delegated worker hit its account usage limit. Context remains bound to this checkout; exposed external-project CCE MCP tools were not used. Added independent task revisions and native confirmation observation, read-only retrieval, bounded preparation, fresh Graphify staging, exact runtime registration, compiler-backed resolution, per-document complete-source evidence, owned locks and measured-only evaluation. Full maintained regression and exact-candidate native qualification are in progress; no native discovery or accuracy is inferred from rendered files.

### Final local verification and native review

Final source-stable byte-bound verification passes 488/488. Actual pinned Graphify ancestor ignore pruning and default `.` context scope rejection were repaired and regressed. Both providers refreshed locally. Exact candidate Claude native canary passes all three scenarios with accepted provider contribution and denied unapproved Write. Following explicit user authorization, native Codex hooks/list confirms all five checkout hooks trusted and enabled; no trust or permission bypass used. Qualification explicitly fails on unavailable current-candidate Codex/Antigravity and held-out measurements. No publication, push, global settings or external-project edits.

## 2026-10-18 — measurement foundation approval

The user approved Phase 0/1 and sent the exact revision-2 challenge; native readiness reports host-observed confirmation. Context preparation c3beec56-375a-4ea1-8ffa-dcf848daaa55 made both providers current with no fallback decision. Excluded stale prose and contested graph relationships remain explicit limits. IMP-016 preceded product edits. Starting 17 paths (12 product source/tests) were copied with manifest SHA256 4b3381b76ad67660fa23ee0439b00720d0cc636cd1d63e0f3fa6e47ee474a057. Pre-edit verify passed npm test in 169436 ms. FEAT-006 is approved; later phases, paid experiments, release changes and external updates are not. No commit, stash, reset or trust bypass.

## 2026-10-18 — IMP-016 local validation

Phase 0/1 implemented. Integrated focused 44/44 and full real verify 578/578 pass, no failures/skips; 24 changed paths covered. Independent review findings fixed and regression-tested. Original 12 product source/test bytes, index and HEAD preserve against anchored baseline. Existing release scripts unchanged. Providers/index/graph/claims synchronized; 556/556 claims verify and new measurement knowledge verifies. Global validation remains needs-attention because 9 pre-existing documents are unverified (46 stale/unrecorded references, 5 relocated). FEAT-006 stays in-review; tickets 11–13 done. No efficacy, native-host, CI or release qualification is inferred.

## 2026-10-19 — IMP-017 / FEAT-007 local completion

Native revision2 confirmation and current provider context preceded source edits. Source-verified old knowledge drift was repaired, baseline578 passed, archive was pinned, and named graphward plus a disjoint renderer owner implemented the bounded unit. Independent review findings were corrected; integrated focused120, full594 and final independent11 checks passed. Combined validation/construction gate passed, citations472 and claims560 current, freshness Proceed38.301outside-scope paths and6foundation hashes preserved. No source drift during checks, no commit/push/deploy/global update or real experiment. CHG-008 and the Phase2 implementation report retain namespace, receipt/budget and qualification limits.

AI-DLC: Construction -> Validated -> Complete (Phase2 local unit).

## AUDIT-REPAIR-20261026 — local completion, 2026-10-27

All45audited corrections applied as81owned product paths after frozen candidate validation. Candidate and original-root full suites658/658; integration16/16; replay36/36; deterministic validation and Construction exit pass.37affected canonical artifacts synchronized,152citations and603claims verified, freshness Proceed. Exact evidence/limits: `.graphward/reports/repairs-2026-10-26/DELIVERY.md`. Existing installedmanifest1.3.1/1.3.3drift and desktop MCP reconnect remain activation work; no native/remote/outcome claim.

AI-DLC: Construction -> Local repairs verified and synchronized -> Complete locally

## 2026-12-07 · EPIC-003 decomposition

The user accepted the strategic brief and requested implementation. The brief specifies fresh-clone sequential handoffs, scoring after implementation and review, and independent reproduction before a public claim. FEAT-008 through FEAT-011 were decomposed with pending approvals. The portable handoff is downstream of the current baseline.

## 2026-12-07 · EPIC-003 parked, EPIC-004 proposed

The maintainer reviewed EPIC-003 and parked it. The handoff packet lives in gitignored `.graphward/flight/`, so the fresh-clone baseline is already known. Six of eight tickets need participants or an independent team, and the epic does not serve the product goal. TKT-025 (portable handoff packet) stays open under a rescoped FEAT-009. A model-free probe found triage routes 17 of 36 unseen phrasings as expected, so EPIC-004 (FEAT-012, FEAT-013, TKT-026–028) was proposed with FEAT-012 awaiting approval. The value-clash check, the plain-ask benchmark arm and the comment-only Stop skip were found already implemented.

## 2026-12-07 · FEAT-012 approved

The maintainer approved FEAT-012 and asked to start TKT-026.

## 2026-12-07 · TKT-026 done

Added `benchmark/triage/` (corpus.json, lib.mjs, run.mjs, README.md, REPORT.md) and the `npm run benchmark:triage` script. The corpus has 300 prompts: 264 real GitHub issues from uv, ripgrep, prettier, vite, excalidraw, gitea and bat, plus 36 probe prompts. All were labelled before triage was run on them. A hash-based split put 152 in a frozen held-out half (sha256 1a2f66a6…). Baseline on held-out: accuracy 28%, spec recall 35%, fix→spec 21%, question→edit 29%. All 11 spec-benchmark prompts still route to spec. No product source changed. TKT-027 is ready.

## 2026-12-07 · TKT-027 done

Added `requestSignals` to `src/aidlc/triage.ts`, which reads question, capability, defect and chore signals, and rerouted triage with them. Added a conditional line for statements that name no request. `src/routing/catalog.ts` no longer reads a leading `verb.`/`verb(` identifier as a request. Rules were tuned on the tune half; held-out was measured once: accuracy 28%→80%, spec recall 35%→85%, fix→spec 21%→2%, question→edit unchanged at 2 of 7 (target ≤5% missed). All 11 spec-benchmark prompts still route to spec. Tests: 66 pass in triage, task-gate-auto, spec-session, stop-loop, lean-defaults and workflow-mode, and 259 pass in the 18 routing and context test files. `npm run build` updated `dist/`, which ~/personal/AI/algo-trading's hooks load directly.

## 2026-12-07 · FEAT-013 approved

The maintainer asked to commit and run, which approves FEAT-013 and the 15-run spend for TKT-028.

## 2026-12-07 · TKT-028 done, FEAT-013 done

Round 6 of the spec benchmark: s7–s11, one run per cell, on `55c4fd0`. Hidden tests passed: plain 38%, plain told to ask first 96% ($0.41, 7.4 min), GraphWard 96% ($0.32, 2.4 min). The s8 hidden test passed an extra folder argument that no requirement mentions. It was fixed, and the three s8 runs were re-graded from their kept folders. The harness can now prepare a checkout with no local `.claude/` when `AB_REINSTALL=1` is set.

## 2026-12-08 · TKT-029 and TKT-030 done

The maintainer asked to start both.
- **TKT-029:** the spec reminder now reads shell edits wrapped in other commands, the s7 skip in round 6.
- **TKT-030:** 67 question-labelled issues were added to the tune half. A new question signal took tune question → edit from 27% to 14%. Held-out is unchanged at 2 of 7, so that EPIC-004 target is still missed.
- The project name `ripgrep` was removed from a TKT-027 rule.

## 2026-12-08 · FEAT-014 approved, TKT-031 done

The maintainer asked to start the grounded questions work, which approves FEAT-014.
- Added `behaviourQuestions` to `src/spec/grounding.ts` (`86ab408`).
- Spec round 7 ran on three fresh real requests (s12–s14), one run per cell. Hidden tests: plain + ask 100% ($0.33, 3.5 min), GraphWard 75% ($0.25, 1.6 min).
- No measurable gain from the new questions: plain + ask asked equally grounded ones.
- GraphWard missed s12 because triage routed it to the answer lane.
- The s14 hidden test raced with detached browser launches. It was fixed and all six runs were re-graded.

## 2026-12-08 · TKT-032 done

The maintainer asked to fix the s12 routing miss from round 7.
- 68 enhancement-labelled issues were added to the triage tune half.
- `CAPABILITY_REQUEST` now reads more change verbs, "<thing> should <do>" titles, named new options and "would help". Chat reads and questions are guarded.
- Held-out: accuracy 80% → 81%, spec recall 85% → 88%, fix→spec 2%, no new misses. All 14 spec-benchmark prompts route to spec.
- Tests: 126 pass across the 11 triage and routing test files.
- `npm run build` updated `dist/`, which ~/personal/AI/algo-trading's hooks load directly.

## 2026-12-09 · TKT-033 done

The maintainer asked for three runs per cell on s7–s14 (GraphWard against plain + ask), resumed after the weekly usage limit reset.
- Hidden tests: plain + ask 96.3%, GraphWard 96.9%. No accuracy gap; every miss is exact output wording.
- GraphWard took 52% less time (2.9 against 6.1 minutes); cost is level ($0.346 against $0.343).
- The harness now flags runs cut short by an API error (`apiError`, exit 3) and the summary leaves them out.

## 2026-12-14 · TKT-034 done

The maintainer asked to start the output-wording question with fresh real issues.
- The spec session now has the agent quote every new or changed output line before the final yes (`cc378fa`).
- Held-out s15 (jrnl#1454) and s16 (cli/cli#11903) were added (`fb7bddf`).
- Round 9, n=2: plain + ask 87.5%, GraphWard 35%. GraphWard asked nothing: s15 routed to the answer lane, and in s16 the agent ignored the spec lane. The rule was not exercised.

## 2026-12-14 · TKT-035 done

The maintainer approved a one-time Stop send-back for spec-lane turns built without questions; the user approves nothing.
- `77bccdc`: Stop blocks once when a spec or clarify prompt ends with source edits, no AskUserQuestion and no spec session.
- s16 GraphWard, n=2: 0.50 → 0.75. Both runs asked after the send-back and got the exact message; cost $0.22 against $0.15.

## 2026-12-21 · TKT-036 done

The maintainer asked to fix the weak spots and leave the benchmarks to them.
- Routing, an edit-time send-back, the setting detector and context-pack precision: `cd1f4f8`, `e4c5cb2`, `09b0e76`, `5c76b33`.
- No model benchmark was run here. Requirements: benchmark/GOAL-CHECK-2026-12.md.

## 2026-12-21 · TKT-037 done

The maintainer asked for every item in docs/plans/2026-12-next-improvements.md at once.
- Nine commits, from `c19288d` to `6b49466`. Each item can be turned off in config.
- Retrieval benchmark: tune recall went from 57% to 63%, and held-out recall from 62% to 65%.
- No model benchmark was run here. The goal check gains section E (retrieval) and section F (competitor arms).
