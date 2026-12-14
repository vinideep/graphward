# Module Map

<!-- Generated from the dependency graph with every graph build; do not edit. -->
(evidence: .graphward/graph/dependency-graph.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=71e6e210133cd59fa264d9b2f101812515dfe999ab90f44e1a4b26248129d663 -->

155 source modules. Purpose is the first sentence of each file's leading comment; importers exclude tests.

## ./
- `fix_commands.cjs` (0 importers)
- `mass_rename_phase2.cjs` (0 importers)
- `mass_rename.cjs` (0 importers)
- `script-rename.mjs` (0 importers)

## bench/
- `replay.mjs` — Derived-fact replay benchmark. (0 importers)

## benchmarks/
- `eval-runner.ts` — Gate 6 consumes measured held-out runs; synthetic outcomes cannot qualify a release. (0 importers)
- `phase1-graph-accuracy.ts` — Phase 1 Gate 1: Graph Accuracy Benchmark (benchmarks/phase1-graph-accuracy.ts) Evaluates GraphWard's compiler-confirmed… (0 importers)
- `phase2-runtime-mapping.ts` — Phase 2 Gate 2: Runtime Mapping Benchmark (benchmarks/phase2-runtime-mapping.ts) Evaluates GraphWard's Runtime Identity… (0 importers)
- `phase3-retrieval-quality.ts` — Phase 3 Gate 3: Retrieval Quality Benchmark (benchmarks/phase3-retrieval-quality.ts) Evaluates GraphWard's Two-Stage Hy… (0 importers)
- `phase4-simulation-accuracy.ts` — Phase 4 Gate 4: Simulation Accuracy Benchmark (benchmarks/phase4-simulation-accuracy.ts) Evaluates GraphWard's Stage 1… (0 importers)
- `phase5-scalability.ts` — Phase 5 Gate 5: Scalability Benchmark (benchmarks/phase5-scalability.ts) Evaluates GraphWard under 100,000+ symbol mono… (0 importers)

## src/
- `templates.ts` (7 importers; tests: `test/adapters.test.mjs`, `test/installer.test.mjs` +6)
- `token-optimizer.ts` — Lossless token optimization for rendered toolkit files. (5 importers; tests: `test/adapters.test.mjs`, `test/context.test.mjs` +2; exports prepareRendered, selectWorkflowMode, generateSkillsIndex, generateSkillBrief +2)
- `types.ts` (12 importers)
- `version.ts` (3 importers; tests: `test/mcp.test.mjs`)

## src/adapters/
- `capabilities.ts` (2 importers)
- `index.ts` (3 importers; tests: `test/adapters.test.mjs`, `test/installer.test.mjs` +4; exports installSurface)
- `qualification.ts` (1 importer; exports hostSupportStatus)

## src/aidlc/
- `backlog-graph.ts` (2 importers)
- `clarification.ts` (3 importers; tests: `test/task-contract-reliability.test.mjs`)
- `gates.ts` (1 importer; tests: `test/audit-authority-regression.test.mjs`, `test/task-contract-reliability.test.mjs`)
- `index.ts` (2 importers; tests: `test/aidlc-clarification.test.mjs`, `test/aidlc-state.test.mjs` +1)
- `scope-suggestion.ts` (2 importers; tests: `test/scope-suggestion.test.mjs`; exports graphNeighbours)
- `state.ts` (3 importers)
- `task-contract.ts` (7 importers; tests: `test/antigravity-prompt.test.mjs`, `test/audit-authority-regression.test.mjs` +7; exports taskGateMode, promptDerivedIneligibility, promptSupportedKind, promptChangeKind +14)
- `triage.ts` (2 importers; tests: `test/task-gate-auto.test.mjs`, `test/triage.test.mjs`; exports requestSignals, concreteChangeKind, explicitAudit, triageInstruction)
- `types.ts` (4 importers)

## src/audit/
- `findings.ts` (2 importers; exports mergeScan, recordFinding, dismissFinding, classifyTestRun +4)
- `index.ts` (3 importers; tests: `test/audit.test.mjs`; exports projectSources, auditScope, auditNote)
- `plan.ts` (1 importer)
- `routes.ts` (1 importer; exports routeInventory, accessRules)
- `rules.ts` (4 importers; exports runRules, inventoryFor)

## src/brief/
- `index.ts` (4 importers; tests: `test/brief-freshness.test.mjs`, `test/module-map.test.mjs` +2; exports readDerivedHashes, generateBrief)
- `module-map.ts` — Module map generated from the code graph. (1 importer; tests: `test/module-map.test.mjs`; exports leadingPurpose)

## src/claims/
- `derive.ts` — Derived facts — statements the tool can RE-COMPUTE, and therefore actually verify. (2 importers; tests: `test/audit-graph-repairs.test.mjs`, `test/claims-derived.test.mjs`; exports factKey, renderFact, deriveFacts)
- `index.ts` — Claim-level knowledge — self-verifying facts about the codebase. (7 importers; tests: `test/audit-graph-repairs.test.mjs`, `test/claims-derived.test.mjs` +4; exports claimKind, hashSpan, addClaim, deriveClaims +2)

## src/cli/
- `app.ts` (1 importer)
- `index.ts` — Thin CLI entry. (0 importers; tests: `test/installer.test.mjs`; exports parseHookArgs)
- `prompt-overwrite.ts` — Interactive conflict prompt for install/update: y, N, a (all) or s (skip all). (2 importers; exports createPromptOverwrite)
- `setup-flow.ts` (1 importer; tests: `test/lean-defaults.test.mjs`; exports runStart, nextSteps, friendlyPhase)
- `ui.ts` (2 importers; tests: `test/cli-ui.test.mjs`; exports PromptCancelled.constructor)

## src/config/
- `index.ts` (22 importers; tests: `test/audit-preservation-regressions.test.mjs`, `test/audit.test.mjs` +4; exports migrateGwConfig, unsetRecommendedHookSettings, chooseRecommendedHookSettings)

## src/context/
- `evidence-policy.ts` (2 importers; tests: `test/retrieval-engine.test.mjs`; exports evaluateEvidencePolicy)
- `index.ts` — get_context — the queryable context pack. (0 importers; tests: `test/claims-derived.test.mjs`, `test/context.test.mjs` +1)
- `orchestrator.ts` (6 importers; tests: `test/audit-graph-repairs.test.mjs`, `test/context-v2.test.mjs` +5; exports classifyRequest, formatEngineeringContext)
- `preparation.ts` (3 importers; tests: `test/audit-authority-regression.test.mjs`, `test/benchmark-friction-fixes.test.mjs` +3; exports readContextPreparation, prepareTaskContext)
- `prompt-context.ts` (2 importers; tests: `test/retrieval-quality.test.mjs`; exports wantsPromptContext, retrievalQuery)
- `skeleton.ts` (1 importer; tests: `test/context-skeleton.test.mjs`, `test/e2e-features.test.mjs` +1; exports generateCodeSkeleton)

## src/coverage-gap/
- `index.ts` (0 importers; tests: `test/audit-graph-repairs.test.mjs`, `test/coverage-gap.test.mjs`)

## src/evidence/
- `index.ts` (8 importers; tests: `test/audit-graph-repairs.test.mjs`, `test/brief-freshness.test.mjs` +10; exports extractAnnotatedPaths, listIntelligenceDocuments, sourceHasher, recordEvidenceHashes +2)

## src/experiment/
- `baseline.ts` (1 importer; exports captureCandidateOwnership, captureExperimentBaseline)
- `candidates.ts` (1 importer)
- `graph-sync.ts` (2 importers)
- `index.ts` (2 importers; tests: `test/experiment.test.mjs`, `test/negative-constraints.test.mjs` +1)
- `ledger.ts` (4 importers)
- `metric.ts` (2 importers)
- `runner.ts` (1 importer; tests: `test/audit-preservation-regressions.test.mjs`)
- `types.ts` (6 importers)
- `workspace.ts` (2 importers)

## src/flight/
- `index.ts` (5 importers; tests: `test/e2e-features.test.mjs`, `test/e2e-scenarios.test.mjs` +3; exports latestOpenFlight)

## src/freshness/
- `index.ts` (3 importers; tests: `test/audit-graph-repairs.test.mjs`, `test/brief-freshness.test.mjs` +2)

## src/gates/
- `api-diff.ts` — api-diff gate — extracts the HTTP API surface (framework route registrations, NestJS-style method decorators, and OpenA… (2 importers; tests: `test/gates.test.mjs`; exports extractApiSurface)
- `api-snapshot.ts` (4 importers; tests: `test/accuracy-gates.test.mjs`, `test/audit-authority-regression.test.mjs` +1)
- `conventions.ts` (1 importer)
- `dead-exports.ts` — dead-exports gate (JS/TS) — flags named exports that are never imported anywhere in the repository. (1 importer; tests: `test/simulation-engine.test.mjs`)
- `env-vars.ts` — env-vars gate — cross-checks environment variables referenced in source against those declared in `.env.example` (and s… (1 importer)
- `index.ts` — Safety gates as code. (14 importers; tests: `test/accuracy-gates.test.mjs`, `test/audit-authority-regression.test.mjs` +2; exports statusFromFindings, walkFiles, gitShow, gitChangedFiles)
- `migration-lint.ts` — migration-lint gate — scans database migration files for operations that are destructive (data loss), locking (producti… (1 importer)
- `review-evidence.ts` (3 importers; tests: `test/accuracy-gates.test.mjs`, `test/audit-authority-regression.test.mjs` +1)
- `rollback-readiness.ts` (1 importer)
- `security-audit.ts` (1 importer)

## src/git-analysis/
- `index.ts` (3 importers; exports computeChurn)

## src/governor/
- `resource-governor.ts` (4 importers; tests: `test/audit-preservation-regressions.test.mjs`, `test/partitioning-and-scip.test.mjs` +1)

## src/graph/
- `calibration.ts` (0 importers; tests: `test/calibration-and-eval.test.mjs`; exports EmpiricalCalibrationModel)
- `index.ts` (18 importers; tests: `test/accuracy.test.mjs`, `test/affected-verification.test.mjs` +27; exports graphNeedsRebuild, graphWorkspaceState, ensureFreshGraph, findSymbol +2)
- `partitioning.ts` (3 importers; tests: `test/audit-graph-repairs.test.mjs`, `test/partitioning-and-scip.test.mjs`; exports HierarchicalGraphPartitioner)
- `provider-evidence.ts` (1 importer; tests: `test/graphify-evidence.test.mjs`, `test/provider-context-reliability.test.mjs`)
- `schema.ts` (29 importers; tests: `src/spec/check.ts`, `src/spec/grounding.ts` +3; exports calculateCalibratedConfidence, generateWhyExplanation)
- `symbol-identity.ts` (22 importers; tests: `test/audit-preservation-regressions.test.mjs`, `test/language-parsers.test.mjs` +1; exports computeSignatureHash, computeDeclarationHash, inferLanguageFromPath, getOverloadQualifiedName +5)
- `trust.ts` (7 importers; exports factualEdge, nodeSourcePath)

## src/graph/builders/
- `dependency.ts` (3 importers; tests: `test/audit-graph-repairs.test.mjs`, `test/graph.test.mjs` +2)

## src/graph/parsers/
- `imports.ts` (1 importer; tests: `test/audit-graph-repairs.test.mjs`, `test/graph-honesty.test.mjs`)
- `interface.ts` (2 importers; tests: `test/language-parsers.test.mjs`)
- `manifest.ts` (1 importer)
- `scan.ts` — Source masking for JS/TS import extraction. (1 importer; tests: `test/graph-honesty.test.mjs`; exports maskSource, literalAt, lineOf)
- `scip-bridge.ts` (0 importers; tests: `test/partitioning-and-scip.test.mjs`; exports ScipBridge)
- `symbols.ts` (1 importer; tests: `test/graph.test.mjs`, `test/multi-repo-accuracy.test.mjs`; exports languageFamily, buildGlobalSymbolTable)
- `tree-sitter.ts` (2 importers; tests: `test/language-parsers.test.mjs`, `test/tree-sitter.test.mjs`)
- `typescript-compiler.ts` (5 importers; tests: `test/typescript-compiler.test.mjs`; exports owningConfig, loadTypeScriptCompiler, discoverTsConfigs, TypeScriptCompilerResolver)

## src/hooks/
- `edit-context.ts` — Pre-edit context: the first time a session edits a source file, tell the agent which modules import it and which tests… (1 importer; tests: `src/spec/check.ts`, `src/spec/grounding.ts` +2; exports editNeighbourhood, editContextFor)
- `git-sync.ts` (0 importers)
- `index.ts` — Hook engine — turns the prose "safety gates" and "environmental backpressure" promises into enforced, deterministic beh… (4 importers; tests: `test/affected-verification.test.mjs`, `test/antigravity-prompt.test.mjs` +19; exports hookCommand, claudeCodeHookSettings, cursorHookSettings, antigravityHookSettings +8)

## src/installer/
- `blocks.ts` (2 importers)
- `index.ts` (3 importers; tests: `test/audit-preservation-regressions.test.mjs`, `test/installer.test.mjs`)
- `json-merge.ts` — Subtree-scoped merging for JSON config the user also owns. (2 importers; tests: `test/host-hook-contracts.test.mjs`, `test/json-merge.test.mjs`; exports mergeHookConfig, hasOurEntries, removeOurEntries)

## src/learning/
- `index.ts` (3 importers; tests: `test/audit-authority-regression.test.mjs`, `test/e2e-features.test.mjs` +3; exports recordLearnedPattern, logUncertaintyEvent, queryProjectMemory)

## src/manifest/
- `index.ts` (3 importers; tests: `test/audit-preservation-regressions.test.mjs`)
- `lock.ts` (10 importers; tests: `test/lock.test.mjs`, `test/task-contract-reliability.test.mjs`)
- `paths.ts` (5 importers; exports containedManagedTarget)
- `secrets-scan-fix.ts` (0 importers)
- `secrets-scan.ts` (2 importers; tests: `test/secrets-scan.test.mjs`)

## src/mcp/
- `cli.ts` (0 importers)
- `compact-report.ts` — MCP responses for validate_change / sync_engineering_knowledge used to carry every verified claim and every gate findin… (1 importer; tests: `test/benchmark-friction-fixes.test.mjs`, `test/task-contract-reliability.test.mjs`; exports compactUnknowns)
- `consolidated.ts` (2 importers; tests: `test/antigravity-prompt.test.mjs`, `test/audit-authority-regression.test.mjs` +11)
- `index.ts` (3 importers; tests: `test/json-merge.test.mjs`, `test/launcher-reliability.test.mjs` +1; exports mcpServerRegistration)
- `presence.ts` (2 importers; tests: `test/spec-session.test.mjs`; exports specSessionAvailable)
- `registry.ts` (1 importer; tests: `test/mcp-registry.test.mjs`)
- `shaper.ts` (2 importers; tests: `test/accuracy.test.mjs`, `test/token-budget.test.mjs`; exports fit, shape, terseNode)
- `tool-profile.ts` — Which MCP tools the server advertises. (1 importer; tests: `test/lean-defaults.test.mjs`)

## src/orchestrators/
- `ask.ts` (1 importer; tests: `test/orchestrators.test.mjs`)
- `change.ts` (3 importers; tests: `test/task-contract-reliability.test.mjs`)
- `health.ts` (2 importers; tests: `test/orchestrators.test.mjs`)
- `initialize.ts` (2 importers; tests: `test/initialize.test.mjs`)
- `setup.ts` (4 importers; tests: `test/audit-preservation-regressions.test.mjs`, `test/lean-defaults.test.mjs` +1; exports detectAllIdes, mcpRegistrationHint)

## src/process/
- `index.ts` (22 importers; tests: `test/audit-preservation-regressions.test.mjs`, `test/launcher-reliability.test.mjs`; exports runProcessSync)

## src/project-files/
- `index.ts` (22 importers; tests: `test/accuracy.test.mjs`, `test/audit-graph-repairs.test.mjs` +2; exports containedFilePath, readApprovedSource)

## src/providers/
- `cce-worker.ts` — Warm CCE search. (1 importer; tests: `test/cce-worker.test.mjs`; exports queryWorker, ensureWorker)
- `cce.ts` (11 importers; tests: `test/accuracy.test.mjs`, `test/benchmark-friction-fixes.test.mjs` +5; exports resolveCceIndex, runCceIndex, activeCceBackgroundJob, clearCceBackgroundJob +1)
- `compatibility.ts` (5 importers)
- `file-hash-cache.ts` (2 importers; tests: `test/incremental-graph.test.mjs`)
- `graphify.ts` (7 importers; tests: `test/provider-context-reliability.test.mjs`; exports runGraphifyExtraction)
- `index.ts` (2 importers; tests: `test/providers.test.mjs`)
- `manager.ts` (9 importers; tests: `test/audit-preservation-regressions.test.mjs`)
- `project-status.ts` (7 importers; tests: `test/cce-relocation.test.mjs`, `test/provider-context-reliability.test.mjs`; exports inspectProjectProviderRuns)
- `types.ts` (10 importers)
- `workspace.ts` (15 importers; tests: `test/audit-graph-repairs.test.mjs`, `test/cce-relocation.test.mjs` +6; exports computeProviderSourceSnapshot, pruneProviderWorkspace)

## src/retrieval/
- `embedding-provider.ts` (2 importers; exports cosineSimilarity, CodeRankEmbedProvider)
- `graph-reranker.ts` (2 importers)
- `hybrid-retriever.ts` (1 importer)
- `index.ts` (1 importer; tests: `test/retrieval-engine.test.mjs`)
- `retrieval-policy.ts` (2 importers; exports RetrievalPolicy)

## src/risk/
- `index.ts` (0 importers; tests: `test/simulation-engine.test.mjs`)
- `risk-engine.ts` (2 importers)

## src/routing/
- `catalog.ts` (5 importers; tests: `test/audit-authority-regression.test.mjs`, `test/skill-routing.test.mjs` +1; exports requestIntent)

## src/runtime/
- `execution-flow.ts` (3 importers; tests: `test/audit-preservation-regressions.test.mjs`)
- `index.ts` (0 importers; tests: `test/runtime-engine.test.mjs`)
- `invocation.ts` (10 importers; tests: `test/audit-runtime-regression.test.mjs`, `test/launcher-reliability.test.mjs` +1; exports quoteShellArgument, resolveRuntimeInvocation)
- `otlp-receiver.ts` (2 importers)
- `privacy-policy.ts` (6 importers)
- `symbol-resolver.ts` (3 importers; exports RuntimeSymbolResolver)
- `tracer.ts` (3 importers)

## src/simulation/
- `change-simulator.ts` (5 importers; exports repositorySimulationGraph)
- `counterfactual-graph.ts` (3 importers; tests: `test/audit-graph-repairs.test.mjs`; exports CounterfactualGraphBranch)
- `index.ts` (0 importers; tests: `test/simulation-engine.test.mjs`)
- `prediction-accuracy.ts` (2 importers)

## src/storage/
- `sqlite-store.ts` (4 importers; tests: `test/audit-preservation-regressions.test.mjs`, `test/sqlite-store.test.mjs`; exports readRuntimeObservations, SqlitePartitionedStore)

## src/telemetry/
- `index.ts` — Observed host usage only. (2 importers; tests: `test/efficiency-evaluation.test.mjs`, `test/telemetry.test.mjs`; exports summarizeTranscript, recordFromTranscript, aggregate, renderReport)

## src/user-profile/
- `index.ts` (1 importer; tests: `test/audit-preservation-regressions.test.mjs`)

## src/validation/
- `index.ts` (3 importers; tests: `test/adapters.test.mjs`, `test/installer.test.mjs`)

## src/verify/
- `git-paths.ts` — Parse git status --porcelain=v1 -z. (2 importers; tests: `test/launcher-reliability.test.mjs`; exports parseGitStatusPaths)
- `impact.ts` (2 importers; tests: `src/spec/grounding.ts`, `src/spec/tickets.ts` +3; exports selectAffectedTests)
- `index.ts` — Verification receipts. (8 importers; tests: `test/affected-verification.test.mjs`, `test/audit-authority-regression.test.mjs` +8; exports isGitWorkTree, detectCheckCommands, affectedTestCommand, checkSpecificationHash +11)
- `progress.ts` — What an interrupted or still-running verification leaves behind: a marker naming the live process and the bytes it is c… (1 importer; exports runningVerification, markRunning, passedChecks)
- `trivial-change.ts` — Comment- and blank-line-only changes cannot change behaviour, so the Stop hook does not build and run tests for them (a… (1 importer; tests: `test/trivial-change.test.mjs`; exports stripComments, commentOnlyChanges)

## src/visualizer/
- `index.ts` (1 importer; tests: `test/audit-preservation-regressions.test.mjs`, `test/visualizer.test.mjs`)
