import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadGwConfig } from "../config/index.js";
import { getEngineeringContext, formatEngineeringContext } from "../context/orchestrator.js";
import { analyzeImpact, ensureFreshGraph, findSymbol, whoCalls, loadExistingGraph } from "../graph/index.js";
import type { DependencyGraph, Snapshot } from "../graph/schema.js";
import { ChangeSimulator, repositorySimulationGraph, type ChangeIntent, type GraphLike } from "../simulation/change-simulator.js";
import { CounterfactualGraphBranch, type PatchDelta } from "../simulation/counterfactual-graph.js";
import { RiskEngine } from "../risk/risk-engine.js";
import { HierarchicalPartitioner } from "../graph/partitioning.js";
import { validateChange, syncEngineeringKnowledge } from "../orchestrators/change.js";
import { GRAPHIFY_GRAPH_PATH } from "../providers/graphify.js";
import { providerStatus } from "../providers/manager.js";
import { searchCodeContext } from "../providers/cce.js";
import { inspectProjectProviderRuns } from "../providers/project-status.js";
import { PROVIDER_NAMES } from "../providers/types.js";
import { generateExperimentCandidates, evaluateExperimentStep, loadExperiments, type EvaluateStepOptions } from "../experiment/index.js";
import { assessPromptClarity, checkPhaseGate, freezeRequirements, loadAidlcState, saveAidlcState, type Phase, type UserDecision, type AidlcState } from "../aidlc/index.js";
import { createSessionHandoff, getSessionHandoff, listActiveFlights } from "../flight/index.js";
import { migrateLegacyRegressionPatterns, promoteLearnedPattern, queryProjectMemory, recordLearnedPattern } from "../learning/index.js";
import { packRows } from "./shaper.js";
import { compactReport, compactUnknowns } from "./compact-report.js";
import { McpToolRegistry } from "./registry.js";
import { prepareTaskContext } from "../context/preparation.js";
import { toCanonicalPath } from "../providers/workspace.js";
import { proposeTask, checkTaskReadiness, bindTaskContext, recordTaskChangeMapping, loadTask } from "../aidlc/task-contract.js";
import { hostSupportStatus } from "../adapters/qualification.js";
import { IDE_IDS, type IdeId } from "../types.js";
import type { PropertySchema } from "./registry.js";
import { runtimeIdentityStatus } from "../runtime/invocation.js";

const rootProperty = { type: "string" as const };
const filesProperty = { type: "array" as const, items: { type: "string" as const } };
const detailProperty = { type: "string" as const, enum: ["summary", "full"], description: "summary (default) keeps every count but lists only non-passing claims, citations and capped gate findings; full returns every row." };

function rootOf(args: Record<string, unknown>, projectRoot: string): string {
  const root = toCanonicalPath(typeof args.root === "string" ? args.root : projectRoot);
  if (root !== toCanonicalPath(projectRoot)) throw new Error("MCP connection is bound to another project; reconnect with the intended project root.");
  return root;
}

export async function createConsolidatedRegistry(projectRoot: string): Promise<McpToolRegistry> {
  const registry = new McpToolRegistry();
  const string: PropertySchema = { type: "string", minLength: 1 };
  const strings: PropertySchema = { type: "array", items: string };
  const contract: PropertySchema = {
    type: "object", additionalProperties: false,
    required: ["kind", "request", "intendedUsers", "behavior", "nonGoals", "acceptanceCriteria", "scope", "constraints", "questions"],
    properties: { kind: { type: "string", enum: ["feature", "fix", "refactor", "chore"] }, request: string, intendedUsers: strings, behavior: { ...strings, minItems: 1 }, nonGoals: strings, acceptanceCriteria: { ...strings, minItems: 1 }, scope: { ...strings, minItems: 1 }, constraints: strings, questions: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "question", "options"], properties: { id: string, question: string, options: strings, answer: string } } } },
  };
  registry.register({ name: "host_support_status", description: "Separate generated configuration from actual host discovery, enabled state, connection, invocation and enforcement qualification. Report potential global skill conflicts.", inputSchema: { type: "object", additionalProperties: false, properties: { root: rootProperty, host: { type: "string", enum: [...IDE_IDS] } } }, handler: async args => hostSupportStatus(rootOf(args, projectRoot), args.host as IdeId | undefined) });
  registry.register({ name: "propose_task_contract", description: "Record complete scope/questions/answers under an independent task revision. This cannot approve itself. Show the contract and exact confirmation challenge to the user, reuse previous decisions, and bind the native host/session.", inputSchema: { type: "object", additionalProperties: false, required: ["contract"], properties: { root: rootProperty, taskId: string, host: string, sessionId: string, contract } }, handler: async args => {
    const root = rootOf(args, projectRoot);
    // GraphWard-suggested scope: report what the proposal misses, and for features/refactors add
    // high-confidence files so the approved scope covers them.
    let contractInput = args.contract as any;
    let scopeAdvice: Record<string, unknown> | undefined;
    try {
      const { suggestScope } = await import("../aidlc/scope-suggestion.js");
      const { scopeMatches, promptDerivedIneligibility, taskGateMode, MAX_PROMPT_DERIVED_SCOPE } = await import("../aidlc/task-contract.js");
      if (contractInput && Array.isArray(contractInput.scope) && typeof contractInput.request === "string") {
        const advice = await suggestScope(root, { request: contractInput.request, behavior: contractInput.behavior ?? [], acceptanceCriteria: contractInput.acceptanceCriteria ?? [], scope: contractInput.scope }, file => contractInput.scope.some((entry: string) => scopeMatches(entry, file)));
        const augmentable = contractInput.kind === "feature" || contractInput.kind === "refactor";
        // Under auto-low-risk a fully specified feature or refactor is confirmed by the user's prompt
        // when its scope fits the prompt-derived limit. Adding six suggestions pushed even a one-file
        // rename past it, so the agent re-proposed ten times; add only what still fits.
        const autoConfirmable = typeof args.host === "string" && typeof args.sessionId === "string" && (await taskGateMode(root)) === "auto-low-risk";
        const room = autoConfirmable ? Math.max(0, MAX_PROMPT_DERIVED_SCOPE - contractInput.scope.length) : 6;
        const added = augmentable ? advice.missing.filter(item => item.confidence === "high" && promptDerivedIneligibility({ ...contractInput, kind: "fix", questions: [], scope: [item.file] }).every(reason => !/sensitive|outside the project/.test(reason))).slice(0, room) : [];
        if (added.length) contractInput = { ...contractInput, scope: [...contractInput.scope, ...added.map(item => item.file)] };
        scopeAdvice = { added: added.map(item => ({ file: item.file, reason: item.reason })), stillMissing: advice.missing.filter(item => !added.includes(item)).map(item => ({ file: item.file, reason: item.reason, confidence: item.confidence })) };
      }
    } catch { /* advice is best-effort */ }
    const proposal = { ...(await proposeTask(root, contractInput, { taskId: args.taskId as string | undefined, host: args.host as string | undefined, sessionId: args.sessionId as string | undefined })), ...(scopeAdvice ? { scopeAdvice } : {}) };
    // Prompt-derived confirmation needs no user round-trip, so prepare and bind context in the
    // same call instead of making the agent call prepare_task_context next.
    if (!proposal.autoConfirmation?.confirmed) return proposal;
    try {
      const preparation = await prepareTaskContext(root, { deferProviders: true, timeoutMs: 40_000 });
      if (["blocked", "cancelled"].includes(preparation.status)) return { ...proposal, contextPrepared: false, next: `Context preparation is ${preparation.status}; call prepare_task_context with taskId.` };
      await bindTaskContext(root, proposal.task.taskId);
      return { ...proposal, contextPrepared: true, next: "Confirmed and context bound: edit within scope now." };
    } catch (error) {
      return { ...proposal, contextPrepared: false, next: `Context could not be prepared automatically (${error instanceof Error ? error.message : String(error)}); call prepare_task_context with taskId.` };
    }
  } });
  registry.register({ name: "record_task_change_mapping", description: "Record requirement-to-change-to-test evidence, including rationale. Entries merge by criterion, so criteria can be mapped incrementally; the result lists criteria still unmapped. Does not claim tests passed.", inputSchema: { type: "object", additionalProperties: false, required: ["taskId", "entries"], properties: { root: rootProperty, taskId: string, entries: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false, required: ["criterion", "files", "tests", "rationale"], properties: { criterion: string, files: { ...strings, minItems: 1 }, tests: { ...strings, minItems: 1 }, rationale: string } } } } }, handler: async args => recordTaskChangeMapping(rootOf(args, projectRoot), args.taskId as string, args.entries as any) });
  registry.register({ name: "get_task_readiness", description: "Check task/project/revision confirmation, scope and current prepared context. Prompt scores and empty documents cannot authorize edits.", inputSchema: { type: "object", additionalProperties: false, properties: { root: rootProperty, taskId: string, host: string, sessionId: string, files: filesProperty, stage: { type: "string", enum: ["requirements", "implementation"] } } }, handler: async args => checkTaskReadiness(rootOf(args, projectRoot), args as any) });
  registry.register({
    name: "prepare_task_context",
    description: "Explicitly refresh installed provider evidence and canonical graph with a bounded local attempt. Never installs dependencies. Degraded status requires a task decision before implementation.",
    inputSchema: { type: "object", additionalProperties: false, properties: { root: rootProperty, taskId: string, retry: { type: "boolean" }, timeoutMs: { type: "number", minimum: 100 } } },
    handler: async (args, context) => {
      const root = rootOf(args, projectRoot);
      const preparation = await prepareTaskContext(root, { retry: args.retry === true, timeoutMs: args.timeoutMs as number | undefined, signal: context?.signal });
      // The bound context pack is persisted on the task; returning it whole here
      // overflowed agent tool-result limits (100K+ chars). Return the decision-relevant receipt.
      const summary = { id: preparation.id, status: preparation.status, requiresDecision: preparation.requiresDecision, sourceGeneration: preparation.sourceGeneration, policy: preparation.policy, providers: preparation.providers.map(run => ({ name: run.name, health: run.health, fallback: run.fallback })), unknowns: compactUnknowns(preparation.unknowns) };
      if (!args.taskId || ["blocked", "cancelled"].includes(preparation.status)) return summary;
      const bound = await bindTaskContext(root, args.taskId as string);
      return {
        preparation: summary,
        task: { taskId: bound.task.taskId, revision: bound.task.revision, revisionHash: bound.task.revisionHash, scope: bound.task.contract.scope },
        context: { classification: bound.context.classification, risk: bound.context.risk, overallConfidence: bound.context.overallConfidence, stopReason: bound.context.stopReason, requiresDecision: bound.context.requiresDecision === true, unknowns: compactUnknowns(bound.context.unknowns, bound.task.contract.scope), conflicts: bound.context.conflicts, tokenAllocation: bound.context.tokenAllocation },
        next: "Context is bound to this task. Call get_task_readiness, then get_engineering_context with a focused task/files for code evidence. Edits inside the confirmed scope keep this context valid.",
      };
    },
  });
  registry.register({
    name: "get_engineering_context",
    description: "Build ContextPackV2 from verified GraphWard knowledge, the canonical normalized graph, and current scoped code evidence. Use this before direct file exploration. format: \"json\" (default, structured pack), \"markdown\" (rendered summary plus unknowns/risk), or \"full\" (both).",
    inputSchema: { type: "object", required: ["task"], additionalProperties: false, properties: { root: rootProperty, task: { type: "string" }, files: filesProperty, budget: { type: "number", minimum: 1 }, format: { type: "string", enum: ["json", "markdown", "full"] } } },
    handler: async (args) => {
      const pack = await getEngineeringContext(rootOf(args, projectRoot), { task: args.task as string, files: args.files as string[] | undefined, budget: args.budget as number | undefined });
      return formatEngineeringContext(pack, args.format === "full" || args.format === "markdown" ? args.format : "json");
    },
  });
  registry.register({
    name: "analyze_change_impact",
    description: "Refresh GraphWard's canonical graph and deterministically analyze direct/indirect impact, tests, risks, and unknowns for changed files.",
    inputSchema: { type: "object", required: ["changedFiles"], additionalProperties: false, properties: { root: rootProperty, changedFiles: filesProperty } },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const freshness = await ensureFreshGraph(root);
      return { freshness, ...(await analyzeImpact(root, args.changedFiles as string[])) };
    },
  });
  registry.register({
    name: "validate_change",
    description: "Run deterministic change validation: impact, all built-in safety gates, claims, knowledge references, and citation freshness.",
    inputSchema: { type: "object", additionalProperties: false, properties: { root: rootProperty, taskId: string, files: filesProperty, base: { type: "string" }, detail: detailProperty } },
    handler: async (args) => {
      const report = await validateChange(rootOf(args, projectRoot), args.files as string[] | undefined, typeof args.base === "string" ? args.base : "HEAD", { taskId: args.taskId as string | undefined });
      return args.detail === "full" ? report : compactReport(report);
    },
  });
  registry.register({
    name: "sync_engineering_knowledge",
    description: "Post-edit synchronization for GraphWard's graph, provider indexes, derived claims, and knowledge health. Canonical prose is flagged for model synthesis rather than silently rewritten.",
    inputSchema: { type: "object", additionalProperties: false, properties: { root: rootProperty, files: filesProperty, detail: detailProperty } },
    handler: async (args) => {
      const report = await syncEngineeringKnowledge(rootOf(args, projectRoot), args.files as string[] | undefined);
      return args.detail === "full" ? report : compactReport(report);
    },
  });
  registry.register({
    name: "provider_status",
    description: "Report pinned Graphify/CCE health, policy, versions, fallbacks, and remediation without installing anything.",
    inputSchema: { type: "object", additionalProperties: false, properties: { root: rootProperty } },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const providerConfig = await loadGwConfig(root);
      const disabled = providerConfig.providers.policy === "native";
      const [binaries, projectRuns] = await Promise.all([
        Promise.all(PROVIDER_NAMES.map((name) => providerStatus(name, { disabled }))),
        inspectProjectProviderRuns(root, { disabled }),
      ]);
      return { policy: providerConfig.providers.policy, requireProviders: providerConfig.providers.requireProviders, binaries, projectRuns, runtime: runtimeIdentityStatus() };
    },
  });

  registry.register({
    name: "generate_experiment_candidates",
    description: "Autoresearch Candidate Generator: Identifies high-leverage optimization candidates (hotspots, fan-in bottlenecks, query boundaries) using code graph and git intelligence.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
        focusFile: { type: "string", description: "Optional file to filter candidates by." },
        topN: { type: "number", minimum: 1, description: "Maximum number of candidate opportunities to return (default 10)." },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      return generateExperimentCandidates(root, {
        focusFile: args.focusFile as string | undefined,
        topN: args.topN as number | undefined,
      });
    },
  });

  registry.register({
    name: "evaluate_experiment_step",
    description: "Autoresearch Step Evaluator: Executes 3-tier verification (safety gates, regression tests, mechanical metric comparison). Retains changes on improvement (KEEP) or safely rolls back on regression (REVERT).",
    inputSchema: {
      type: "object",
      required: ["goal", "hypothesis", "targetFile", "baselineValue", "metricConfig"],
      additionalProperties: false,
      properties: {
        root: rootProperty,
        flightId: { type: "string", description: "Flight id tracking the active modification cycle." },
        goal: { type: "string", description: "Target optimization goal." },
        hypothesis: { type: "string", description: "Specific hypothesis tested by this single change." },
        targetFile: { type: "string", description: "The single file modified during this iteration." },
        targetSymbol: { type: "string", description: "Optional symbol name within the target file." },
        baselineValue: { type: "number", description: "Baseline metric value measured prior to change." },
        metricConfig: {
          type: "object",
          required: ["name", "command", "goal"],
          properties: {
            name: { type: "string" },
            command: { type: "string" },
            parsePattern: { type: "string" },
            goal: { type: "string", enum: ["minimize", "maximize", "target"] },
            targetValue: { type: "number" },
            sampleRuns: { type: "number" },
            tolerancePercent: { type: "number" },
          },
        },
        testCommand: { type: "string", description: "Optional test command to run for Tier 2 verification." },
        skipGates: { type: "boolean", description: "Skip Tier 1 deterministic safety gates (default false)." },
        autoRollback: { type: "boolean", description: "Automatically rollback target files if verdict is REVERT (default true)." },
        commitOnKeep: { type: "boolean", description: "Automatically create a git commit if verdict is KEEP (default false)." },
        useWorktree: { type: "boolean", description: "Run experiment in an isolated git worktree instead of the main workspace. Eliminates risk to uncommitted work (default false)." },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      return evaluateExperimentStep(root, args as unknown as EvaluateStepOptions);
    },
  });

  registry.register({
    name: "get_experiment_history",
    description: "Autoresearch Experiment History: Retrieves past experiment trials, metrics, and outcomes from the Experiment Graph ledger.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
        targetFile: { type: "string", description: "Optional file path to filter historical experiments." },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      return loadExperiments(root, { targetFile: args.targetFile as string | undefined });
    },
  });

  registry.register({
    name: "assess_prompt_clarity",
    description: "Socratic Clarification Gate: Assesses prompt ambiguity, missing non-functional requirements, and architectural trade-offs. Returns targeted multiple-choice options before coding.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      additionalProperties: false,
      properties: {
        prompt: { type: "string", description: "The user's prompt or requirement statement." },
        taskId: string,
        root: rootProperty,
        changedFiles: filesProperty,
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const config = await loadGwConfig(root);
      const { shouldClarify } = await import("../aidlc/clarification.js");
      
      let graph: any = { nodes: [], edges: [], schemaVersion: "1.0", graphType: "dependency", generatedAt: new Date().toISOString(), scope: "project", unknowns: [] };
      try {
        const graphData = await readFile(path.join(root, ".graphward", "graph", "dependency-graph.json"), "utf8");
        graph = JSON.parse(graphData);
      } catch {}
      const memory = await queryProjectMemory(root, {});
      
      const diagnostic = shouldClarify(args.prompt as string, (args.changedFiles as string[] || []), graph, memory, config);
      if (args.taskId) {
        const task = await loadTask(root, args.taskId as string);
        const readiness = await checkTaskReadiness(root, { taskId: args.taskId as string, stage: "requirements" });
        const normalized = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
        if (task && readiness.ready && (normalized(args.prompt as string) === normalized(task.contract.request) || /^(continue|resume|proceed)[.!\s]*$/i.test(args.prompt as string))) {
          return { ...diagnostic, mustClarify: false, questions: [], confirmedTask: task.taskId, revision: task.revision, reason: "Reusing the confirmed requirements for this task; changed intent requires a new revision.", diagnostic };
        }
      }
      return diagnostic;
    },
  });

  registry.register({
    name: "spec_session",
    description: "Grounded question session for a feature or vague request: a decision tree saved under docs/specs/<slug>/. Facts are answered from the repository (with checked file:line evidence), never asked; decisions are asked in rounds of up to four, recommended answer first, until every coverage category is settled. Actions: start, add, resolve, answer, skip, next, confirm, ground, check, tickets. Batch to save round trips: one call may add questions (facts with answer + evidence are settled at once), record answers and skip categories together. start also returns grounding from the code graph: facts (importers, covering tests) to use instead of asking, and suggested questions (blast radius, untested code, terms that name two things).",
    inputSchema: {
      type: "object",
      required: ["action"],
      additionalProperties: false,
      properties: {
        root: rootProperty,
        action: { type: "string", enum: ["start", "add", "resolve", "answer", "skip", "next", "confirm", "ground", "check", "tickets"], description: "start {request, slug?, questions?} · add {slug, questions, answers?, categories?+reason} · resolve {slug, id, answer, evidence} · answer {slug, answers} · skip {slug, id|category|categories, status, reason} · next {slug} · confirm {slug} · ground {slug, query?}: graph facts and suggested questions for the request (or query) · check {slug}: validate docs/specs/<slug>/spec.md against the decisions and the code · tickets {slug, tickets}: write traceable tickets for the spec. Every action returns the next step." },
        query: { type: "string", description: "ground: what to look up instead of the request (e.g. a sub-feature)." },
        tickets: {
          type: "array",
          description: "tickets: tracer-bullet slices of the spec, preparatory refactors first. Each names the REQ ids it delivers; GraphWard adds likely files, covering tests, complexity, order and a parallel-safe flag.",
          items: { type: "object", required: ["title"], additionalProperties: false, properties: {
            id: { type: "string" }, title: { type: "string" }, description: { type: "string" },
            requirements: { type: "array", items: { type: "string" } }, blockedBy: { type: "array", items: { type: "string" } },
            files: { type: "array", items: { type: "string" }, description: "Files it will touch, if known; otherwise found by retrieval." },
            kind: { type: "string", enum: ["slice", "refactor"] },
          } },
        },
        slug: { type: "string", description: "Session id returned by start." },
        request: { type: "string", description: "start: the user's request, verbatim." },
        questions: {
          type: "array",
          description: "add: candidate questions. kind \"fact\" = the repository can answer it (you resolve it, never ask); kind \"decision\" = only the user can (2–4 options, recommended index). category is one of scope, actors, behaviour, data, interfaces, failure, quality, integrations, operations, terminology, done. dependsOn lists ids that must be settled first.",
          items: {
            type: "object",
            required: ["category", "kind", "question"],
            additionalProperties: false,
            properties: {
              id: { type: "string" },
              category: { type: "string" },
              kind: { type: "string", enum: ["fact", "decision"] },
              question: { type: "string" },
              why: { type: "string" },
              dependsOn: { type: "array", items: { type: "string" } },
              options: { type: "array", items: { type: "string" } },
              recommended: { type: "number" },
              answer: { type: "string", description: "Facts only: the answer from the code; settles the fact now (needs evidence)." },
              evidence: { type: "array", items: { type: "object", required: ["path"], additionalProperties: false, properties: { path: { type: "string" }, line: { type: "number" }, note: { type: "string" } } } },
            },
          },
        },
        id: { type: "string", description: "resolve/skip: question id." },
        answer: { type: "string", description: "resolve: the fact as found in the code." },
        evidence: { type: "array", description: "resolve: [{path, line?, note?}] project-relative; checked to exist.", items: { type: "object", required: ["path"], additionalProperties: false, properties: { path: { type: "string" }, line: { type: "number" }, note: { type: "string" } } } },
        answers: { type: "array", description: "answer: [{id, answer, quote?}] with the user's full answer text, not an option letter. Answers given through AskUserQuestion are matched to the user's response; for an answer the user wrote in chat, set quote to their exact words. Answers the user did not give are rejected.", items: { type: "object", required: ["id", "answer"], additionalProperties: false, properties: { id: { type: "string" }, answer: { type: "string" }, quote: { type: "string" } } } },
        category: { type: "string", description: "skip: mark a whole category not applicable." },
        categories: { type: "array", items: { type: "string" }, description: "skip: several categories at once, with one reason." },
        status: { type: "string", enum: ["not-applicable", "deferred"], description: "skip: deferred applies to a question only." },
        reason: { type: "string", description: "skip: why (shown in the summary)." },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const spec = await import("../spec/session.js");
      const { RULE_QUESTIONS } = await import("../spec/ask.js");
      const slug = args.slug as string | undefined;
      const need = () => { if (!slug) throw new Error(`Action "${args.action}" needs the session slug returned by start.`); return slug; };
      // Evidence for a new decision: the two best retrieval hits, so the question can cite what the code does today.
      const findEvidence = async (question: string) => (await searchCodeContext(root, question, [], { topK: 2 })).chunks
        .map(chunk => ({ path: chunk.path, line: chunk.startLine, note: chunk.content.split("\n").find(line => line.trim())?.trim().slice(0, 80) }));
      // Phase 2: the files retrieval finds for the request, then what the graph knows about them.
      const ground = async (text: string) => {
        const { groundRequest } = await import("../spec/grounding.js");
        const chunks = (await searchCodeContext(root, text, [], { topK: 8 })).chunks;
        return groundRequest(root, text, chunks.map(chunk => chunk.path));
      };
      let session;
      let grounding: Awaited<ReturnType<typeof ground>> | undefined;
      switch (args.action) {
        case "ground":
          session = await spec.loadSession(root, need());
          grounding = await ground(typeof args.query === "string" && args.query.trim() ? args.query : session.request);
          break;
        case "start":
          if (typeof args.request !== "string" || !args.request.trim()) throw new Error("start needs the user's request.");
          session = await spec.startSession(root, args.request, slug);
          if (!session.nodes.length) grounding = await ground(session.request).catch(() => undefined);
          break;
        case "add": case "resolve": case "answer": case "skip": session = await spec.loadSession(root, need()); break;
        case "next": session = await spec.loadSession(root, need()); break;
        case "confirm": session = await spec.confirmSession(root, need()); break;
        case "check": {
          const { checkSpec } = await import("../spec/check.js");
          const report = await checkSpec(root, need());
          return { slug, ...report, instruction: report.ok ? (report.trace ? "The spec and tickets agree. Deliver the tickets in order; parallel-safe ones can run side by side." : "The spec passes. For larger work, write tickets with action \"tickets\"; otherwise implement it.") : "Fix every error in spec.md (or settle it in the session), then run check again. Never weaken a requirement just to pass." };
        }
        case "tickets": {
          const { writeTickets } = await import("../spec/tickets.js");
          const findFiles = async (text: string) => (await searchCodeContext(root, text, [], { topK: 6 })).chunks.map(chunk => chunk.path);
          const result = await writeTickets(root, need(), (args.tickets ?? []) as never, findFiles);
          return { slug, path: `${spec.SPEC_DIR}/${slug}/tickets.md`, ...result, instruction: "Run action \"check\" to confirm every requirement maps to a ticket and a test, then deliver the tickets in order." };
        }
        default: throw new Error(`Unknown action "${String(args.action)}".`);
      }
      // One call may carry several updates, applied in this order: add questions (facts with an
      // answer and evidence are settled at once), resolve a fact, record answers, skip categories.
      if (["start", "add", "resolve", "answer", "skip"].includes(String(args.action)) && !session.confirmedAt) {
        const id = session.slug;
        if (Array.isArray(args.questions) && args.questions.length) session = (await spec.addQuestions(root, id, args.questions as never, findEvidence)).session;
        if (typeof args.id === "string" && typeof args.answer === "string" && args.action !== "skip") session = await spec.resolveFromRepo(root, id, args.id, args.answer, (args.evidence ?? []) as never);
        if (Array.isArray(args.answers) && args.answers.length) session = await spec.recordAnswers(root, id, args.answers as never);
        const skipping = args.action === "skip" || args.category !== undefined || (Array.isArray(args.categories) && args.categories.length > 0);
        if (skipping) session = await spec.skip(root, id, { id: args.action === "skip" ? args.id as string | undefined : undefined, category: args.category as string | undefined, categories: args.categories as string[] | undefined }, (args.status ?? "not-applicable") as "not-applicable" | "deferred", String(args.reason ?? ""));
      }
      return {
        ...spec.nextStep(session), path: `${spec.SPEC_DIR}/${session.slug}/decisions.md`,
        ...(args.action === "start" ? { rulesFirst: RULE_QUESTIONS } : {}),
        ...(grounding && args.action === "start" ? { categories: spec.CATEGORIES } : {}),
        ...(grounding ? { grounding: { ...grounding, use: "facts are already known from the code graph: use them, do not ask them. Add the suggested questions that apply to this request (action add, as given or adjusted); ignore the rest." } } : {}),
      };
    },
  });

  registry.register({
    name: "audit",
    description: "Find logic, business-logic and security problems in existing code, and keep the answers. scan runs model-free rules (a route without the permission check its siblings make, a lookup without the tenant filter, an event nobody listens for, a constant that drifted from config, unawaited async calls, unescaped HTML, shell injection, hard-coded secrets) and merges them into .graphward/findings/: findings the user already answered for unchanged code are not raised again. Findings with a question need the user's intent before they count as bugs. record adds a finding from your own reading (file:line checked); answer records the user's verdict (checked against what they said); dismiss drops a finding with the reason and the line that makes it safe (findings that ask for intent go to the user instead); plan splits the work into tasks with a model tier each (review: mid tier, verify: strongest, search: cheapest; set in gw.config.json audit.models) to run as parallel subagents; routes lists every route with its login, role, owner checks and review state, and reviewed marks routes you have reviewed; prove runs a test that must fail while the bug exists (confirmed) and pass after a fix (fixed); list shows the log.",
    inputSchema: {
      type: "object",
      required: ["action"],
      additionalProperties: false,
      properties: {
        root: rootProperty,
        action: { type: "string", enum: ["scan", "plan", "record", "answer", "dismiss", "prove", "list", "routes", "reviewed"], description: "scan {area?} · plan {phase?, area?, budget?} · record {finding} · answer {id, verdict, reason?, question?, quote?} · dismiss {id, reason, cite} · prove {id, test, command?} · list {status?} · routes {area?} · reviewed {routes, area?}" },
        phase: { type: "string", enum: ["review", "verify", "search"], description: "plan: review (the next round of routes and risky files, riskiest first; default), verify (prove findings), search (repeats of proven bugs)." },
        budget: { type: "number", description: "plan: the USD you have left, when your host shows a spending cap. Rounds are sized to it and half is kept for proving what a review round finds." },
        area: { type: "string", description: "scan: a folder or file prefix, \"all\", or empty for the files changed on this branch." },
        id: { type: "string", description: "Finding id, e.g. FND-0003." },
        verdict: { type: "string", enum: ["bug", "intended", "external", "unsure"], description: "answer: the user's verdict. external = another system relies on it." },
        reason: { type: "string", description: "answer: the user's reason (why it is intended, which system relies on it). dismiss: what in the code makes it safe." },
        cite: { type: "string", description: "dismiss: file:line of the code that makes the finding safe. Findings that ask for intent cannot be dismissed; ask the user." },
        routes: { type: "array", items: { type: "string" }, description: "reviewed: route keys from the checklist (\"src/app.ts POST /x\") or paths of files a review task read in full." },
        question: { type: "string", description: "answer: the question as you asked it, if you reworded it." },
        quote: { type: "string", description: "answer: the user's exact words, when they answered in chat rather than through AskUserQuestion." },
        test: { type: "string", description: "prove: project-relative test file." },
        command: { type: "string", description: "prove: command that runs the test (default: node --test <test>)." },
        status: { type: "string", enum: ["open", "confirmed", "intended", "external", "fixed", "dismissed"] },
        finding: {
          type: "object", additionalProperties: false, required: ["category", "severity", "file", "line", "title"],
          properties: {
            category: { type: "string", enum: ["logic", "business", "security"] }, severity: { type: "string", enum: ["high", "medium", "low"] },
            file: { type: "string" }, line: { type: "number" }, symbol: { type: "string" }, title: { type: "string" },
            detail: { type: "string" }, example: { type: "string", description: "input, actual result, expected result" }, fix: { type: "string" },
            ask: { type: "string", description: "The intent question, when the behaviour might be on purpose or relied on elsewhere." },
          },
        },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const audit = await import("../audit/index.js");
      const need = (key: string) => { const value = args[key]; if (typeof value !== "string" || !value.trim()) throw new Error(`Action "${args.action}" needs ${key}.`); return value; };
      switch (args.action) {
        case "scan": {
          const scan = await audit.scanArea(root, args.area as string | undefined);
          const brief = (finding: import("../audit/index.js").Finding) => ({ id: finding.id, status: finding.status, severity: finding.severity, category: finding.category, where: `${finding.file}:${finding.line}`, title: finding.title, ...(finding.ask && finding.status === "open" ? { needsIntent: true } : {}), ...(finding.previousAnswer ? { previousAnswer: finding.previousAnswer } : {}) });
          return {
            area: scan.area, files: scan.files, ms: scan.ms,
            routeChecklist: { total: scan.routes.length, reviewed: scan.routes.filter(route => route.reviewed).length, unreviewed: scan.routes.filter(route => !route.reviewed).slice(0, 60).map(route => `${route.key} (line ${route.line}): login ${route.login}, role ${route.role ? "yes" : "no"}, ids ${route.ids.join("/") || "-"}, owner check ${route.ownerCheck ? "yes" : "no"}, ${route.action}`) },
            findings: scan.active.map(brief), remembered: scan.remembered, reopened: scan.reopened, gone: scan.gone,
            askNext: scan.toAsk.slice(0, 4),
            next: scan.toAsk.length
              ? "Rule findings are leads, often false alarms: do not check, answer or dismiss them yourself first, the review tasks check the leads in their files. Call plan now (with budget: the USD you have left, when your host shows a cap) and run its review tasks (foreground subagents with each task's model and its prompt unchanged, or yourself in order). After that round, ask the askNext questions still open, together with the tasks' questions, in ONE AskUserQuestion call (options as given) and record each choice with answer. Then plan {phase: verify} before the next round and before you report."
              : "Rule findings are leads, often false alarms: the review tasks check them. Call plan now (with budget: the USD you have left, when your host shows a cap) and run its review tasks (foreground subagents with each task's model and its prompt unchanged, or yourself in order), then plan {phase: verify} before the next round and before you report.",
          };
        }
        case "plan": {
          const scope = await audit.auditScope(root, args.area as string | undefined ?? "all");
          const budget = typeof args.budget === "number" && args.budget >= 0 ? args.budget : undefined;
          return audit.planAudit(root, scope, (args.phase as import("../audit/index.js").AuditPhase | undefined) ?? "review", budget);
        }
        case "record": return audit.recordFinding(root, args.finding as import("../audit/index.js").ModelFinding);
        case "answer": return audit.answerFinding(root, need("id"), need("verdict") as import("../audit/index.js").Verdict, { reason: args.reason as string | undefined, question: args.question as string | undefined, quote: args.quote as string | undefined });
        case "dismiss": return audit.dismissFinding(root, need("id"), need("reason"), args.cite as string | undefined);
        case "routes": {
          const scope = await audit.auditScope(root, args.area as string | undefined);
          const routes = await audit.routeCoverage(root, await audit.inventoryFor(root, scope.files));
          return { total: routes.length, reviewed: routes.filter(route => route.reviewed).length, routes };
        }
        case "reviewed": {
          const scope = await audit.auditScope(root, args.area as string | undefined ?? "all");
          return audit.markReviewed(root, (args.routes as string[] | undefined) ?? [], await audit.inventoryFor(root, scope.files));
        }
        case "prove": return audit.proveFinding(root, need("id"), need("test"), args.command as string | undefined);
        case "list": return { findings: await audit.listFindings(root, args.status as import("../audit/index.js").Status | undefined) };
        default: throw new Error(`Unknown audit action ${String(args.action)}.`);
      }
    },
  });

  registry.register({
    name: "check_aidlc_gate",
    description: "AI-DLC Lifecycle Gate Checker: Programmatically validates whether the repository satisfies objective criteria to exit the current phase (discovery, inception, construction, operations).",
    inputSchema: {
      type: "object",
      required: ["phase"],
      additionalProperties: false,
      properties: {
        root: rootProperty,
        taskId: string,
        phase: {
          type: "string",
          enum: ["discovery", "inception", "construction", "operations"],
          description: "The phase boundary to evaluate.",
        },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      return checkPhaseGate(root, args.phase as Phase, args.taskId as string | undefined);
    },
  });

  registry.register({
    name: "freeze_clarified_requirements",
    description: "AI-DLC Requirement Freeze: Commits user-selected multiple-choice decisions into .graphward/aidlc/inception/requirements.md before construction starts.",
    inputSchema: {
      type: "object",
      required: ["topic", "decisions"],
      additionalProperties: false,
      properties: {
        root: rootProperty,
        topic: { type: "string", description: "Feature or initiative topic." },
        decisions: { type: "array", description: "Array of user decisions with questionId and selectedOptionId." },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const reqPath = await freezeRequirements(root, args.topic as string, args.decisions as unknown as UserDecision[]);
      return { status: "recorded-unconfirmed", path: reqPath, note: "Legacy requirements are reference material; a task contract and current user confirmation are required for implementation." };
    },
  });

  registry.register({
    name: "get_aidlc_state",
    description: "AI-DLC State Inspector: Returns the current structured AI-DLC lifecycle position, active unit, and breadcrumb.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      return loadAidlcState(root);
    },
  });

  registry.register({
    name: "update_aidlc_state",
    description: "AI-DLC State Transition Engine: Updates active lifecycle phase, stage, workflow, active hat, and breadcrumb, writing aidlc-state.json and projecting aidlc-state.md.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
        taskId: string,
        phase: { type: "string", enum: ["discovery", "inception", "construction", "operations", "transition"], description: "Current AI-DLC phase." },
        stage: { type: "string", description: "Current stage description." },
        activeWorkflow: { type: "string", description: "Active workflow name." },
        activeHat: { type: "string", description: "Active agent hat / persona." },
        activeUnit: { type: "string", description: "Active work unit or ticket ID." },
        breadcrumb: { type: "string", description: "AI-DLC progress breadcrumb string." },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const state = await loadAidlcState(root);
      const startingWork = (typeof args.phase === "string" && args.phase !== state.position.phase) || (typeof args.stage === "string" && args.stage !== state.position.stage) || (typeof args.activeUnit === "string" && args.activeUnit !== state.position.activeUnit);
      if (typeof args.phase === "string" && args.phase !== state.position.phase) {
        const phase = state.position.phase as Phase;
        if (["discovery", "inception", "construction", "operations"].includes(phase)) {
          const gate = await checkPhaseGate(root, phase, args.taskId as string | undefined);
          if (gate.status !== "pass") throw new Error(`Lifecycle transition blocked: ${[...gate.missingPrerequisites, ...gate.blockingQuestions].join(" ")}`);
        }
        if (args.phase === "construction" || args.phase === "operations") {
          const ready = await checkTaskReadiness(root, { taskId: args.taskId as string | undefined });
          if (!ready.ready) throw new Error(`Lifecycle transition blocked: ${ready.blockers.join(" ")}`);
        }
      }
      if (typeof args.phase === "string") state.position.phase = args.phase;
      if (typeof args.stage === "string") state.position.stage = args.stage;
      if (typeof args.activeWorkflow === "string") state.position.activeWorkflow = args.activeWorkflow;
      if (typeof args.activeHat === "string") state.position.activeHat = args.activeHat;
      if (typeof args.activeUnit === "string") state.position.activeUnit = args.activeUnit;
      if (startingWork) state.position.completionStatus = "in-progress";
      if (typeof args.breadcrumb === "string") state.breadcrumb = args.breadcrumb;
      else if (args.phase || args.stage) {
        state.breadcrumb = `AI-DLC: ${state.position.phase} -> ${state.position.stage} -> in-progress`;
      }
      await saveAidlcState(root, state);
      return { status: "updated", state };
    },
  });

  registry.register({
    name: "find_symbol",
    description: "Find symbol definitions across the repository with exact file:line evidence using the deterministic graph.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
        name: { type: "string" },
        query: { type: "string" },
        limit: { type: "number", minimum: 1 },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const symName = (typeof args.name === "string" ? args.name : "") || (typeof args.query === "string" ? args.query : "");
      if (!symName) return { matches: [], error: "name or query is required" };
      await ensureFreshGraph(root);
      const matches = await findSymbol(root, symName);
      const limit = typeof args.limit === "number" ? args.limit : 50;
      return { matches: matches.slice(0, limit) };
    },
  });

  registry.register({
    name: "who_calls",
    description: "Reverse-walk the call graph to find callers of a symbol with call-site file:line evidence and confidence.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
        name: { type: "string" },
        symbol: { type: "string" },
        file: { type: "string" },
        transitive: { type: "boolean" },
        limit: { type: "number", minimum: 1 },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const symName = (typeof args.name === "string" ? args.name : "") || (typeof args.symbol === "string" ? args.symbol : "");
      if (!symName) return { callers: [], error: "name or symbol is required" };
      await ensureFreshGraph(root);
      const result = await whoCalls(root, symName, { transitive: args.transitive === true });
      let filteredCallers = result.callers;
      if (typeof args.file === "string") {
        const fileTarget = args.file;
        filteredCallers = filteredCallers.filter(
          (c) => c.path === fileTarget || c.evidence?.some((e) => e.startsWith(fileTarget)),
        );
      }
      const limit = typeof args.limit === "number" ? args.limit : 50;
      const callers = filteredCallers.slice(0, limit);
      return {
        ...result,
        callers,
        packed: packRows(callers as unknown as Array<Record<string, unknown>>, ["id", "label", "kind", "confidence", "evidence", "path"]),
      };
    },
  });

  registry.register({
    name: "create_session_handoff",
    description: "Package active flight predictions, uncommitted dirty files, test records, and AI-DLC state for cross-IDE session handoff.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
        sessionId: { type: "string" },
        sourceIde: { type: "string" },
        targetIde: { type: "string" },
        note: { type: "string" },
        intent: { type: "string" },
        files: filesProperty,
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      return createSessionHandoff(root, {
        sessionId: typeof args.sessionId === "string" ? args.sessionId : undefined,
        sourceIde: typeof args.sourceIde === "string" ? args.sourceIde : undefined,
        targetIde: typeof args.targetIde === "string" ? args.targetIde : undefined,
        note: typeof args.note === "string" ? args.note : undefined,
        intent: typeof args.intent === "string" ? args.intent : undefined,
        files: Array.isArray(args.files) ? (args.files as string[]) : undefined,
      });
    },
  });

  registry.register({
    name: "get_session_handoff",
    description: "Retrieve the latest cross-IDE session handoff packet or a specific session by ID.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
        sessionId: { type: "string" },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const packet = await getSessionHandoff(root, typeof args.sessionId === "string" ? args.sessionId : undefined);
      return packet ?? { found: false, message: "no session handoff found" };
    },
  });

  registry.register({
    name: "list_active_flights",
    description: "List all open agent flight records to identify active changes and detect potential multi-IDE edit conflicts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const flights = await listActiveFlights(root);
      return { activeFlights: flights, count: flights.length };
    },
  });

  registry.register({
    name: "record_learned_pattern",
    description: "Deprecated compatibility alias: propose an evidence-backed learned pattern for incremental-sync review; does not write durable memory directly.",
    inputSchema: {
      type: "object",
      required: ["type", "title", "description", "rule", "targetFiles"],
      additionalProperties: false,
      properties: {
        root: rootProperty,
        type: { type: "string", enum: ["convention", "regression", "constraint"] },
        title: { type: "string" },
        description: { type: "string" },
        rule: { type: "string" },
        targetFiles: filesProperty,
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      return recordLearnedPattern(root, {
        type: args.type as "convention" | "regression" | "constraint",
        title: args.title as string,
        description: args.description as string,
        rule: args.rule as string,
        targetFiles: Array.isArray(args.targetFiles) ? (args.targetFiles as string[]) : undefined,
      });
    },
  });

  registry.register({
    name: "promote_learned_pattern",
    description: "Incremental-sync single-writer action: review and either promote or reject one evidence-backed learning proposal.",
    inputSchema: {
      type: "object",
      required: ["id", "reviewer", "rationale", "promote"],
      additionalProperties: false,
      properties: {
        root: rootProperty,
        id: { type: "string" },
        reviewer: { type: "string" },
        rationale: { type: "string" },
        promote: { type: "boolean" },
      },
    },
    handler: async (args) => promoteLearnedPattern(rootOf(args, projectRoot), args.id as string, {
      reviewer: args.reviewer as string,
      rationale: args.rationale as string,
      promote: args.promote as boolean,
    }),
  });

  registry.register({
    name: "migrate_legacy_regression_patterns",
    description: "One-time, non-destructive migration of legacy regression patterns. Preserves the source and marks imported entries unverified.",
    inputSchema: { type: "object", additionalProperties: false, properties: { root: rootProperty } },
    handler: async (args) => migrateLegacyRegressionPatterns(rootOf(args, projectRoot)),
  });

  registry.register({
    name: "query_project_memory",
    description: "Query durable project memory for coding conventions, negative constraints, and regression patterns.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
        file: { type: "string" },
        topic: { type: "string" },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      return queryProjectMemory(root, {
        file: typeof args.file === "string" ? args.file : undefined,
        topic: typeof args.topic === "string" ? args.topic : undefined,
      });
    },
  });

  registry.register({
    name: "simulate_change_intent",
    description: "Stage 1 Pre-Edit Intent Simulator: Traverses reverse dependencies from a proposed change intent to predict blast radius, affected routes, execution paths, and suggested regression tests.",
    inputSchema: {
      type: "object",
      required: ["intent"],
      additionalProperties: false,
      properties: {
        root: rootProperty,
        intent: {
          type: "object",
          required: ["action", "description"],
          properties: {
            action: { type: "string", enum: ["create", "modify", "delete", "rename", "refactor"] },
            description: { type: "string" },
            filePath: { type: "string" },
            symbol: { type: "object" },
          },
        },
        maxDepth: { type: "number", minimum: 1, description: "Max traversal depth for reverse blast radius (default 5)." },
        graph: { type: "object", description: "Optional in-memory graph to simulate against." },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      const rawIntent = (typeof args.intent === "object" && args.intent !== null ? args.intent : {
        action: "modify",
        description: String(args.intent ?? ""),
      }) as ChangeIntent;

      let graph = args.graph as GraphLike | undefined;
      if (!graph) {
        await ensureFreshGraph(root);
        const depGraph = await loadExistingGraph(path.join(root, ".graphward", "graph", "dependency-graph.json"));
        graph = depGraph ? await repositorySimulationGraph(root, depGraph) : {nodes:[],edges:[],coverage:{symbols:"unavailable",routes:"unavailable",tests:"validated-paths",limitations:["No canonical dependency graph is available."]}};
      }

      const maxDepth = typeof args.maxDepth === "number" ? args.maxDepth : 5;
      return ChangeSimulator.simulateChangeIntent(rawIntent, graph, maxDepth);
    },
  });

  registry.register({
    name: "evaluate_counterfactual",
    description: "Evaluates tentative in-memory patch overlays for dependency cycles and missing graph endpoints; signature and behavioral compatibility require separate tests.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: rootProperty,
        baseSnapshot: { type: "object", description: "Optional baseline Snapshot record." },
        delta: {
          type: "object",
          properties: {
            patchHash: { type: "string" },
            addedNodes: { type: "array", items: { type: "object" } },
            removedNodeIds: { type: "array", items: { type: "string" } },
            addedEdges: { type: "array", items: { type: "object" } },
            removedEdges: { type: "array", items: { type: "object" } },
          },
        },
        baseGraph: { type: "object", description: "Optional base graph to branch from." },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      let baseGraph = args.baseGraph as GraphLike | undefined;
      if (!baseGraph) {
        await ensureFreshGraph(root);
        const depGraph = await loadExistingGraph(path.join(root, ".graphward", "graph", "dependency-graph.json"));
        baseGraph = depGraph
          ? {
              nodes: depGraph.nodes.map((n) => ({ id: n.id, path: n.path ?? "", kind: n.kind, label: n.label })),
              edges: depGraph.edges.map((e) => ({ from: e.from, to: e.to, relation: e.relation })),
            }
          : { nodes: [], edges: [] };
      }

      const baseSnapshot: Snapshot = (args.baseSnapshot as Snapshot) ?? {
        id: `snap_${Date.now()}`,
        repository: path.basename(root),
        commit: "HEAD",
        kind: "REAL",
        generatedAt: new Date().toISOString(),
        schemaVersion: "2.2",
      };

      const delta = (args.delta as PatchDelta) ?? {};
      return CounterfactualGraphBranch.evaluateClosureDelta(baseSnapshot, baseGraph, delta);
    },
  });

  registry.register({
    name: "assess_risk",
    description: "Adaptive Risk Engine: Assesses multi-dimensional risk profile (blast radius, runtime exposure, unknown dynamic boundaries, test coverage deficit, architectural purity) and generates tiered verification plans.",
    inputSchema: {
      type: "object",
      required: ["predictedImpact"],
      additionalProperties: false,
      properties: {
        root: rootProperty,
        predictedImpact: {
          type: "object",
          required: ["affectedFiles", "affectedSymbols"],
          properties: {
            affectedFiles: filesProperty,
            affectedSymbols: { type: "array", items: { type: "object" } },
            affectedRoutes: { type: "array", items: { type: "string" } },
            affectedExecutionPaths: { type: "array", items: { type: "string" } },
            suggestedTests: { type: "array", items: { type: "string" } },
          },
        },
        inboundRuntimeRequests: { type: "number", minimum: 0 },
        hasUnknownBoundaries: { type: "boolean" },
        existingTestCount: { type: "number", minimum: 0 },
        introducesCycle: { type: "boolean" },
        isPublicApi: { type: "boolean" },
        isFinancialOrDb: { type: "boolean" },
      },
    },
    handler: async (args) => {
      return RiskEngine.assessRisk({
        predictedImpact: args.predictedImpact as any,
        inboundRuntimeRequests: typeof args.inboundRuntimeRequests === "number" ? args.inboundRuntimeRequests : undefined,
        hasUnknownBoundaries: typeof args.hasUnknownBoundaries === "boolean" ? args.hasUnknownBoundaries : undefined,
        existingTestCount: typeof args.existingTestCount === "number" ? args.existingTestCount : undefined,
        introducesCycle: typeof args.introducesCycle === "boolean" ? args.introducesCycle : undefined,
        isPublicApi: typeof args.isPublicApi === "boolean" ? args.isPublicApi : undefined,
        isFinancialOrDb: typeof args.isFinancialOrDb === "boolean" ? args.isFinancialOrDb : undefined,
      });
    },
  });

  registry.register({
    name: "slice_graph",
    description: "Hierarchical Graph Partitioner: Extracts scoped subgraphs across 4 tiers (GLOBAL package architecture, PACKAGE intra-module closure, COMMUNITY modularity clustering, TASK seed-hop bounded view) for 100k+ symbol monorepos.",
    inputSchema: {
      type: "object",
      required: ["level"],
      additionalProperties: false,
      properties: {
        root: rootProperty,
        level: { type: "string", enum: ["GLOBAL", "PACKAGE", "COMMUNITY", "TASK"] },
        package: { type: "string", description: "Target package name (required when level is PACKAGE)." },
        seeds: { type: "array", items: { type: "string" }, description: "Seed symbol/file IDs (required when level is TASK)." },
        maxHops: { type: "number", minimum: 1, description: "Max BFS hop radius for TASK slice (default 2)." },
        tokenBudget: { type: "number", minimum: 1, description: "Token ceiling for TASK slice (default 2500)." },
        graph: { type: "object", description: "Optional in-memory DependencyGraph to slice." },
      },
    },
    handler: async (args) => {
      const root = rootOf(args, projectRoot);
      let graph = args.graph as DependencyGraph | undefined;
      if (!graph) {
        await ensureFreshGraph(root);
        const loaded = await loadExistingGraph(path.join(root, ".graphward", "graph", "dependency-graph.json"));
        if (!loaded) throw new Error("No dependency-graph.json found to slice");
        graph = loaded;
      }

      const partitioner = new HierarchicalPartitioner();
      const level = String(args.level ?? "GLOBAL").toUpperCase();
      switch (level) {
        case "GLOBAL":
          return partitioner.sliceGlobal(graph);
        case "PACKAGE":
          return partitioner.slicePackage(graph, String(args.package ?? ""));
        case "COMMUNITY":
          return partitioner.sliceCommunity(graph);
        case "TASK":
          return partitioner.sliceTask(
            graph,
            Array.isArray(args.seeds) ? (args.seeds as string[]) : [],
            typeof args.tokenBudget === "number" ? args.tokenBudget : undefined,
            typeof args.maxHops === "number" ? args.maxHops : undefined,
          );
        default:
          throw new Error(`Unknown slice level: ${level}. Must be GLOBAL, PACKAGE, COMMUNITY, or TASK.`);
      }
    },
  });

  const config = await loadGwConfig(projectRoot);
  if (config.providers.exposeRawMcp === true) {
    registry.register({
      name: "provider_graphify_evidence",
      description: "Expert mode: inspect capped raw Graphify provider evidence. GraphWard does not treat this output as canonical knowledge.",
      inputSchema: { type: "object", additionalProperties: false, properties: { root: rootProperty, limit: { type: "number", minimum: 1 } } },
      handler: async (args) => {
        const root = rootOf(args, projectRoot);
        const limit = typeof args.limit === "number" ? Math.min(1000, args.limit) : 100;
        const raw = JSON.parse(await readFile(path.join(root, GRAPHIFY_GRAPH_PATH), "utf8")) as { nodes?: unknown[]; edges?: unknown[]; links?: unknown[] };
        return { canonical: false, nodes: (raw.nodes ?? []).slice(0, limit), edges: (raw.edges ?? raw.links ?? []).slice(0, limit) };
      },
    });
    registry.register({
      name: "provider_cce_retrieval",
      description: "Expert mode: request CCE-backed retrieval through GraphWard's mandatory scope and freshness filters.",
      inputSchema: { type: "object", required: ["query"], additionalProperties: false, properties: { root: rootProperty, query: { type: "string" }, scope: filesProperty, topK: { type: "number", minimum: 1 } } },
      handler: async (args) => searchCodeContext(rootOf(args, projectRoot), args.query as string, args.scope as string[] | undefined ?? [], { topK: args.topK as number | undefined }),
    });
  }
  return registry;
}
