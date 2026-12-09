import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadClaims, verifyClaims } from "../claims/index.js";
import { checkEvidenceHashes } from "../evidence/index.js";
import { analyzeImpact, graphWorkspaceHash, findExecutionPaths, loadExistingGraph } from "../graph/index.js";
import type { DependencyGraph, GraphEdge, GraphNode } from "../graph/schema.js";
import { ProjectFilePolicy } from "../project-files/index.js";
import { readProviderManifest } from "../providers/manager.js";
import { searchCodeContext, type RetrievedCodeChunk } from "../providers/cce.js";
import { inspectProjectProviderRuns } from "../providers/project-status.js";
import type { ProcessRunner } from "../process/index.js";
import { estimateTokens } from "../token-optimizer.js";
import { verifyKnowledge } from "../verify/index.js";
import { loadExperiments } from "../experiment/ledger.js";
import { generateCodeSkeleton } from "./skeleton.js";
import { evaluateEvidencePolicy, type EvidencePolicyDecision } from "./evidence-policy.js";
import { readRuntimeObservations } from "../storage/sqlite-store.js";
import { loadGwConfig } from "../config/index.js";
import { computeProviderSourceSnapshot, toCanonicalPath } from "../providers/workspace.js";

const isTestFile = (file: string) => /(?:^|\/)(?:test|tests|__tests__|spec|e2e)\//.test(file) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) || /(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$/.test(file);
import { requestIntent, type RequestIntent } from "../routing/catalog.js";
import { factualEdge, nodeSourcePath } from "../graph/trust.js";

export interface NegativeConstraint {
  experimentId: string;
  targetFile: string;
  targetSymbol?: string;
  hypothesis: string;
  revertReason: string;
  failedAt: string;
  deltaPercent?: number;
}

export type TaskKind = "simple" | "bug" | "feature" | "api-change" | "database-change" | "architecture-change" | "security-change";
export type RiskLevel = "low" | "medium" | "high" | "critical";
export type KnowledgeTrust = "healthy" | "degraded" | "unverifiable" | "empty";

export const CLAIMS_SKIPPED_NOTE = "claims: not verified for this pack; call get_engineering_context to check them.";

export interface ContextPackV2Request {
  task: string;
  files?: string[];
  budget?: number;
}

export interface TaskClassification {
  intent: RequestIntent;
  uncertainties: string[];
  kind: TaskKind;
  risk: RiskLevel;
  domains: string[];
  modes: string[];
  route: Array<"graphward-knowledge" | "graphward-graph" | "cce" | "native-retrieval" | "security-gates" | "api-gates" | "migration-gates" | "design-first">;
}

export interface KnowledgeContextItem {
  path: string;
  title: string;
  excerpt: string;
  trust: "verified" | "recorded";
}

export interface ArchitectureContextNode {
  id: string;
  kind: string;
  label: string;
  path?: string;
  confidence: string;
  trustState: string;
}

export interface ArchitectureContextEdge {
  from: string;
  to: string;
  relation: string;
  confidence: string;
  trustState: string;
  evidence: string[];
}

export interface ContextPackV2 {
  schemaVersion: 2;
  generatedAt: string;
  task: string;
  classification: TaskClassification;
  knowledge: {
    trust: KnowledgeTrust;
    citationDrift: number;
    staleEvidence: number;
    documentDrift?: number;
    documents: KnowledgeContextItem[];
    decisions: KnowledgeContextItem[];
    constraints: string[];
  };
  architecture: {
    seeds: string[];
    nodes: ArchitectureContextNode[];
    edges: ArchitectureContextEdge[];
    approvedScope: string[];
    callChains?: Array<{ from: string; to: string; chain: string[] }>;
  };
  code: {
    primary: RetrievedCodeChunk[];
    secondary: RetrievedCodeChunk[];
    tests: RetrievedCodeChunk[];
    skeletons?: Array<{ path: string; outline: string; tokenSavings: number }>;
  };
  evidence: Array<{ path: string; lines: [number, number]; hash: string; provider: string; current: true }>;
  claims: Array<{ id: string; statement: string; evidence: string[] }>;
  conflicts: string[];
  negativeConstraints?: NegativeConstraint[];
  unknowns: string[];
  unknownSummary?: { total: number; returned: number; omitted: number };
  budgetAccounting?: { estimator: "characters/4"; format: "json" | "markdown" | "full"; estimatedTokens: number; overflow: boolean; omitted: Record<string, number>; reason?: string };
  risk: { level: RiskLevel; requiredGates: string[]; testsToRun: string[] };
  tokenAllocation: { budget: number; knowledge: number; architecture: number; code: number; reserve: number; used: number };
  overallConfidence: number;
  stopReason: string;
  providers: {
    graphify: { version?: string; health: string; fallback: boolean };
    cce: { version?: string; health: string; fallback: boolean };
  };
  evidencePolicy?: EvidencePolicyDecision;
  provenanceBadges?: Array<{ entityId: string; badge: string; source: string; confidence: string }>;
  projectRoot?: string;
  sourceGeneration?: string;
  retrievalScope?: string[];
  requiresDecision?: boolean;
  providerContribution?: { cceAccepted: number; graphifyNodes: number; invocation?: unknown; invocations?: unknown[]; fallbackReason?: string; confidenceMethod: "heuristic" };
  markdown: string;
}

function words(value: string): string[] {
  return [...new Set(value.toLowerCase().match(/[a-z0-9_]+/g) ?? [])].filter((word) => word.length > 2);
}

/** The deterministic request classification used for routing, exposed for gate decisions. */
export function classifyRequest(task: string, files: string[] = []): TaskClassification { return classify(task, files); }

function classify(task: string, files: string[]): TaskClassification {
  const text = `${task} ${files.join(" ")}`.toLowerCase();
  const intent = requestIntent(task);
  const mutation = intent === "mutate" || intent === "ambiguous";
  const security = /\b(?:auth(?:entication|orization)?|security|credentials?|secrets?|encrypt\w*|permissions?|vulnerab\w*|jwt)\b|rate.?limit|(?:access|refresh|auth|bearer) token/.test(text);
  const database = /\b(?:database|migration|migrate|schema|sql|tables?|columns?)\b|(?:database|sql|table) index|(?:^|\/)migrations?\//.test(text);
  const api = /\bapi\b|endpoint|route|controller|contract|graphql|openapi/.test(text);
  const architecture = /architecture|cross.?service|new service|replatform|redesign|monorepo/.test(text);
  const bug = /\bbug\b|\bfix\b|broken|failure|incorrect|regression|exception/.test(text);
  const simple = /typo|spelling|comment|rename label/.test(text) && files.length <= 1;
  const kind: TaskKind = !mutation ? "simple" : security ? "security-change" : database ? "database-change" : api ? "api-change" : architecture ? "architecture-change" : simple ? "simple" : bug ? "bug" : "feature";
  const risk: RiskLevel = !mutation ? "low" : security ? "critical" : database || api || architecture ? "high" : simple ? "low" : "medium";
  const domains = [security && "security", database && "database", api && "api", architecture && "architecture"].filter((value): value is string => Boolean(value));
  if (domains.length === 0) domains.push("application");
  const modes = [mutation ? "standard" : intent, mutation && security && "adversarial", mutation && architecture && "design-first"].filter((value): value is string => Boolean(value));
  const route: TaskClassification["route"] = ["graphward-knowledge", "graphward-graph", "cce", "native-retrieval"];
  if (mutation && security) route.push("security-gates");
  if (mutation && api) route.push("api-gates");
  if (mutation && database) route.push("migration-gates");
  if (mutation && architecture) route.push("design-first");
  return { intent, uncertainties: intent === "ambiguous" ? ["Request intent is uncertain; classification does not authorize mutation."] : [], kind, risk, domains, modes, route };
}

function dynamicBudget(classification: TaskClassification): number {
  if (classification.risk === "critical") return 15_000;
  if (classification.kind === "architecture-change") return 15_000;
  if (classification.risk === "high") return 10_000;
  if (classification.risk === "low") return 2_000;
  return 6_000;
}

async function walkMarkdown(directory: string): Promise<string[]> {
  const output: string[] = [];
  const visit = async (current: string): Promise<void> => {
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile() && entry.name.endsWith(".md")) output.push(absolute);
    }
  };
  await visit(directory);
  return output.sort();
}

function relevance(text: string, taskWords: string[]): number {
  const lower = text.toLowerCase();
  return taskWords.reduce((score, word) => score + (lower.includes(word) ? 1 : 0), 0);
}

function excerpt(markdown: string, maxLines = 28): string {
  return markdown.split("\n").filter((line) => line.trim()).slice(0, maxLines).join("\n");
}

async function loadKnowledge(root: string, task: string, requestedFiles: string[] = []) {
  const [verification, evidence] = await Promise.all([verifyKnowledge(root), checkEvidenceHashes(root)]);
  const files = await walkMarkdown(path.join(root, ".graphward", "knowledge-base"));
  const taskWords = words(task);
  const fileKeywords = requestedFiles.flatMap((f) => {
    const rel = path.relative(root, path.resolve(root, f)).replace(/\\/g, "/").toLowerCase();
    const base = path.basename(f).toLowerCase();
    return [rel, base].filter((k) => k.length > 2);
  });
  const brokenDocs = new Set(verification.details.map((detail) => detail.file.replace(/\\/g, "/")));
  const documents: KnowledgeContextItem[] = [];
  // A document is promoted to verified context only when the repository has a
  // citation snapshot and no material line drift. In degraded states the file
  // remains canonical storage, but source retrieval wins for this request.
  if (evidence.checked > 0 && evidence.stale === 0) {
    const ranked: Array<KnowledgeContextItem & { score: number }> = [];
    const allVerified: KnowledgeContextItem[] = [];
    for (const absolute of files) {
      const relative = path.relative(root, absolute).replace(/\\/g, "/");
      if (brokenDocs.has(relative) || !evidence.documents?.some(document => document.path === relative && document.verified)) continue;
      let content: string;
      try { content = await readFile(absolute, "utf8"); } catch { continue; }
      const item: KnowledgeContextItem = {
        path: relative,
        title: content.match(/^#\s+(.+)$/m)?.[1] ?? path.basename(relative),
        excerpt: excerpt(content),
        trust: "verified",
      };
      allVerified.push(item);
      const contentLower = `${relative}\n${content}`.toLowerCase();
      let score = relevance(contentLower, taskWords);
      for (const kw of fileKeywords) {
        if (contentLower.includes(kw)) score += 3;
      }
      if (score > 0) ranked.push({ ...item, score });
    }
    ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    if (ranked.length > 0) {
      documents.push(...ranked.slice(0, 5).map(({ score: _score, ...item }) => item));
    } else if (allVerified.length > 0) {
      documents.push(...allVerified.slice(0, 5));
    }
  }
  const decisionFiles = [
    ...(await walkMarkdown(path.join(root, ".graphward", "aidlc", "decisions"))),
    ...(await walkMarkdown(path.join(root, ".graphward", "knowledge-base", "decisions"))),
  ];
  const decisions: KnowledgeContextItem[] = [];
  for (const absolute of decisionFiles.slice(0, 10)) {
    let content: string;
    try { content = await readFile(absolute, "utf8"); } catch { continue; }
    if (taskWords.length > 0 && relevance(`${absolute}\n${content}`, taskWords) === 0) continue;
    decisions.push({ path: path.relative(root, absolute).replace(/\\/g, "/"), title: content.match(/^#\s+(.+)$/m)?.[1] ?? path.basename(absolute), excerpt: excerpt(content, 16), trust: "recorded" });
  }
  // Uncited documents are never promoted (see above) and are not drift: only cited
  // knowledge whose recorded evidence no longer matches degrades trust.
  const documentDrift = evidence.documentDrift ?? 0;
  const trust: KnowledgeTrust = files.length === 0 ? "empty" : verification.drift > 0 || evidence.stale > 0 ? "degraded" : !evidence.documents?.some(document => document.verified) ? "unverifiable" : documentDrift > 0 ? "degraded" : "healthy";
  return { trust, citationDrift: verification.drift, staleEvidence: evidence.stale, documentDrift, documents, decisions };
}

function safeTrust(metadata: Record<string, unknown>): string {
  return typeof metadata.trustState === "string" ? metadata.trustState : "fresh";
}

function usableEdge(edge: GraphEdge): boolean {
  return factualEdge(edge);
}

function selectSeeds(graph: DependencyGraph | null, root: string, task: string, requestedFiles: string[]): string[] {
  if (!graph) return [];
  const direct = requestedFiles.flatMap((file) => {
    const relative = path.relative(root, path.resolve(root, file)).replace(/\\/g, "/");
    return graph.nodes.filter((node) => node.path === relative || node.evidence.some((item) => item.split(":")[0] === relative)).map((node) => node.id);
  });
  if (direct.length > 0) return [...new Set(direct)];
  const taskWords = words(task);
  return graph.nodes
    .map((node) => ({ id: node.id, score: relevance(`${node.id} ${node.label} ${node.path ?? ""}`, taskWords) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, 8)
    .map((item) => item.id);
}

interface ArchitectureNeighborhoodResult {
  seeds: string[];
  nodes: ArchitectureContextNode[];
  edges: ArchitectureContextEdge[];
  approvedScope: string[];
  graph: DependencyGraph | null;
}

async function architectureNeighborhood(root: string, task: string, requestedFiles: string[], nativeOnly = false): Promise<ArchitectureNeighborhoodResult> {
  let graph = await loadExistingGraph(path.join(root, ".graphward", "graph", "dependency-graph.json"));
  if (graph && nativeOnly) {
    const native = (item: GraphNode | GraphEdge) => item.metadata.provider !== "graphify" || Array.isArray(item.metadata.providers) && item.metadata.providers.includes("native");
    graph = { ...graph, nodes: graph.nodes.filter(native).map(node => ({ ...node, metadata: { ...node.metadata, provider: undefined, providers: undefined } })), edges: graph.edges.filter(native).map(edge => ({ ...edge, metadata: { ...edge.metadata, provider: undefined, providers: undefined } })) };
  }
  if (!graph) return { seeds: [], nodes: [], edges: [], approvedScope: [], graph: null as DependencyGraph | null };
  const seeds = selectSeeds(graph, root, task, requestedFiles);
  const selected = new Set(seeds);
  const seedSet = new Set(seeds);
  for (const edge of graph.edges) {
    if (!usableEdge(edge)) continue;
    if (seedSet.has(edge.from) || seedSet.has(edge.to)) {
      selected.add(edge.from);
      selected.add(edge.to);
    }
  }
  const edges = graph.edges.filter((edge) => usableEdge(edge) && selected.has(edge.from) && selected.has(edge.to));
  const nodes = graph.nodes.filter((node) => selected.has(node.id) && safeTrust(node.metadata) === "fresh");
  const policy = await ProjectFilePolicy.load(root);
  const requestedApproved: string[] = [];
  for (const file of requestedFiles) {
    const decision = await policy.explainExisting(file);
    if (decision.included) requestedApproved.push(decision.path);
  }
  const approvedScope = [...new Set([...requestedApproved, ...nodes.map((node) => node.path).filter((value): value is string => Boolean(value))])];
  return {
    seeds,
    nodes: nodes.map((node) => ({ id: node.id, kind: node.kind, label: node.label, path: node.path, confidence: node.confidence, trustState: safeTrust(node.metadata) })),
    edges: edges.map((edge) => ({ from: edge.from, to: edge.to, relation: edge.relation, confidence: edge.confidence, trustState: safeTrust(edge.metadata), evidence: edge.evidence })),
    approvedScope,
    graph,
  };
}

function chunkTokens(chunks: RetrievedCodeChunk[]): number {
  return chunks.reduce((total, chunk) => total + estimateTokens(`${chunk.path}:${chunk.startLine}-${chunk.endLine}\n${chunk.content}`), 0);
}

function dedupeChunks(chunks: RetrievedCodeChunk[]): RetrievedCodeChunk[] {
  const seen = new Set<string>();
  return chunks.filter((chunk) => {
    const key = `${chunk.path}:${chunk.startLine}-${chunk.endLine}:${chunk.contentHash}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function trimChunks(chunks: RetrievedCodeChunk[], budget: number): RetrievedCodeChunk[] {
  const kept: RetrievedCodeChunk[] = [];
  let used = 0;
  for (const chunk of chunks) {
    const cost = estimateTokens(`${chunk.path}:${chunk.startLine}-${chunk.endLine}\n${chunk.content}`);
    if (used + cost > budget) continue;
    kept.push(chunk);
    used += cost;
  }
  return kept;
}

function trimKnowledge(items: KnowledgeContextItem[], budget: number): KnowledgeContextItem[] {
  const kept: KnowledgeContextItem[] = [];
  let used = 0;
  for (const item of items) {
    const cost = estimateTokens(JSON.stringify(item));
    if (used + cost > budget) continue;
    kept.push(item);
    used += cost;
  }
  return kept;
}

function trimArchitecture(
  nodes: ArchitectureContextNode[],
  edges: ArchitectureContextEdge[],
  seeds: string[],
  budget: number,
): { nodes: ArchitectureContextNode[]; edges: ArchitectureContextEdge[] } {
  const seedSet = new Set(seeds);
  const orderedNodes = [...nodes].sort((a, b) => Number(seedSet.has(b.id)) - Number(seedSet.has(a.id)) || a.id.localeCompare(b.id));
  const keptNodes: ArchitectureContextNode[] = [];
  let used = 0;
  for (const node of orderedNodes) {
    const cost = estimateTokens(JSON.stringify(node));
    if (used + cost > budget) continue;
    keptNodes.push(node);
    used += cost;
  }
  const ids = new Set(keptNodes.map((node) => node.id));
  const keptEdges: ArchitectureContextEdge[] = [];
  for (const edge of edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) continue;
    const cost = estimateTokens(JSON.stringify(edge));
    if (used + cost > budget) continue;
    keptEdges.push(edge);
    used += cost;
  }
  return { nodes: keptNodes, edges: keptEdges };
}

function renderMarkdown(pack: Omit<ContextPackV2, "markdown">): string {
  const lines = [`# Engineering context: ${pack.task}`, "", `Route: ${pack.classification.kind}; risk ${pack.classification.risk}; confidence ${pack.overallConfidence.toFixed(2)}.`, `Knowledge trust: ${pack.knowledge.trust}. Retrieval: ${pack.providers.cce.fallback ? "GraphWard native fallback" : "CCE"}.`, ""];
  if (pack.knowledge.documents.length > 0) {
    lines.push("## Verified GraphWard knowledge");
    for (const item of pack.knowledge.documents) lines.push(`- ${item.title} (${item.path})`);
    lines.push("");
  }
  if (pack.architecture.nodes.length > 0) {
    lines.push("## Architecture neighborhood");
    for (const node of pack.architecture.nodes) lines.push(`- ${node.id}${node.path ? ` (${node.path})` : ""} [${node.trustState}]`);
    lines.push("");
  }
  if (pack.architecture.callChains && pack.architecture.callChains.length > 0) {
    lines.push("## Execution Flow Paths");
    for (const c of pack.architecture.callChains) lines.push(`- ${c.chain.join(" -> ")}`);
    lines.push("");
  }
  const allChunks = [...pack.code.primary, ...pack.code.secondary, ...pack.code.tests];
  if (allChunks.length > 0) {
    lines.push("## Current source evidence");
    for (const chunk of allChunks) lines.push(`- ${chunk.path}:${chunk.startLine}-${chunk.endLine} [${chunk.provider}, ${chunk.contentHash.slice(0, 12)}]`);
    lines.push("");
  }
  if (pack.code.skeletons && pack.code.skeletons.length > 0) {
    lines.push("## Interface Outlines (Budget-Compressed)");
    for (const s of pack.code.skeletons) {
      lines.push(`### ${s.path} (saved ${s.tokenSavings} tokens)`);
      lines.push("```");
      lines.push(s.outline);
      lines.push("```");
      lines.push("");
    }
  }
  if (pack.claims.length > 0) {
    lines.push("## Verified claims");
    for (const claim of pack.claims) lines.push(`- ${claim.id}: ${claim.statement}`);
    lines.push("");
  }
  if (pack.conflicts.length > 0) lines.push("## Conflicts", ...pack.conflicts.map((item) => `- ${item}`), "");
  if (pack.negativeConstraints && pack.negativeConstraints.length > 0) {
    lines.push("## Negative constraints (past failed experiments)");
    for (const nc of pack.negativeConstraints) {
      lines.push(`- ✗ REVERT [${nc.experimentId}] on ${nc.targetFile}: "${nc.hypothesis}" failed (${nc.revertReason})${nc.deltaPercent !== undefined ? ` [delta: ${nc.deltaPercent}%]` : ""}`);
    }
    lines.push("");
  }
  if (pack.unknowns.length > 0 || pack.unknownSummary?.omitted) lines.push("## Unknowns", ...pack.unknowns.map((item) => `- ${item}`), ...(pack.unknownSummary?.omitted ? [`- ${pack.unknownSummary.omitted} additional unknown(s) omitted; narrow the request or raise the budget.`] : []), "");
  lines.push("## Required validation", `- Gates: ${pack.risk.requiredGates.join(", ") || "project defaults"}`, `- Tests: ${pack.risk.testsToRun.join(", ") || "targeted tests must be identified"}`, "", `Stop: ${pack.stopReason}`);
  return lines.join("\n");
}

/** One accounting boundary for every public response format. These are
 * character-based estimates, not actual model tokenizer or host usage.
 */
export function formatEngineeringContext(pack: ContextPackV2, format: "json" | "markdown" | "full" = "json"): Record<string, unknown> {
  const copy = structuredClone(pack);
  const result: Record<string, unknown> = format === "markdown"
    ? { markdown: copy.markdown, risk: copy.risk, unknowns: copy.unknowns, unknownSummary: copy.unknownSummary, conflicts: copy.conflicts, requiresDecision: copy.requiresDecision === true, stopReason: copy.stopReason, tokenAllocation: copy.tokenAllocation, budgetAccounting: copy.budgetAccounting }
    : copy as unknown as Record<string, unknown>;
  if (format === "json") delete result.markdown;
  const allocation = copy.tokenAllocation;
  const accounting = { estimator: "characters/4" as const, format, estimatedTokens: 0, overflow: false, omitted: copy.budgetAccounting?.omitted ?? {} } as NonNullable<ContextPackV2["budgetAccounting"]>;
  result.budgetAccounting = accounting;
  for (let pass = 0; pass < 8; pass++) {
    const measured = estimateTokens(JSON.stringify(result));
    const overflow = measured > allocation.budget;
    const reason = overflow ? "Required response identity/status exceeds this budget; raise the budget or narrow the request." : undefined;
    if (allocation.used === measured && accounting.estimatedTokens === measured && accounting.overflow === overflow && accounting.reason === reason) break;
    allocation.used = measured; allocation.reserve = Math.max(0, allocation.budget - measured);
    accounting.estimatedTokens = measured; accounting.overflow = overflow; accounting.reason = reason;
  }
  return result;
}

function budgetCompletePack(base: Omit<ContextPackV2, "markdown">): ContextPackV2 {
  const pack: ContextPackV2 = { ...base, markdown: "" };
  const omitted: Record<string, number> = {};
  const totalUnknowns = pack.unknowns.length;
  pack.unknownSummary = { total: totalUnknowns, returned: totalUnknowns, omitted: 0 };
  pack.budgetAccounting = { estimator: "characters/4", format: "full", estimatedTokens: 0, overflow: false, omitted };
  const synchronize = () => {
    pack.unknownSummary = { total: totalUnknowns, returned: pack.unknowns.length, omitted: totalUnknowns - pack.unknowns.length };
    const chunks = [...pack.code.primary, ...pack.code.secondary, ...pack.code.tests];
    const keys = new Set(chunks.map(chunk => `${chunk.path}:${chunk.startLine}-${chunk.endLine}`));
    pack.evidence = pack.evidence.filter(item => keys.has(`${item.path}:${item.lines[0]}-${item.lines[1]}`));
    pack.provenanceBadges = pack.provenanceBadges?.filter(item => keys.has(item.entityId));
    if (totalUnknowns || Object.keys(omitted).length) {
      pack.overallConfidence = Math.min(pack.overallConfidence, 0.65);
      pack.stopReason = `Stopped with ${totalUnknowns} unknown(s), ${totalUnknowns - pack.unknowns.length} omitted, and explicit response coverage limits; resolve relevant gaps before implementation.`;
    }
    pack.markdown = renderMarkdown(pack);
    return formatEngineeringContext(pack, "full") as unknown as ContextPackV2;
  };
  const drop = (items: unknown[] | undefined, category: string, minimum = 0) => {
    if (!items || items.length <= minimum) return false;
    items.pop(); omitted[category] = (omitted[category] ?? 0) + 1; return true;
  };
  let response = synchronize();
  // Remove optional repetitions first. Keep canonical identity, trust/status,
  // required gates and unknown counts even when a tiny budget must expand.
  while (response.tokenAllocation.used > pack.tokenAllocation.budget) {
    let changed = drop(pack.code.secondary, "code") || drop(pack.code.skeletons, "skeletons") || drop(pack.claims, "claims", 1) || drop(pack.architecture.callChains, "callChains") || drop(pack.negativeConstraints, "negativeConstraints");
    if (!changed && pack.providerContribution?.invocations?.length) { pack.providerContribution.invocations = []; omitted.providerInvocations = 1; changed = true; }
    if (!changed && pack.providerContribution?.invocation) { delete pack.providerContribution.invocation; omitted.providerInvocation = 1; changed = true; }
    if (!changed) changed = drop(pack.knowledge.decisions, "knowledge") || drop(pack.knowledge.documents, "knowledge", 1) || drop(pack.architecture.edges, "edges");
    if (!changed && pack.architecture.nodes.length > 1) {
      const seedSet = new Set(pack.architecture.seeds);
      let index = -1;
      for (let candidate = pack.architecture.nodes.length - 1; candidate >= 0; candidate--) if (!seedSet.has(pack.architecture.nodes[candidate].id)) { index = candidate; break; }
      const [removed] = pack.architecture.nodes.splice(index >= 0 ? index : pack.architecture.nodes.length - 1, 1);
      pack.architecture.edges = pack.architecture.edges.filter(edge => edge.from !== removed.id && edge.to !== removed.id);
      pack.architecture.seeds = pack.architecture.seeds.filter(id => id !== removed.id);
      omitted.nodes = (omitted.nodes ?? 0) + 1; changed = true;
    }
    if (!changed) changed = drop(pack.unknowns, "unknowns", 1) || drop(pack.code.primary, "code", 1) || drop(pack.code.tests, "code", 1) || drop(pack.claims, "claims") || drop(pack.knowledge.documents, "knowledge");
    if (!changed) break;
    response = synchronize();
  }
  return response;
}

export async function getEngineeringContext(
  root: string,
  request: ContextPackV2Request,
  /**
   * `skipClaims` leaves claim verification out. It re-derives every fact from source, which
   * rebuilds the whole dependency graph in memory (about 5 s of CPU on this repository); callers
   * that do not show the pack, such as the PreToolUse hook binding an auto-scoped task, skip it.
   */
  options: { runner?: ProcessRunner; providerHome?: string; skipClaims?: boolean } = {},
): Promise<ContextPackV2> {
  if (!request.task.trim()) throw new Error("task is required");
  root = toCanonicalPath(root);
  const config = await loadGwConfig(root);
  const snapshot = await computeProviderSourceSnapshot(root);
  const requestedFiles = request.files ?? [];
  const classification = classify(request.task, requestedFiles);
  const budget = request.budget && request.budget > 0 ? request.budget : dynamicBudget(classification);
  // Establish one current structural snapshot before claims and neighborhood
  // reads begin; otherwise concurrent derivation can race a graph refresh.
  const [knowledge, architecture, claimStore, claimReport, providerManifest, providerRuns] = await Promise.all([
    loadKnowledge(root, request.task, requestedFiles),
    architectureNeighborhood(root, request.task, requestedFiles, config.providers.policy === "native"),
    loadClaims(root),
    options.skipClaims ? Promise.resolve({ results: [] as Awaited<ReturnType<typeof verifyClaims>>["results"] }) : verifyClaims(root),
    readProviderManifest(root),
    inspectProjectProviderRuns(root, { disabled: config.providers.policy === "native" }),
  ]);
  if (config.providers.requireProviders && providerRuns.some(run => run.fallback)) throw new Error("Required provider evidence is unavailable or stale; prepare_task_context is required.");
  const graphCurrent = !!architecture.graph?.workspaceHash && architecture.graph.workspaceHash === await graphWorkspaceHash(root);
  const policy = await ProjectFilePolicy.load(root);
  let approvedScope = architecture.approvedScope;
  if (approvedScope.length === 0) {
    approvedScope = policy.configuredRoots();
  }
  const fullApprovedScope = approvedScope;
  const requestedSet = new Set(requestedFiles.map((file) => path.relative(root, path.resolve(root, file)).replace(/\\/g, "/")));

  const knowledgeBudget = Math.max(0, Math.floor(budget * 0.15));
  knowledge.documents = trimKnowledge(knowledge.documents, Math.floor(knowledgeBudget * 0.75));
  knowledge.decisions = trimKnowledge(knowledge.decisions, Math.floor(knowledgeBudget * 0.25));
  const knowledgeTokens = knowledge.documents.reduce((total, item) => total + estimateTokens(JSON.stringify(item)), 0) +
                          knowledge.decisions.reduce((total, item) => total + estimateTokens(JSON.stringify(item)), 0);
  const unusedKnowledge = Math.max(0, knowledgeBudget - knowledgeTokens);

  const architectureBudget = Math.max(0, Math.floor(budget * 0.20));
  const visibleArchitecture = trimArchitecture(architecture.nodes, architecture.edges, architecture.seeds, architectureBudget);
  architecture.nodes = visibleArchitecture.nodes;
  architecture.edges = visibleArchitecture.edges;
  architecture.approvedScope = fullApprovedScope.filter((scope) => architecture.nodes.some((node) => node.path === scope) || requestedSet.has(scope)).slice(0, 50);
  let architectureTokens = estimateTokens(JSON.stringify({ nodes: architecture.nodes, edges: architecture.edges }));
  const unusedArchitecture = Math.max(0, architectureBudget - architectureTokens);

  const baseCodeBudget = Math.max(0, Math.floor(budget * 0.55));
  let codeBudget = baseCodeBudget + unusedKnowledge + unusedArchitecture;

  let retrieval = await searchCodeContext(root, request.task, approvedScope, { topK: 5, runner: options.runner, providerHome: options.providerHome });
  const retrievalInvocations: unknown[] = retrieval.invocation ? [retrieval.invocation] : [];
  const testsInitially = retrieval.chunks.filter((chunk) => /(?:^|\/)(?:test|tests|__tests__)(?:\/|\b)|\.(?:test|spec)\./i.test(chunk.path));
  const preliminary = Math.min(1, (architecture.nodes.length > 0 ? 0.25 : 0) + (retrieval.chunks.length > 0 ? 0.35 : 0) + (testsInitially.length > 0 ? 0.15 : 0) + (knowledge.trust === "healthy" ? 0.15 : 0));
  if (preliminary < 0.85 && codeBudget > chunkTokens(retrieval.chunks)) {
    approvedScope = [...new Set([...approvedScope, ...policy.configuredRoots()])];
    const expanded = await searchCodeContext(root, request.task, approvedScope, { topK: 10, runner: options.runner, providerHome: options.providerHome });
    if (expanded.invocation) retrievalInvocations.push(expanded.invocation);
    retrieval = { ...expanded, chunks: dedupeChunks([...retrieval.chunks, ...expanded.chunks]) };
  }
  // A lexical/semantic hit may resolve a disconnected module or a request
  // whose words did not match any graph label. Include its current callers and
  // contracts without allowing missing graph edges to hide relevant code.
  const retrievedPaths = [...new Set(retrieval.chunks.map(chunk => chunk.path))];
  if (retrievedPaths.some(file => !architecture.nodes.some(node => node.path === file))) {
    const expandedArchitecture = await architectureNeighborhood(root, request.task, [...requestedFiles, ...retrievedPaths], config.providers.policy === "native");
    const visible = trimArchitecture(expandedArchitecture.nodes, expandedArchitecture.edges, expandedArchitecture.seeds, architectureBudget);
    const expandedTokens = estimateTokens(JSON.stringify({ nodes: visible.nodes, edges: visible.edges }));
    codeBudget = Math.max(0, codeBudget - Math.max(0, expandedTokens - architectureTokens));
    architectureTokens = expandedTokens;
    Object.assign(architecture, expandedArchitecture, { nodes: visible.nodes, edges: visible.edges });
    architecture.approvedScope = expandedArchitecture.approvedScope.filter(scope => visible.nodes.some(node => node.path === scope) || requestedSet.has(scope)).slice(0, 50);
  }
  const trimmed = trimChunks(retrieval.chunks, codeBudget);
  const tests = trimmed.filter((chunk) => /(?:^|\/)(?:test|tests|__tests__)(?:\/|\b)|\.(?:test|spec)\./i.test(chunk.path));
  const primary = trimmed.filter((chunk) => !tests.includes(chunk) && (requestedSet.has(chunk.path) || architecture.seeds.some((id) => architecture.graph?.nodes.find((node) => node.id === id)?.path === chunk.path)));
  const secondary = trimmed.filter((chunk) => !tests.includes(chunk) && !primary.includes(chunk));

  // Progressive Code Skeletonization:
  // For secondary code chunks that exceeded budget or were dropped, generate interface/skeleton outlines.
  const trimmedKeySet = new Set(trimmed.map((c) => `${c.path}:${c.startLine}-${c.endLine}`));
  const droppedSecondaryChunks = retrieval.chunks.filter((c) => {
    if (trimmedKeySet.has(`${c.path}:${c.startLine}-${c.endLine}`)) return false;
    const isTest = /(?:^|\/)(?:test|tests|__tests__)(?:\/|\b)|\.(?:test|spec)\./i.test(c.path);
    const isPrimary = requestedSet.has(c.path) || architecture.seeds.some((id) => architecture.graph?.nodes.find((node) => node.id === id)?.path === c.path);
    return !isTest && !isPrimary;
  });

  const skeletons: Array<{ path: string; outline: string; tokenSavings: number }> = [];
  const skeletonizedPaths = new Set<string>();
  // Outlines spend the code budget that full chunks left unused; they are not free.
  let skeletonBudget = Math.max(0, codeBudget - chunkTokens(trimmed));
  for (const chunk of droppedSecondaryChunks) {
    if (skeletonizedPaths.has(chunk.path)) continue;
    const skel = generateCodeSkeleton(chunk.content, chunk.path);
    const cost = estimateTokens(`${chunk.path}\n${skel.skeleton}`);
    if (cost > skeletonBudget) continue;
    skeletonBudget -= cost;
    skeletons.push({
      path: chunk.path,
      outline: skel.skeleton,
      tokenSavings: Math.max(0, skel.originalTokens - skel.skeletonTokens),
    });
    skeletonizedPaths.add(chunk.path);
  }

  const relevantPaths = new Set([...approvedScope, ...trimmed.map((chunk) => chunk.path)]);
  const claims = claimReport.results.flatMap((result) => {
    if (result.status !== "verified") return [];
    const claim = claimStore.claims.find((candidate) => candidate.id === result.id);
    if (!claim || !claim.evidence.some((item) => relevantPaths.has(item.path))) return [];
    return [{ id: result.id, statement: result.statement, evidence: claim.evidence.map((item) => item.lines ? `${item.path}:${item.lines[0]}-${item.lines[1]}` : item.path) }];
  });
  // Only conflicts about the files this request is about, refuted first, capped: listing every
  // stale claim in the project buried the pack (one pack carried 18 such lines, all noise).
  const conflictRank: Record<string, number> = { refuted: 0, missing: 1, stale: 2 };
  const relevantConflicts = claimReport.results
    .filter((result) => ["refuted", "stale", "missing"].includes(result.status))
    .filter((result) => { const claim = claimStore.claims.find((candidate) => candidate.id === result.id); return !claim || claim.evidence.some((item) => relevantPaths.has(item.path)); })
    .sort((a, b) => (conflictRank[a.status] ?? 9) - (conflictRank[b.status] ?? 9));
  const MAX_CLAIM_CONFLICTS = 6;
  const conflicts = [
    ...relevantConflicts.slice(0, MAX_CLAIM_CONFLICTS).map((result) => `${result.id} is ${result.status}: ${result.statement}`),
    ...(relevantConflicts.length > MAX_CLAIM_CONFLICTS ? [`…${relevantConflicts.length - MAX_CLAIM_CONFLICTS} more stale/refuted claim(s) about these files omitted.`] : []),
    ...architecture.edges.filter((edge) => edge.trustState === "contested").map((edge) => `Contested ${edge.relation}: ${edge.from} -> ${edge.to}`),
  ];
  const graphUnknowns = architecture.graph?.unknowns ?? [];
  const unknowns = [
    ...(knowledge.trust === "degraded" ? [`GraphWard knowledge has ${knowledge.citationDrift} missing reference(s), ${knowledge.staleEvidence} stale citation(s) and ${knowledge.documentDrift ?? 0} document(s) whose cited source changed; affected prose was not loaded. Re-verify and run \`gw evidence-record .\`.`] : []),
    ...(knowledge.trust === "unverifiable" ? ["GraphWard knowledge has no recorded citation snapshot; prose was not promoted as verified context."] : []),
    ...[...graphUnknowns].sort((a, b) => Number(approvedScope.some(file => b.includes(file))) - Number(approvedScope.some(file => a.includes(file))) || relevance(b, words(request.task)) - relevance(a, words(request.task))),
    ...(options.skipClaims ? [CLAIMS_SKIPPED_NOTE] : []),
    ...(!graphCurrent ? ["Canonical graph freshness is unverified or stale; call prepare_task_context before implementation."] : []),
    ...(retrieval.fallbackUsed ? [retrieval.message] : []),
    ...providerRuns.filter(run => run.fallback).map(run => `${run.name}: ${run.message}`),
    ...(retrieval.staleRejected > 0 ? [`CCE returned ${retrieval.staleRejected} stale span(s), which were rejected.`] : []),
    ...(retrieval.scopeRejected > 0 ? [`CCE returned ${retrieval.scopeRejected} out-of-scope span(s), which were rejected.`] : []),
  ];
  const impact = requestedFiles.length > 0 ? await analyzeImpact(root, requestedFiles) : undefined;
  const requiredGates = [
    classification.route.includes("security-gates") && "security review",
    classification.route.includes("api-gates") && "api-diff",
    classification.route.includes("migration-gates") && "migration-lint",
    ["mutate", "ambiguous"].includes(classification.intent) && "type-check",
    ["mutate", "ambiguous"].includes(classification.intent) && "targeted tests",
  ].filter((value): value is string => Boolean(value));
  // Only real test files: a source file here sends the agent to "run" a module that is not a test.
  const testsToRun = [...new Set([...(impact?.testsToRun ?? []), ...tests.map((chunk) => chunk.path)])].filter(isTestFile);
  const confidence = Math.min(graphCurrent && !retrieval.fallbackUsed ? 0.9 : 0.65,
    (architecture.nodes.length > 0 ? 0.25 : 0) +
    (trimmed.length > 0 ? 0.30 : 0) +
    (testsToRun.length > 0 ? 0.15 : 0) +
    (claims.length > 0 ? 0.15 : 0) +
    (knowledge.trust === "healthy" ? 0.15 : knowledge.trust === "empty" ? 0.05 : 0),
  );
  const stopConditions = [architecture.nodes.length > 0, trimmed.length > 0, testsToRun.length > 0, conflicts.length === 0, unknowns.length === 0];
  const stopReason = stopConditions.every(Boolean) && confidence >= 0.85
    ? "Required components, current implementation evidence, dependency paths, and tests were resolved above the confidence threshold."
    : `Stopped at the token/scope boundary with confidence ${confidence.toFixed(2)}; unresolved items are explicit and must be checked before implementation.`;
  const statuses = providerManifest?.providers ?? [];
  const graphify = statuses.find((status) => status.name === "graphify");
  const cce = statuses.find((status) => status.name === "cce");
  const graphifyRun = providerRuns.find((status) => status.name === "graphify");
  const codeTokens = chunkTokens(trimmed) + skeletons.reduce((total, item) => total + estimateTokens(`${item.path}\n${item.outline}`), 0);

  let negativeConstraints: NegativeConstraint[] = [];
  try {
    const experiments = await loadExperiments(root);
    const DEFAULT_TTL_DAYS = 30;
    let ttlDays = DEFAULT_TTL_DAYS;
    try {
      const configPath = path.join(root, '.graphward', 'gw.config.json');
      if (existsSync(configPath)) {
        const configContent = await readFile(configPath, 'utf8');
        const config = JSON.parse(configContent);
        if (typeof config.negativeConstraintTTLDays === 'number') {
          ttlDays = config.negativeConstraintTTLDays;
        }
      }
    } catch { /* use default */ }
    const ttlCutoff = new Date(Date.now() - ttlDays * 86_400_000).toISOString();
    const reverts = experiments
      .filter((e) => e.verdict === "REVERT")
      .filter((e) => !e.closedAt || e.closedAt >= ttlCutoff);
    const taskWords = words(request.task);
    const relevantReverts = reverts.filter((e) => {
      if (requestedSet.has(e.targetFile)) return true;
      const targetBase = path.basename(e.targetFile);
      if (taskWords.some((w) => e.targetFile.toLowerCase().includes(w) || targetBase.toLowerCase().includes(w))) return true;
      const hypoWords = words(`${e.hypothesis} ${e.goal}`);
      return taskWords.some((w) => hypoWords.includes(w));
    });
    negativeConstraints = relevantReverts.slice(0, 5).map((e) => ({
      experimentId: e.id,
      targetFile: e.targetFile,
      targetSymbol: e.targetSymbol,
      hypothesis: e.hypothesis,
      revertReason: e.revertReason || "unspecified",
      failedAt: e.closedAt,
      deltaPercent: e.deltaPercent,
    }));
  } catch {
    // Non-fatal if no experiment ledger exists
  }

  // Multi-Hop Execution Path Tracing:
  const callChains: Array<{ from: string; to: string; chain: string[] }> = [];
  if (architecture.seeds.length > 0 && architecture.graph) {
    const targetCandidates = [
      ...testsToRun,
      ...architecture.nodes.filter((n) => !architecture.seeds.includes(n.id)).map((n) => n.id),
    ].slice(0, 5);

    for (const seed of architecture.seeds.slice(0, 3)) {
      for (const target of targetCandidates) {
        try {
          const paths = await findExecutionPaths(root, seed, target, { maxDepth: 4 });
          for (const p of paths) {
            if (p.nodes.length > 1) {
              callChains.push({ from: seed, to: target, chain: p.nodes });
            }
          }
          if (callChains.length >= 5) break;
        } catch {
          // ignore path search failure
        }
      }
      if (callChains.length >= 5) break;
    }
  }

  // Dynamic Unknown Boundary and Runtime Invocation Analysis
  const affectedNodeIds = new Set<string>([
    ...architecture.seeds,
    ...architecture.nodes.map((n) => n.id),
  ]);
  if (architecture.graph) {
    for (const node of architecture.graph.nodes) {
      if (node.path && (requestedSet.has(node.path) || requestedFiles.includes(node.path))) {
        affectedNodeIds.add(node.id);
      }
    }
  }

  let hasUnknownCallers = false;
  if (architecture.graph) {
    const isUnknownNode = (node: { id: string; kind?: string; metadata?: Record<string, unknown> }) =>
      node.kind === "unknown_boundary" || node.id.startsWith("unknown:") || Boolean(node.metadata?.boundaryType);

    const isUnknownEdge = (edge: { from: string; to: string; relation?: string; metadata?: Record<string, unknown> }) =>
      edge.relation === "reaches_unknown" ||
      edge.from.startsWith("unknown:") ||
      edge.to.startsWith("unknown:") ||
      Boolean(edge.metadata?.boundaryType);

    const unknownNodeIds = new Set<string>(
      architecture.graph.nodes.filter(isUnknownNode).map((n) => n.id)
    );

    // 1. Check if any affected node itself is an unknown boundary
    for (const id of affectedNodeIds) {
      if (unknownNodeIds.has(id) || id.startsWith("unknown:")) {
        hasUnknownCallers = true;
        break;
      }
    }

    // 2. Check if any edge connects an affected node to/from an unknown boundary
    if (!hasUnknownCallers) {
      for (const edge of architecture.graph.edges) {
        const connectsUnknown = unknownNodeIds.has(edge.from) || unknownNodeIds.has(edge.to) || isUnknownEdge(edge);
        if (connectsUnknown && (affectedNodeIds.has(edge.from) || affectedNodeIds.has(edge.to))) {
          hasUnknownCallers = true;
          break;
        }
      }
    }

    // 3. Check if any unknown boundary node originates in an affected file
    if (!hasUnknownCallers) {
      for (const node of architecture.graph.nodes) {
        if (isUnknownNode(node)) {
          if (node.path && (requestedSet.has(node.path) || requestedFiles.includes(node.path))) {
            hasUnknownCallers = true;
            break;
          }
          if (node.evidence && node.evidence.some((ev) => requestedFiles.some((f) => ev.startsWith(f)))) {
            hasUnknownCallers = true;
            break;
          }
        }
      }
    }

    // 4. Check if graph unknowns mention any affected file or symbol
    if (!hasUnknownCallers && architecture.graph.unknowns && architecture.graph.unknowns.length > 0) {
      const mentionsAffected = architecture.graph.unknowns.some((u) =>
        requestedFiles.some((f) => u.includes(f)) || Array.from(affectedNodeIds).some((id) => u.includes(id))
      );
      if (mentionsAffected) {
        hasUnknownCallers = true;
      }
    }
  }

  // Query recorded runtime observations for affected symbols
  let observedRuntimeInvocations = 0;
  for (const dbPath of [
    path.join(root, ".graphward", "graphward.db"),
    path.join(root, ".graphward", "graph", "store.db"),
    path.join(root, ".graphward", "store.db"),
  ]) {
    if (existsSync(dbPath)) {
      try {
        const observations = await readRuntimeObservations(dbPath);
        for (const obs of observations) {
          if (affectedNodeIds.has(obs.fromSymbol) || affectedNodeIds.has(obs.toSymbol)) observedRuntimeInvocations += obs.count || 0;
        }
      } catch { unknowns.push("Runtime observations could not be read without modifying the database."); }
      break;
    }
  }

  try {
    const runtimeGraphPath = path.join(root, ".graphward", "graph", "runtime-graph.json");
    if (existsSync(runtimeGraphPath)) {
      const raw = JSON.parse(await readFile(runtimeGraphPath, "utf8"));
      if (raw && Array.isArray(raw.nodes)) {
        for (const node of raw.nodes) {
          if (node.path && (requestedSet.has(node.path) || requestedFiles.includes(node.path))) {
            const count = typeof node.metadata?.invocations === "number" ? node.metadata.invocations
              : typeof node.metadata?.observations === "number" ? node.metadata.observations
              : typeof node.metadata?.count === "number" ? node.metadata.count
              : 0;
            observedRuntimeInvocations += count;
          }
        }
      }
    }
  } catch {
    // Non-fatal
  }

  if (architecture.graph) {
    for (const node of architecture.graph.nodes) {
      if (affectedNodeIds.has(node.id)) {
        if (typeof node.metadata?.runtimeInvocations === "number") {
          observedRuntimeInvocations += node.metadata.runtimeInvocations;
        } else if (typeof node.metadata?.observations === "number") {
          observedRuntimeInvocations += node.metadata.observations;
        }
      }
    }
    for (const edge of architecture.graph.edges) {
      if (affectedNodeIds.has(edge.from) || affectedNodeIds.has(edge.to)) {
        if (typeof edge.metadata?.runtimeInvocations === "number") {
          observedRuntimeInvocations += edge.metadata.runtimeInvocations;
        } else if (typeof edge.metadata?.observations === "number") {
          observedRuntimeInvocations += edge.metadata.observations;
        } else if (typeof edge.metadata?.count === "number") {
          observedRuntimeInvocations += edge.metadata.count;
        }
      }
    }
  }

  const evidencePolicy = evaluateEvidencePolicy({
    task: request.task,
    changedFiles: requestedFiles,
    dependentTestCount: testsToRun.length,
    isPublicApi: classification.kind === "api-change",
    isDatabaseSchema: classification.kind === "database-change",
    isPaymentContract: request.task.toLowerCase().includes("pay") || requestedFiles.some((f: string) => f.includes("pay")),
    hasUnknownCallers,
    routeExposure: classification.domains.includes("api"),
    runtimeInvocations: observedRuntimeInvocations > 0 ? observedRuntimeInvocations : undefined,
  });

  // Graph nodes already carry confidence and trust state; repeating them as one badge per
  // node doubled the architecture payload outside the budget. Badges cover code spans only.
  const provenanceBadges: Array<{ entityId: string; badge: string; source: string; confidence: string }> = [];
  for (const chunk of trimmed) {
    provenanceBadges.push({
      entityId: `${chunk.path}:${chunk.startLine}-${chunk.endLine}`,
      badge: "PROV:CURRENT-SOURCE",
      source: chunk.provider === "cce" ? "CCE-RETRIEVAL" : "LEXICAL-RETRIEVAL",
      confidence: "UNMEASURED",
    });
  }

  // Claims spend whatever the knowledge/architecture/code sections left unused, most
  // relevant first (requested files, then retrieved spans), so the pack honours its budget.
  const claimRank = (claim: (typeof claims)[number]) => claim.evidence.some((item) => requestedSet.has(item.replace(/:\d+-\d+$/, ""))) ? 0 : claim.evidence.some((item) => trimmed.some((chunk) => item.startsWith(chunk.path))) ? 1 : 2;
  let claimBudget = Math.max(0, budget - knowledgeTokens - architectureTokens - codeTokens);
  const budgetedClaims: typeof claims = [];
  for (const claim of [...claims].sort((a, b) => claimRank(a) - claimRank(b))) {
    const cost = estimateTokens(JSON.stringify(claim));
    if (cost > claimBudget) continue;
    claimBudget -= cost;
    budgetedClaims.push(claim);
  }
  const claimTokens = budgetedClaims.reduce((total, claim) => total + estimateTokens(JSON.stringify(claim)), 0);
  if (budgetedClaims.length < claims.length) unknowns.push(`${claims.length - budgetedClaims.length} verified claim(s) omitted to fit the ${budget}-token budget; raise budget or narrow files to include them.`);
  const visibleIds = new Set(architecture.nodes.map((node) => node.id));
  const visibleSeeds = architecture.seeds.filter((seed) => visibleIds.has(seed));

  const base: Omit<ContextPackV2, "markdown"> = {
    schemaVersion: 2,
    projectRoot: root,
    sourceGeneration: snapshot.workspaceHash,
    retrievalScope: approvedScope,
    // Provider fallback is disclosed in unknowns and providerContribution. When providers are
    // required it already failed above; under policy "auto" native retrieval is the designed
    // fallback and asking the user to accept it cost an extra prompt per task. A stale graph
    // still needs a decision because impact analysis would describe old code.
    requiresDecision: !graphCurrent,
    providerContribution: {
      cceAccepted: trimmed.filter(chunk => chunk.provider === "cce").length,
      graphifyNodes: architecture.nodes.filter(node => { const metadata = architecture.graph?.nodes.find(item => item.id === node.id)?.metadata; return metadata?.provider === "graphify" || Array.isArray(metadata?.providers) && metadata.providers.includes("graphify"); }).length,
      invocation: retrieval.invocation,
      invocations: retrievalInvocations,
      fallbackReason: retrieval.fallbackUsed ? retrieval.message : undefined,
      confidenceMethod: "heuristic",
    },
    generatedAt: new Date().toISOString(),
    task: request.task,
    classification,
    evidencePolicy,
    provenanceBadges,
    knowledge: {
      ...knowledge,
      constraints: [
        ...knowledge.decisions.map((decision) => decision.title),
        ...negativeConstraints.map((nc) => `AVOID: '${nc.hypothesis}' on ${nc.targetFile} regressed/failed (${nc.revertReason})`),
      ],
    },
    architecture: {
      seeds: visibleSeeds,
      nodes: architecture.nodes,
      edges: architecture.edges,
      approvedScope,
      callChains: callChains.length > 0 ? callChains : undefined,
    },
    code: {
      primary,
      secondary,
      tests,
      skeletons: skeletons.length > 0 ? skeletons : undefined,
    },
    evidence: trimmed.map((chunk) => ({ path: chunk.path, lines: [chunk.startLine, chunk.endLine], hash: chunk.contentHash, provider: chunk.provider, current: true })),
    claims: budgetedClaims,
    conflicts,
    negativeConstraints,
    unknowns: [...new Set(unknowns)],
    risk: { level: classification.risk, requiredGates, testsToRun },
    tokenAllocation: { budget, knowledge: knowledgeTokens + claimTokens, architecture: architectureTokens, code: codeTokens, reserve: Math.max(0, budget - knowledgeTokens - claimTokens - architectureTokens - codeTokens), used: knowledgeTokens + claimTokens + architectureTokens + codeTokens },
    overallConfidence: confidence,
    stopReason,
    providers: {
      graphify: {
        version: graphify?.detectedVersion ?? graphify?.requiredVersion,
        health: graphify?.health === "healthy" && graphifyRun?.health === "current" ? "healthy" : graphifyRun?.health ?? graphify?.health ?? "unrecorded",
        fallback: !graphify || graphify.health !== "healthy" || graphifyRun?.fallback !== false,
      },
      cce: { version: cce?.detectedVersion ?? cce?.requiredVersion, health: retrieval.providerHealth, fallback: retrieval.fallbackUsed },
    },
  };
  return budgetCompletePack(base);
}
