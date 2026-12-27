import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { runProcessSync } from "../process/index.js";
import { collectProjectFiles, ProjectFilePolicy } from "../project-files/index.js";
import { validateGraph, type DependencyGraph, type GraphNode, type GraphEdge } from "./schema.js";
import { buildDependencyGraph, loadExistingGraph, mergeIncrementalUpdate } from "./builders/dependency.js";
import { reconcileGraphifyEvidence } from "./provider-evidence.js";
import { factualEdge, nodeSourcePath } from "./trust.js";
export { factualEdge, nodeSourcePath } from "./trust.js";

export type {
  DependencyGraph,
  GraphNode,
  GraphEdge,
  Confidence,
  EvidenceStrength,
  EvidenceScope,
  EvidenceKind,
  ConfidenceState,
  EvidenceSource,
  Evidence,
  MultiEvidenceEdge,
  UnknownBoundaryType,
  Snapshot,
  UnknownBoundary,
  UserAssertion,
  Inference,
  Change,
} from "./schema.js";
export {
  validateGraph,
  SchemaValidationError,
  calculateCalibratedConfidence,
  generateWhyExplanation,
  createUnknownBoundaryNode,
  createUnknownBoundaryEdge,
  UNKNOWN_DYNAMIC_TARGET,
  UNKNOWN_DYNAMIC_CALL,
  UNKNOWN_RUNTIME_PATH,
  UNKNOWN_REFLECTION,
  UNKNOWN_EXTERNAL_SYSTEM,
} from "./schema.js";
export type { SymbolId, SymbolOrigin, RuntimeSymbolHint, ResolvedRuntimeSymbol } from "./symbol-identity.js";
export {
  formatSymbolUri,
  parseSymbolUri,
  createSymbolId,
  computeSignatureHash,
  computeDeclarationHash,
  getOverloadQualifiedName,
  resolveRuntimeSymbol,
} from "./symbol-identity.js";
export type { LanguageParser, ParseResult, CanonicalSymbolKind, CanonicalRelationKind } from "./parsers/interface.js";
export { defaultParserRegistry } from "./parsers/interface.js";
export { TypeScriptCompilerResolver, loadTypeScriptCompiler, discoverTsConfigs } from "./parsers/typescript-compiler.js";
export { SqlitePartitionedStore } from "../storage/sqlite-store.js";
export type { ResourceBudget, ResourceState } from "../governor/resource-governor.js";
export { ResourceGovernor, defaultGovernor } from "../governor/resource-governor.js";
export { HierarchicalGraphPartitioner, HierarchicalGraphPartitioner as HierarchicalPartitioner } from "./partitioning.js";
export type { PartitionLevel, GlobalGraphSlice, PackageGraphSlice, CommunityGraphSlice, TaskGraphSlice } from "./partitioning.js";

const SOURCE_EXT_RE = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs|py|go|rs|rb|java|kt)$/;
const GRAPH_INPUT_RE = /(?:^|\/)(?:tsconfig(?:\.[^/]+)?\.json|package\.json|requirements\.txt|pyproject\.toml|go\.mod|Cargo\.toml|\.gitignore|\.gwignore|\.eiignore)$/;

/**
 * Names the background build that is running, or that failed. Under the ignored state folder: a
 * clone would otherwise show it as a new file.
 */
export const GRAPH_REBUILD_MARKER = ".graphward/.hooks-state/graph-rebuild.json";

/** Bump when extraction changes edges for files whose bytes did not change. 2: Python project imports resolve to files. 3: JavaScript and TypeScript functions are read with a parser. 4: imports between the packages of one project resolve to files. */
export const GRAPH_BUILDER = 4;

/** True for a graph an older builder made of files it read differently: extending it would keep the gaps. */
export function graphNeedsRebuild(graph: { builder?: number; nodes: Array<{ path?: string }> }): boolean {
  return (graph.builder ?? 1) < 4 && graph.nodes.some(node => /\.(?:[cm]?[jt]sx?|py)$/.test(node.path ?? "")) || graphImportsOutdated(graph);
}

/** True for a graph whose Python imports predate project-import resolution: tests chosen from it would be too few. */
export function graphImportsOutdated(graph: { builder?: number; nodes: Array<{ path?: string }> }): boolean {
  return (graph.builder ?? 1) < 2 && graph.nodes.some(node => node.path?.endsWith(".py"));
}

/**
 * Whether an incremental update of `files` must rebuild the native graph in full anyway: there is no
 * graph to extend, a graph input changed, an unresolved import may now resolve (no diagnostic ownership index), or the
 * graph predates the current builder.
 */
function incrementalNeedsFullBuild(existing: DependencyGraph | null | undefined, files: string[]): boolean {
  // Merging into nothing would save a graph of the changed files alone, which later updates then
  // extend: a clone kept a handful of files mapped and still reported itself up to date.
  if (!existing?.nodes.some(node => node.kind === "module")) return true;
  return files.some(file => GRAPH_INPUT_RE.test(file)) || !!existing?.unknowns.some(item => item.startsWith("unresolved import")) || !!(existing && graphNeedsRebuild(existing));
}

export interface BuildGraphOptions {
  update?: boolean;
  files?: string[];
  write?: boolean;
  providerEvidence?: boolean;
  /** Workspace hash the caller already computed for this exact tree (skips a second full walk). */
  workspaceHash?: string;
  /** Per-file digests behind `workspaceHash` (recorded beside graphs built outside git). */
  workspaceFiles?: Record<string, string>;
  /**
   * Run the installed SCIP indexers first (src/graph/scip-indexers.ts), unless `graph.scip` is
   * "off" or "read". Set by explicit builds (`gw map`, initialize, setup), never by hooks.
   */
  scipIndexers?: boolean;
}

export interface BuildGraphResult {
  graphPath: string;
  nodeCount: number;
  edgeCount: number;
  fileCount: number;
  wasIncremental: boolean;
  /** What a SCIP index added, when one was read. */
  scip?: import("./parsers/scip-index.js").ScipMergeResult;
  /** The SCIP indexers this build ran or skipped. */
  scipIndexers?: import("./scip-indexers.js").ScipIndexerRun[];
}

// Current git HEAD sha, or undefined for non-git dirs.
function gitHead(root: string): string | undefined {
  const result = runProcessSync({ command: "git", args: ["rev-parse", "HEAD"], cwd: root, timeoutMs: 10_000 });
  return result.exitCode === 0 ? result.stdout.trim() || undefined : undefined;
}

export async function graphWorkspaceHash(root: string): Promise<string> {
  return (await graphWorkspaceState(root)).hash;
}

/** The workspace hash plus the per-file digests it was computed from. */
export async function graphWorkspaceState(root: string): Promise<{ hash: string; files: Record<string, string> }> {
  const policy = await ProjectFilePolicy.load(root);
  const files = await collectProjectFiles(policy, { accept: (rel) => SOURCE_EXT_RE.test(rel) || GRAPH_INPUT_RE.test(rel) });
  files.sort((a, b) => a.localeCompare(b));
  const hash = createHash("sha256");
  hash.update(policy.generationKey()).update("\0");
  // Per-file digests from the stat-validated cache: a freshness check no longer reads every file.
  const { FileHashCache } = await import("../providers/file-hash-cache.js");
  const cache = await FileHashCache.load(root);
  const digests: Record<string, string> = {};
  for (const file of files) {
    const relative = path.relative(root, file).replace(/\\/g, "/");
    const hashed = await cache.hash(file, relative);
    const digest = hashed && !("skipped" in hashed) ? hashed.hash : "unreadable";
    digests[relative] = digest;
    hash.update(relative).update("\0");
    hash.update(digest).update("\0");
  }
  await cache.save();
  return { hash: hash.digest("hex"), files: digests };
}

/**
 * Per-file digests recorded with a graph built outside git. Git answers "what changed since the
 * graph" everywhere else; without it (an umbrella folder of several repositories) every change
 * used to force a full rebuild. The sidecar lets freshness diff file digests instead.
 */
const SOURCE_HASHES = path.join(".graphward", "graph", "source-hashes.json");

async function writeSourceHashes(root: string, workspaceHash: string, files: Record<string, string>): Promise<void> {
  try {
    const { writeProtectedFile } = await import("../manifest/lock.js");
    await writeProtectedFile(root, path.join(root, SOURCE_HASHES), `${JSON.stringify({ schemaVersion: 1, workspaceHash, files })}\n`);
  } catch { /* an optimisation only: freshness falls back to a full rebuild */ }
}

async function readSourceHashes(root: string, workspaceHash: string | undefined): Promise<Record<string, string> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path.join(root, SOURCE_HASHES), "utf8")) as { schemaVersion?: number; workspaceHash?: string; files?: Record<string, string> };
    // Only digests recorded for exactly the graph on disk are a valid baseline.
    if (parsed.schemaVersion === 1 && parsed.files && workspaceHash && parsed.workspaceHash === workspaceHash) return parsed.files;
  } catch { /* none recorded */ }
  return undefined;
}

/** Files whose digest differs between two recordings (added, edited or deleted). */
function changedDigests(before: Record<string, string>, after: Record<string, string>): string[] {
  const changed = new Set<string>();
  for (const [file, digest] of Object.entries(after)) if (before[file] !== digest) changed.add(file);
  for (const file of Object.keys(before)) if (!(file in after)) changed.add(file);
  return [...changed].sort();
}

export async function buildGraph(root: string, options: BuildGraphOptions = {}): Promise<BuildGraphResult> {
  const graphDir = path.join(root, ".graphward", "graph");
  const graphPath = path.join(graphDir, "dependency-graph.json");

  let result: Awaited<ReturnType<typeof buildDependencyGraph>>;
  let wasIncremental = false;

  if (options.update && options.files && options.files.length > 0) {
    // Incremental: build only for changed files, then merge into existing graph
    const existing = await loadExistingGraph(graphPath);
    // A newly supplied target can resolve an unchanged importer's diagnostic.
    // Without a complete diagnostic ownership index, rebuild this native slice
    // rather than carrying forward unresolved-import claims indefinitely.
    if (incrementalNeedsFullBuild(existing, options.files)) {
      result = await buildDependencyGraph(root);
    } else {
    result = await buildDependencyGraph(root, { files: options.files, baseGraph: existing ?? undefined });
    if (existing) {
      const merged = await mergeIncrementalUpdate(existing, result.graph, options.files);
      result = { ...result, graph: merged, nodeCount: merged.nodes.length, edgeCount: merged.edges.length };
      wasIncremental = true;
    }
    }
  } else {
    // Full build
    result = await buildDependencyGraph(root);
  }

  result.graph.builder = GRAPH_BUILDER;
  // Stamp the graph with the current commit for freshness checks.
  const head = gitHead(root);
  if (head) result.graph.commit = head;
  let workspaceFiles = options.workspaceFiles;
  if (options.workspaceHash && !workspaceFiles) {
    result.graph.workspaceHash = options.workspaceHash;
  } else {
    const state = workspaceFiles && options.workspaceHash ? { hash: options.workspaceHash, files: workspaceFiles } : await graphWorkspaceState(root);
    result.graph.workspaceHash = state.hash;
    workspaceFiles = state.files;
  }
  if (!head && workspaceFiles && options.write !== false) await writeSourceHashes(root, result.graph.workspaceHash, workspaceFiles);

  // GraphWard remains canonical. Fresh Graphify output can corroborate or enrich the
  // native graph, while stale/out-of-scope provider evidence is rejected.
  const { loadGwConfig } = await import("../config/index.js");
  let providerQuarantine: Awaited<ReturnType<typeof reconcileGraphifyEvidence>> | undefined;
  if (options.providerEvidence !== false && (await loadGwConfig(root)).providers.policy !== "native") {
    const reconciliation = await reconcileGraphifyEvidence(root, result.graph);
    result.graph = reconciliation.graph;
    providerQuarantine = reconciliation;
  }
  // Call edges a SCIP indexer resolved with type information (index.scip, .graphward/scip/*.scip).
  const graphOptions = ((await loadGwConfig(root)).graph ?? {}) as { scip?: unknown };
  let scip: BuildGraphResult["scip"];
  let scipIndexers: BuildGraphResult["scipIndexers"];
  if (options.scipIndexers && graphOptions.scip !== "off" && graphOptions.scip !== "read") {
    const { runScipIndexers } = await import("./scip-indexers.js");
    const sources = [...new Set(result.graph.nodes.filter((node) => node.kind === "module" && typeof node.path === "string").map((node) => node.path as string))];
    const timeoutMs = typeof (graphOptions as { scipTimeoutMs?: unknown }).scipTimeoutMs === "number" ? (graphOptions as { scipTimeoutMs: number }).scipTimeoutMs : undefined;
    scipIndexers = await runScipIndexers(root, sources, { timeoutMs }).catch(() => undefined);
  }
  if (graphOptions.scip !== "off") {
    const { mergeScipCallEdges } = await import("./parsers/scip-index.js");
    scip = await mergeScipCallEdges(root, result.graph).catch(() => undefined);
  }
  result.nodeCount = result.graph.nodes.length;
  result.edgeCount = result.graph.edges.length;

  // Validate before writing
  validateGraph(result.graph);

  if (options.write !== false) {
    const { writeProtectedFile } = await import("../manifest/lock.js");
    if (providerQuarantine?.quarantinedEvidence) {
      await writeProtectedFile(root, path.join(root, ".graphward", "reports", "provider-evidence-quarantine.json"), `${JSON.stringify({
        schemaVersion: 1, provider: "graphify", generatedAt: new Date().toISOString(),
        graphHash: providerQuarantine.graphHash, provenance: providerQuarantine.provenance,
        quarantinedEvidence: providerQuarantine.quarantinedEvidence,
      }, null, 2)}\n`);
    }
    await writeProtectedFile(root, graphPath, `${JSON.stringify(result.graph, null, 2)}\n`);
    // Whoever built it, an earlier failed background build no longer has to be waited out.
    if (!wasIncremental) await rm(path.join(root, GRAPH_REBUILD_MARKER), { force: true }).catch(() => {});
    // Regenerate the orientation brief so it never drifts from the graph. It gets the graph in
    // memory; re-reading and parsing the file cost ~0.3 s at 20k modules.
    try {
      const { generateBrief } = await import("../brief/index.js");
      await generateBrief(root, result.graph);
    } catch {
      // Brief is best-effort; never fail a graph build over it.
    }
  }

  return {
    graphPath: path.relative(root, graphPath).replace(/\\/g, "/"),
    nodeCount: result.nodeCount,
    edgeCount: result.edgeCount,
    fileCount: result.fileCount,
    wasIncremental,
    ...(scip?.indexes.length ? { scip } : {}),
    ...(scipIndexers?.length ? { scipIndexers } : {}),
  };
}

export { loadExistingGraph } from "./builders/dependency.js";

// ---------------------------------------------------------------------------
// Freshness: keep the on-disk graph in sync with the working tree before a query
// ---------------------------------------------------------------------------

export interface FreshnessResult {
  refreshed: boolean;
  /** How the refresh was done, when one happened. */
  mode?: "incremental" | "full";
  staleWarning?: string;
  /** A full rebuild was needed but skipped because the caller passed `deferFull`. */
  deferredFull?: boolean;
}

function graphFilePath(root: string): string {
  return path.join(root, ".graphward", "graph", "dependency-graph.json");
}

// Files changed between the graph's stamped commit and HEAD, plus uncommitted
// changes. Returns null if git can't answer (e.g. unknown commit) so the caller
// can decide to full-rebuild.
function changedSinceStamp(root: string, stampCommit: string | undefined): string[] | null {
  const files = new Set<string>();
  if (stampCommit) {
    const head = gitHead(root);
    if (head && head !== stampCommit) {
      const diff = runProcessSync({ command: "git", args: ["diff", "--name-only", stampCommit, head], cwd: root, timeoutMs: 15_000 });
      if (diff.exitCode !== 0) return null;
      for (const file of diff.stdout.split("\n")) if (file.trim()) files.add(file.trim());
    }
  }
  // `--untracked-files=all` prevents Git from collapsing an untracked source
  // directory into one `?? dir/` row that would fail the extension filter.
  const status = runProcessSync({ command: "git", args: ["status", "--porcelain", "--untracked-files=all"], cwd: root, timeoutMs: 15_000 });
  if (status.exitCode !== 0) return null;
  for (const line of status.stdout.split("\n")) {
    const file = line.slice(3).trim();
    if (file) files.add(file.includes(" -> ") ? file.split(" -> ")[1] : file);
  }
  return [...files].filter((file) => SOURCE_EXT_RE.test(file));
}

/**
 * Source files added, edited or deleted since the graph on disk was built, without rebuilding it:
 * [] when the graph describes the current files, undefined when that cannot be told. Prompt
 * context uses it to re-check exactly those files before calling a graph answer complete.
 */
export async function filesChangedSinceGraph(root: string, graph: { commit?: string; workspaceHash?: string }): Promise<string[] | undefined> {
  if (graph.workspaceHash) {
    try {
      const state = await graphWorkspaceState(root);
      if (state.hash === graph.workspaceHash) return [];
      const recorded = await readSourceHashes(root, graph.workspaceHash);
      if (recorded) return changedDigests(recorded, state.files).filter((file) => SOURCE_EXT_RE.test(file));
    } catch { /* fall back to git */ }
  }
  // Without a commit stamp, git status alone cannot say what changed before the graph was built.
  if (!graph.commit) return undefined;
  return changedSinceStamp(root, graph.commit) ?? undefined;
}

// Ensure the on-disk graph reflects the current working tree. Best-effort: any
// failure degrades to the existing (possibly stale) graph with a warning rather
// than blocking the query.
export async function ensureFreshGraph(root: string, options: { deferFull?: boolean } = {}): Promise<FreshnessResult> {
  // A full rebuild parses every source file (~30 s of CPU on a mid-size TypeScript repo), which a
  // tool hook's time limit cannot absorb. deferFull keeps the current graph and leaves the
  // rebuild to the caller (a background job); incremental refreshes still run.
  const DEFERRED: FreshnessResult = { refreshed: false, deferredFull: true };
  const existing = await loadExistingGraph(graphFilePath(root));
  if (!existing) {
    // No graph yet — build one from scratch.
    if (options.deferFull) return DEFERRED;
    try {
      await buildGraph(root, { write: true });
      return { refreshed: true, mode: "full" };
    } catch (e) {
      return { refreshed: false, staleWarning: `could not build graph: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  if (graphNeedsRebuild(existing)) {
    if (options.deferFull) return DEFERRED;
    try {
      await buildGraph(root, { write: true });
      return { refreshed: true, mode: "full" };
    } catch (e) {
      return { refreshed: false, staleWarning: `graph was built by an older version and could not be rebuilt: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  // A commit stamp alone cannot describe a dirty working tree. The source hash
  // prevents the same uncommitted files from forcing an incremental rebuild on
  // every query, while still detecting byte changes and new/deleted files.
  let workspaceHashChanged = false;
  let currentHash: string | undefined;
  let currentFiles: Record<string, string> | undefined;
  if (existing.workspaceHash) {
    try {
      const state = await graphWorkspaceState(root);
      currentHash = state.hash;
      currentFiles = state.files;
      if (existing.workspaceHash === currentHash) return { refreshed: false };
      workspaceHashChanged = true;
    } catch {
      // Fall through to the Git-based compatibility path.
    }
  }

  let changed = changedSinceStamp(root, existing.commit);
  if (changed === null && !existing.commit && workspaceHashChanged && currentFiles) {
    // Outside git: diff the digests recorded with the graph. A graph input (manifest, tsconfig,
    // ignore file) changes resolution everywhere, so it still rebuilds fully below.
    const recorded = await readSourceHashes(root, existing.workspaceHash);
    if (recorded) {
      const diff = changedDigests(recorded, currentFiles);
      if (!diff.some((file) => GRAPH_INPUT_RE.test(file))) changed = diff.filter((file) => SOURCE_EXT_RE.test(file));
    }
  }
  if (changed === null) {
    // Git couldn't answer (unknown commit / not a repo). If there was a stamp,
    // history may have diverged — rebuild fully; otherwise leave as-is.
    if (existing.commit || workspaceHashChanged) {
      if (options.deferFull) return DEFERRED;
      try {
        await buildGraph(root, { write: true });
        return { refreshed: true, mode: "full" };
      } catch {
        return { refreshed: false, staleWarning: "graph may be stale; full rebuild failed" };
      }
    }
    return { refreshed: false };
  }
  if (changed.length === 0) {
    if (workspaceHashChanged) {
      if (options.deferFull) return DEFERRED;
      try {
        await buildGraph(root, { write: true });
        return { refreshed: true, mode: "full" };
      } catch (e) {
        return { refreshed: false, staleWarning: `workspace changed but full rebuild failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    return { refreshed: false };
  }

  try {
    // A changed workspace hash is why we are here, so it must not force a full rebuild: before this,
    // every post-edit freshness check rebuilt the whole graph (7 s at 5k files, 23 s at 20k).
    if (changed.length <= 200) {
      if (options.deferFull && incrementalNeedsFullBuild(existing, changed)) return DEFERRED;
      const built = await buildGraph(root, { update: true, files: changed, write: true, workspaceHash: currentHash, workspaceFiles: currentFiles });
      return { refreshed: true, mode: built.wasIncremental ? "incremental" : "full" };
    }
    if (options.deferFull) return DEFERRED;
    await buildGraph(root, { write: true });
    return { refreshed: true, mode: "full" };
  } catch (e) {
    return { refreshed: false, staleWarning: `incremental refresh failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ---------------------------------------------------------------------------
// Impact analysis
// ---------------------------------------------------------------------------

export interface ImpactDetail {
  id: string;
  kind: string;
  label: string;
  evidence: string[];
  churn?: number;
  isTest?: boolean;
  hop: "direct" | "indirect";
}

export interface ImpactResult {
  direct: string[];
  indirect: string[];
  details: ImpactDetail[];
  testsToRun: string[];
  riskNotes: string[];
  unknowns: string[];
}

const CHURN_RISK_THRESHOLD = 8;

export async function analyzeImpact(root: string, changedFiles: string[]): Promise<ImpactResult> {
  const existing = await loadExistingGraph(graphFilePath(root));
  if (!existing) {
    return { direct: [], indirect: [], details: [], testsToRun: [], riskNotes: [], unknowns: changedFiles.map((f) => `no graph found for ${f}`) };
  }

  // Normalize changed files to module node IDs. This must cover every language
  // the parsers support — it previously stripped only ts/tsx/js/mjs/cjs/py, so a
  // changed .go/.rs/.rb/.java/.kt file produced `module:src/main.go`, which never
  // matched the `module:src/main` node built at scan time, and impact silently
  // came back empty.
  const changedIds = new Set<string>();
  const changedRels = new Set<string>();
  for (const f of changedFiles) {
    const rel = path
      .relative(root, path.resolve(root, f))
      .replace(/\\/g, "/")
      .replace(/\.(tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs|rb|java|kt)$/, "");
    changedIds.add(`module:${rel}`);
    changedRels.add(rel);
  }
  for (const node of existing.nodes) {
    if (node.kind !== "symbol") continue;
    const rel = node.id.startsWith("symbol:") ? node.id.slice("symbol:".length).split("#")[0] : node.path;
    if (rel && changedRels.has(rel)) changedIds.add(node.id);
  }
  const nodeById = new Map<string, GraphNode>(existing.nodes.map((n) => [n.id, n]));
  const policy = await ProjectFilePolicy.load(root);
  const sourcePaths = new Map<string, string>();
  for (const node of existing.nodes.filter(node => node.metadata.isTest === true)) {
    const source = await nodeSourcePath(root, node, policy);
    if (source) sourcePaths.set(node.id, source);
  }

  // Reverse adjacency capturing the edge evidence that links importer -> target.
  const reverseAdj = new Map<string, Array<{ from: string; evidence: string[] }>>();
  for (const edge of existing.edges) {
    if (!factualEdge(edge)) continue;
    if (!reverseAdj.has(edge.to)) reverseAdj.set(edge.to, []);
    reverseAdj.get(edge.to)!.push({ from: edge.from, evidence: edge.evidence });
  }

  const direct = new Set<string>();
  const indirect = new Set<string>();
  const unknowns: string[] = [];
  const visited = new Set<string>(changedIds);
  // Evidence from the edge that first surfaced each impacted node.
  const linkEvidence = new Map<string, string[]>();

  for (const id of changedIds) {
    for (const { from, evidence } of reverseAdj.get(id) ?? []) {
      if (!visited.has(from)) {
        direct.add(from);
        visited.add(from);
        linkEvidence.set(from, evidence);
      }
    }
    if (!nodeById.has(id)) unknowns.push(`no graph node for ${id}`);
  }

  const queue = [...direct];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const { from, evidence } of reverseAdj.get(current) ?? []) {
      if (!visited.has(from)) {
        indirect.add(from);
        visited.add(from);
        linkEvidence.set(from, evidence);
        queue.push(from);
      }
    }
  }

  // Build detail records + derived signals.
  const details: ImpactDetail[] = [];
  const testsToRun = new Set<string>();
  const riskNotes: string[] = [];

  const toDetail = (id: string, hop: "direct" | "indirect"): ImpactDetail => {
    const node = nodeById.get(id);
    const churn = typeof node?.metadata.churn === "number" ? (node.metadata.churn as number) : undefined;
    const isTest = node?.metadata.isTest === true;
    const detail: ImpactDetail = {
      id,
      kind: node?.kind ?? "unknown",
      label: node?.label ?? id,
      evidence: linkEvidence.get(id) ?? node?.evidence ?? [],
      hop,
      ...(churn !== undefined ? { churn } : {}),
      ...(isTest ? { isTest: true } : {}),
    };
    if (isTest) {
      const file = sourcePaths.get(id);
      if (file) testsToRun.add(file);
    }
    if (churn !== undefined && churn >= CHURN_RISK_THRESHOLD) {
      riskNotes.push(`${node?.label ?? id} is a high-churn file (${churn} changes in 90d) — review carefully.`);
    }
    return detail;
  };

  for (const id of direct) details.push(toDetail(id, "direct"));
  for (const id of indirect) details.push(toDetail(id, "indirect"));

  // Rank details most-relevant-first so that IF the response is ever trimmed to
  // fit a budget, the survivors are the ones a reviewer most needs: direct hops
  // first, then highest churn (riskiest), then stable by id.
  const hopRank = (h: "direct" | "indirect") => (h === "direct" ? 0 : 1);
  details.sort((a, b) =>
    hopRank(a.hop) - hopRank(b.hop) ||
    (b.churn ?? -1) - (a.churn ?? -1) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  return {
    direct: [...direct],
    indirect: [...indirect],
    details,
    testsToRun: [...testsToRun],
    riskNotes,
    unknowns: [...unknowns, ...existing.unknowns.slice(0, 5)],
  };
}

// ---------------------------------------------------------------------------
// Symbol queries
// ---------------------------------------------------------------------------

export interface SymbolMatch {
  id: string;
  label: string;
  kind: string;
  symbolKind?: string;
  path?: string;
  evidence: string[];
}

// Match symbol nodes by exact label, bare method name, then case-insensitive.
export async function findSymbol(root: string, name: string): Promise<SymbolMatch[]> {
  const existing = await loadExistingGraph(graphFilePath(root));
  if (!existing) return [];
  const symbols = existing.nodes.filter((n) => n.kind === "symbol");

  const exact = symbols.filter((n) => n.label === name || n.label.split(".").pop() === name);
  const pool = exact.length > 0
    ? exact
    : symbols.filter((n) => n.label.toLowerCase() === name.toLowerCase() || n.label.split(".").pop()?.toLowerCase() === name.toLowerCase());

  // The definition other files can reach comes before private helpers of the same name.
  pool.sort((a, b) => Number(!!a.metadata.fileLocal) - Number(!!b.metadata.fileLocal));
  const policy = await ProjectFilePolicy.load(root);
  return Promise.all(pool.map(async (n) => ({
    id: n.id,
    label: n.label,
    kind: n.kind,
    symbolKind: typeof n.metadata.symbolKind === "string" ? (n.metadata.symbolKind as string) : undefined,
    path: await nodeSourcePath(root, n, policy),
    evidence: n.evidence,
  })));
}

export interface CallerInfo {
  id: string;
  label: string;
  kind: string;
  confidence: string;
  evidence: string[];
  path?: string;
}

export interface WhoCallsResult {
  target: string;
  matched: SymbolMatch[];
  callers: CallerInfo[];
  /** Files that use the symbol without a call edge, as "path:line,line" (direct callers only). */
  alsoUsedIn?: string[];
  unresolved?: string;
}

// Who calls the symbol(s) named `name`. Reverse-walks `calls` edges into the
// matched symbols. With { transitive }, keeps walking to indirect callers.
export async function whoCalls(root: string, name: string, options: { transitive?: boolean } = {}): Promise<WhoCallsResult> {
  const existing = await loadExistingGraph(graphFilePath(root));
  if (!existing) return { target: name, matched: [], callers: [], unresolved: "no graph found" };

  const matched = await findSymbol(root, name);
  if (matched.length === 0) return { target: name, matched: [], callers: [], unresolved: `no symbol named "${name}" in graph` };

  const nodeById = new Map<string, GraphNode>(existing.nodes.map((n) => [n.id, n]));

  // Reverse index of `calls` edges: callee -> [caller edge].
  const callerPolicy = await ProjectFilePolicy.load(root);
  const callersOf = new Map<string, Array<{ from: string; confidence: string; evidence: string[] }>>();
  for (const edge of existing.edges) {
    if (edge.relation !== "calls" || !factualEdge(edge)) continue;
    if (!callersOf.has(edge.to)) callersOf.set(edge.to, []);
    callersOf.get(edge.to)!.push({ from: edge.from, confidence: edge.confidence, evidence: edge.evidence });
  }

  const seen = new Set<string>();
  const callers: CallerInfo[] = [];
  const bfsIndex = new Map<string, number>(); // arrival order (direct callers first)
  const queue: string[] = matched.map((m) => m.id);
  const targets = new Set(queue);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const c of callersOf.get(cur) ?? []) {
      if (targets.has(c.from) || seen.has(c.from)) continue;
      seen.add(c.from);
      bfsIndex.set(c.from, bfsIndex.size);
      const node = nodeById.get(c.from);
      callers.push({
        id: c.from,
        label: node?.label ?? c.from,
        kind: node?.kind ?? "unknown",
        confidence: c.confidence,
        evidence: c.evidence,
        path: node ? await nodeSourcePath(root, node, callerPolicy) : undefined,
      });
      if (options.transitive) queue.push(c.from);
    }
  }

  // Rank callers so any budget trim keeps the most trustworthy/closest first:
  // verified before inferred, then BFS order (direct callers before transitive).
  const confRank = (c: string) => (c === "verified" ? 0 : c === "inferred" ? 1 : 2);
  callers.sort((a, b) => confRank(a.confidence) - confRank(b.confidence) || (bfsIndex.get(a.id)! - bfsIndex.get(b.id)!));

  const { usesWithoutCallEdge } = await import("../context/impact-list.js");
  const alsoUsedIn = await usesWithoutCallEdge(root, name, existing, new Set(callers.flatMap(caller => caller.path ? [caller.path] : []))).catch(() => []);
  return { target: name, matched, callers, ...(alsoUsedIn.length ? { alsoUsedIn } : {}) };
}

export interface ExecutionPath {
  nodes: string[];
  edges: GraphEdge[];
}

// Find multi-hop execution / import paths connecting sourceId to targetId
export async function findExecutionPaths(
  root: string,
  sourceId: string,
  targetId: string,
  options: { maxDepth?: number; relations?: string[] } = {},
): Promise<ExecutionPath[]> {
  const existing = await loadExistingGraph(graphFilePath(root));
  if (!existing) return [];

  const maxDepth = options.maxDepth ?? 5;
  const allowedRelations = new Set(options.relations ?? ["calls", "imports"]);

  const nodeById = new Map<string, GraphNode>(existing.nodes.map((n) => [n.id, n]));
  const resolveNodeId = (query: string): string | undefined => {
    if (nodeById.has(query)) return query;
    const byLabel = existing.nodes.find((n) => n.label === query);
    if (byLabel) return byLabel.id;
    const byPath = existing.nodes.find((n) => n.path === query || Boolean(n.path && (n.path.endsWith(`/${query}`) || n.path.endsWith(query))));
    if (byPath) return byPath.id;
    return undefined;
  };

  const startId = resolveNodeId(sourceId);
  const endId = resolveNodeId(targetId);
  if (!startId || !endId) return [];
  if (startId === endId) return [{ nodes: [startId], edges: [] }];

  const adj = new Map<string, Array<{ to: string; edge: GraphEdge }>>();
  for (const edge of existing.edges) {
    if (!allowedRelations.has(edge.relation) || !factualEdge(edge)) continue;
    if (!adj.has(edge.from)) adj.set(edge.from, []);
    adj.get(edge.from)!.push({ to: edge.to, edge });
  }

  const paths: ExecutionPath[] = [];
  const queue: Array<{ current: string; pathNodes: string[]; pathEdges: GraphEdge[] }> = [
    { current: startId, pathNodes: [startId], pathEdges: [] },
  ];

  while (queue.length > 0) {
    const { current, pathNodes, pathEdges } = queue.shift()!;
    if (pathNodes.length > maxDepth + 1) continue;

    for (const neighbor of adj.get(current) ?? []) {
      if (pathNodes.includes(neighbor.to)) continue; // avoid cycles
      const nextNodes = [...pathNodes, neighbor.to];
      const nextEdges = [...pathEdges, neighbor.edge];

      if (neighbor.to === endId) {
        paths.push({ nodes: nextNodes, edges: nextEdges });
        if (paths.length >= 10) break;
      } else if (nextNodes.length <= maxDepth) {
        queue.push({ current: neighbor.to, pathNodes: nextNodes, pathEdges: nextEdges });
      }
    }
    if (paths.length >= 10) break;
  }

  return paths;
}

