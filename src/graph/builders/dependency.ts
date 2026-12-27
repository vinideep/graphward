import { readFile } from "node:fs/promises";
import path from "node:path";
import { runProcessSync } from "../../process/index.js";
import type { DependencyGraph, GraphEdge, GraphNode } from "../schema.js";
import { parseManifests } from "../parsers/manifest.js";
import { extractImports } from "../parsers/imports.js";
import { extractSymbols, resolvePendingCalls, buildGlobalSymbolTable, type PendingCall } from "../parsers/symbols.js";
import { collectProjectFiles, ProjectFilePolicy } from "../../project-files/index.js";
import { factualEdge } from "../trust.js";
import { PackageImports } from "../../workspaces.js";

const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".rb", ".java", ".kt"]);

function getGitChurn(root: string): Map<string, number> {
  const churn = new Map<string, number>();
  const result = runProcessSync({ command: "git", args: ["log", "--name-only", "--format=", "-n", "200"], cwd: root, timeoutMs: 10_000 });
  if (result.exitCode !== 0) return churn;
  for (const rawLine of result.stdout.split("\n")) {
    const line = rawLine.trim().replace(/\\/g, "/");
    if (!line) continue;
    churn.set(line, (churn.get(line) ?? 0) + 1);
  }
  return churn;
}

function deduplicateNodes(nodes: GraphNode[]): GraphNode[] {
  const seen = new Map<string, GraphNode>();
  for (const node of nodes) {
    if (!seen.has(node.id)) {
      seen.set(node.id, node);
    } else {
      // Merge evidence
      const existing = seen.get(node.id)!;
      for (const ev of node.evidence) {
        if (!existing.evidence.includes(ev)) existing.evidence.push(ev);
      }
      if (node.metadata) {
        existing.metadata = { ...node.metadata, ...existing.metadata };
      }
    }
  }
  return [...seen.values()];
}

function deduplicateEdges(edges: GraphEdge[]): GraphEdge[] {
  const seen = new Map<string, GraphEdge>();
  for (const edge of edges) {
    const key = `${edge.from}→${edge.to}→${edge.relation}`;
    if (!seen.has(key)) {
      seen.set(key, { ...edge });
    } else {
      // Merge evidence
      const existing = seen.get(key)!;
      for (const ev of edge.evidence) {
        if (!existing.evidence.includes(ev)) existing.evidence.push(ev);
      }
    }
  }
  return [...seen.values()];
}

function isGraphifyOnlyMetadata(metadata: Record<string, unknown>): boolean {
  if (metadata.provider !== "graphify") return false;
  const providers = Array.isArray(metadata.providers)
    ? metadata.providers.filter((value): value is string => typeof value === "string")
    : [];
  return !providers.includes("native");
}

function isGraphifyOnlyNode(node: GraphNode): boolean {
  return isGraphifyOnlyMetadata(node.metadata);
}

function isGraphifyOnlyEdge(edge: GraphEdge): boolean {
  return isGraphifyOnlyMetadata(edge.metadata);
}

const SOURCE_PATH_RE = /\.(tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs|rb|java|kt)$/i;

function sourceKey(value: string): string {
  return value.replace(/\\/g, "/").replace(SOURCE_PATH_RE, "");
}

export interface BuildOptions {
  scope?: string;
  files?: string[];
  policy?: ProjectFilePolicy;
  /** Existing graph used to resolve changed-file calls against unchanged symbols. */
  baseGraph?: DependencyGraph;
}

export interface BuildResult {
  graph: DependencyGraph;
  nodeCount: number;
  edgeCount: number;
  fileCount: number;
}

export async function buildDependencyGraph(root: string, options: BuildOptions = {}): Promise<BuildResult> {
  const scope = options.scope ?? path.basename(root);
  const policy = options.policy ?? await ProjectFilePolicy.load(root);

  // Parse package manifests first
  const { nodes: manifestNodes, devNodeIds } = await parseManifests(root);

  // Walk source files (or use provided file list for incremental)
  const sourceFiles = options.files
    ? (await Promise.all(options.files.map(async (file) => {
        const absolute = path.resolve(root, file);
        const decision = await policy.explainExisting(absolute);
        return decision.included && SOURCE_EXTS.has(path.extname(absolute).toLowerCase()) ? absolute : undefined;
      }))).filter((file): file is string => typeof file === "string")
    : await collectProjectFiles(policy, { accept: (rel) => SOURCE_EXTS.has(path.extname(rel).toLowerCase()) });

  // tsconfig discovery walks the tree for include globs: once per build, not once per file.
  const { loadTypeScriptCompiler, discoverTsConfigs } = await import("../parsers/typescript-compiler.js");
  const tsModule = await loadTypeScriptCompiler(root);
  const packages = await PackageImports.load(root);
  const packageFolders = packages.packages.map(item => item.dir);
  const tsConfigs = tsModule ? [...discoverTsConfigs(root, tsModule, packageFolders).values()] : undefined;

  // Extract imports from all source files in parallel (batched to avoid fd limit)
  const BATCH = 50;
  const allNodes: GraphNode[] = [...manifestNodes];
  const allEdges: GraphEdge[] = [];
  const symbolNodes: GraphNode[] = [];
  const allPendingCalls: PendingCall[] = [];

  const parserUnknowns: string[] = [];
  for (let i = 0; i < sourceFiles.length; i += BATCH) {
    const batch = sourceFiles.slice(i, i + BATCH);
    const [importResults, symbolResults] = await Promise.all([
      Promise.all(batch.map((f) => extractImports(f, root, policy, tsConfigs, packages))),
      Promise.all(batch.map((f) => extractSymbols(f, root, policy))),
    ]);
    for (const { nodes, edges, unknowns } of importResults) {
      const replacements = new Map<string, string>();
      const normalizedNodes = await Promise.all(nodes.map(async (node) => {
        if (node.kind !== "module" || !node.path) return node;
        const decision = await policy.explainExisting(node.path);
        if (decision.included) return node;
        const id = `external:${node.path}`;
        replacements.set(node.id, id);
        return {
          ...node,
          id,
          kind: "external",
          label: path.basename(node.path),
          path: undefined,
          metadata: {
            ...node.metadata,
            external: true,
            excludedPath: node.path,
            policySource: decision.source,
            policyPattern: decision.pattern,
            policyReason: decision.reason,
          },
        } satisfies GraphNode;
      }));
      const normalizedEdges = edges.map((edge) => ({
        ...edge,
        from: replacements.get(edge.from) ?? edge.from,
        to: replacements.get(edge.to) ?? edge.to,
      }));
      allNodes.push(...normalizedNodes);
      allEdges.push(...normalizedEdges);
      if (unknowns) parserUnknowns.push(...unknowns);
    }
    for (const { nodes, edges, pendingCalls } of symbolResults) {
      allNodes.push(...nodes);
      symbolNodes.push(...nodes);
      allEdges.push(...edges);
      allPendingCalls.push(...pendingCalls);
    }
  }

  const changedModuleIds = new Set((options.files ?? []).map((file) => `module:${sourceKey(file)}`));

  // Build module import index for scoped call resolution. On an incremental
  // build retain imports from unchanged modules, but replace the changed
  // modules' import lists with the freshly parsed edges.
  const importsByModule = new Map<string, Set<string>>();
  for (const edge of options.baseGraph?.edges ?? []) {
    if (edge.relation !== "imports" || changedModuleIds.has(edge.from) || !factualEdge(edge)) continue;
    if (!importsByModule.has(edge.from)) importsByModule.set(edge.from, new Set());
    importsByModule.get(edge.from)!.add(edge.to);
  }
  for (const edge of allEdges) {
    if (edge.relation === "imports") {
      if (!importsByModule.has(edge.from)) importsByModule.set(edge.from, new Set());
      importsByModule.get(edge.from)!.add(edge.to);
    }
  }

  const unchangedSymbols = (options.baseGraph?.nodes ?? []).filter((node) => {
    if (node.kind !== "symbol" || isGraphifyOnlyNode(node) || node.metadata.trustState && node.metadata.trustState !== "fresh") return false;
    const moduleId = node.id.startsWith("symbol:")
      ? `module:${node.id.slice("symbol:".length).split("#")[0]}`
      : node.id;
    return !changedModuleIds.has(moduleId);
  });
  const globalSymbols = buildGlobalSymbolTable([...unchangedSymbols.filter(node => node.metadata.extraction !== "typescript-compiler"), ...symbolNodes].filter(node => !node.metadata.fileLocal));
  const symbolSources = new Map<string, string>();
  for (const node of [...unchangedSymbols, ...symbolNodes]) {
    const source = typeof node.metadata.sourcePath === "string" ? node.metadata.sourcePath : node.path;
    if (source) symbolSources.set(node.id, source);
  }
  const callEdges = resolvePendingCalls(allPendingCalls, globalSymbols, importsByModule, symbolSources);
  for (const edge of callEdges) allEdges.push(edge); // no spread: repository-wide, can exceed the stack

  // Compiler semantics augment the ordinary build when repository configuration
  // is available. Lexical extraction remains explicitly labelled fallback.
  const { TypeScriptCompilerResolver } = await import("../parsers/typescript-compiler.js");
  // An incremental build analyses a few files: root the program at them, not the whole project.
  const compiler = new TypeScriptCompilerResolver(root, { targetsOnly: !!options.files, packages: packageFolders });
  if (await compiler.initialize() && compiler.getDiscoveredConfigs().length) {
    const groups = compiler.byConfiguration(sourceFiles.filter(file => /\.(?:[cm]?ts|tsx|js|jsx)$/.test(file)));
    // Index lookups: these ran as linear scans per call, quadratic over a repository's calls.
    const builtIds = new Set(allNodes.map(node => node.id));
    const nodeIds = new Set([...builtIds, ...unchangedSymbols.map(node => node.id)]);
    const lexicalCallsAt = new Map<string, GraphEdge[]>();
    for (const edge of allEdges) {
      if (edge.relation !== "calls" || edge.metadata.compilerResolved) continue;
      for (const site of edge.evidence) {
        const list = lexicalCallsAt.get(site);
        if (list) list.push(edge); else lexicalCallsAt.set(site, [edge]);
      }
    }
    const superseded = new Set<GraphEdge>();
    const included = new Map<string, boolean>();
    for (const group of groups) for (const [at, file] of group.entries()) {
      if (!at) compiler.getProgram(group);
      const analysis = await compiler.analyzeFile(file);
      const relative = path.relative(root, file).replace(/\\/g, "/");
      for (const call of analysis.calls) {
        const target = call.resolvedTarget;
        // A compiler-resolved external/builtin call must not retain a lexical
        // guess to an unrelated same-named project method.
        // Unless it comes from a package of this project: one that is not installed, or is installed
        // as built files, looks external to the compiler.
        const ownPackage = (!target?.declarationFile || target.isExternal) && call.importedFrom !== undefined && !call.importedFrom.startsWith(".") && packages.resolve(call.importedFrom, relative) !== undefined;
        if (target && !ownPackage) for (const edge of lexicalCallsAt.get(`${relative}:${call.line}`) ?? []) superseded.add(edge);
        if (!target || target.isExternal || !target.declarationFile) continue;
        let declared = included.get(target.declarationFile);
        if (declared === undefined) included.set(target.declarationFile, declared = (await policy.explainExisting(target.declarationFile)).included);
        if (!declared) continue;
        const from = `symbol:${sourceKey(relative)}#${call.callerSymbol}`;
        const to = `symbol:${sourceKey(target.declarationFile)}#${target.qualifiedName}`;
        if (!builtIds.has(from)) continue;
        if (!nodeIds.has(to)) {
          nodeIds.add(to);
          builtIds.add(to);
          allNodes.push({ id: to, kind: "symbol", label: target.qualifiedName, path: sourceKey(target.declarationFile), confidence: "verified", metadata: { extraction: "typescript-compiler" }, evidence: [`${target.declarationFile}:${target.declarationLine ?? 1}`] });
        }
        allEdges.push({ from, to, relation: "calls", confidence: "verified", metadata: { resolution: "typescript-compiler", compilerResolved: true, empiricalCalibration: "unmeasured" }, evidence: [`${relative}:${call.line}`] });
      }
      for (const call of analysis.dynamicCalls) parserUnknowns.push(`Dynamic call unresolved by compiler at ${relative}:${call.line}: ${call.reason}`);
    }
    if (superseded.size) {
      // In place, without spreading: a spread of 100k+ edges overflows the call stack.
      let write = 0;
      for (const edge of allEdges) if (!superseded.has(edge)) allEdges[write++] = edge;
      allEdges.length = write;
    }
  } else parserUnknowns.push("Compiler semantic call analysis unavailable or repository compiler configuration missing; lexical call resolution is not compiler proof.");
  for (const file of sourceFiles.filter(file => !/\.(?:[cm]?ts|tsx|js|jsx|mjs|cjs|py)$/.test(file))) parserUnknowns.push(`Symbol/call coverage unavailable for ${path.relative(root, file)}; import extraction only.`);

  // Mark dev dependency edges
  for (const edge of allEdges) {
    if (devNodeIds.has(edge.to) && edge.relation === "imports") {
      edge.metadata = { ...edge.metadata, dev: true };
    }
  }

  // Tag test files and attach churn metadata to module nodes
  const churnMap = getGitChurn(root);
  const TEST_PATTERN = /(?:^|[\\/])(test|tests|__tests__|spec)(?:[\\/]|\.|\b)|(?:\.test|\.spec)\.[a-z]+$/i;

  for (const node of allNodes) {
    const relPath = node.path ? node.path.replace(/\\/g, "/") : node.id.replace(/^module:/, "");
    // A node's own path decides. Its first evidence entry is often an importer's location, so a
    // source module imported by a test was tagged as a test and listed in testsToRun.
    const isTest = TEST_PATTERN.test(relPath) || (!node.path && TEST_PATTERN.test(node.evidence[0] ?? ""));
    if (isTest) {
      node.metadata = { ...node.metadata, isTest: true };
    }
    if (node.kind === "module") {
      let churnCount = churnMap.get(relPath);
      if (churnCount === undefined) {
        for (const ext of [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".rb", ".java", ".kt"]) {
          churnCount = churnMap.get(`${relPath}${ext}`);
          if (churnCount !== undefined) break;
        }
      }
      if (churnCount !== undefined) {
        node.metadata = { ...node.metadata, churn: churnCount };
      }
    }
  }

  const nodes = deduplicateNodes(allNodes);
  const edges = deduplicateEdges(allEdges);

  // Remove edges referencing nodes that don't exist (can happen with relative imports to non-source files)
  const nodeIds = new Set(nodes.map((n) => n.id));
  const validEdges = edges.filter((e) => nodeIds.has(e.from));

  // Unknowns are what the graph does NOT know. The previous check
  // (`!nodeIds.has(edge.to)`) was structurally dead — every parser pushes the
  // target node before the edge, so it always returned an empty list and the
  // graph claimed total knowledge. Real unknowns come from the parsers, which
  // report specifiers they could not resolve to a file on disk.
  const unknowns = [...new Set(parserUnknowns)];
  for (const edge of validEdges) {
    if (!nodeIds.has(edge.to)) {
      unknowns.push(`unresolved target "${edge.to}" referenced from "${edge.from}"`);
    }
  }

  const graph: DependencyGraph = {
    schemaVersion: 1,
    graphType: "dependency",
    generatedAt: new Date().toISOString(),
    scope,
    nodes,
    edges: validEdges,
    unknowns,
  };

  return { graph, nodeCount: nodes.length, edgeCount: validEdges.length, fileCount: sourceFiles.length };
}

export async function loadExistingGraph(graphPath: string): Promise<DependencyGraph | null> {
  try {
    const content = await readFile(graphPath, "utf8");
    return JSON.parse(content) as DependencyGraph;
  } catch {
    return null;
  }
}

export async function mergeIncrementalUpdate(existing: DependencyGraph, updated: DependencyGraph, changedFiles: string[]): Promise<DependencyGraph> {
  // Remove all nodes and edges whose evidence overlaps with changed files
  const changedSet = new Set(changedFiles.map(sourceKey));
  const affectedNodeIds = new Set<string>();
  // Provider reconciliation runs after this merge and sees the complete native
  // graph. Remove the previous provider-only projection first; otherwise every
  // incremental sync appends a second `graphify:*` node set because the
  // changed-file build cannot match provider nodes belonging to unchanged
  // manifests/files. Native nodes merely corroborated by Graphify stay intact.
  const graphifyOnlyNodeIds = new Set(
    existing.nodes.filter(isGraphifyOnlyNode).map((node) => node.id),
  );
  for (const id of graphifyOnlyNodeIds) affectedNodeIds.add(id);
  for (const node of existing.nodes) {
    // Module/symbol `path` identifies the node's own source. Evidence also
    // contains importer locations for target nodes, so using evidence alone
    // incorrectly evicts unchanged targets whenever a changed file imports
    // them. Keep inbound relationships and only replace nodes owned by a
    // changed source file.
    if (node.path && changedSet.has(sourceKey(node.path))) {
      affectedNodeIds.add(node.id);
    }
  }

  const keptNodes = existing.nodes.filter((n) => !affectedNodeIds.has(n.id));
  // Recompute outgoing relationships for changed sources, but preserve inbound
  // relationships from unchanged sources. A target implementation change does
  // not make its importers stop importing it. If a target was actually removed,
  // the endpoint filter below removes the now-dangling relationship.
  const keptEdges = existing.edges.filter((edge) =>
    !affectedNodeIds.has(edge.from)
    && !graphifyOnlyNodeIds.has(edge.to)
    && !isGraphifyOnlyEdge(edge),
  );

  const merged: DependencyGraph = {
    ...existing,
    generatedAt: new Date().toISOString(),
    nodes: [...keptNodes, ...updated.nodes],
    edges: [...keptEdges, ...updated.edges],
    unknowns: [...new Set([...existing.unknowns.filter((unknown) => {
      // Parser diagnostics belong to the source named after `at`/`for`, or
      // the referencing endpoint. Replace that owner's diagnostics on refresh.
      return !changedFiles.some((file) => unknown.includes(`${file}:`) || unknown.includes(`for ${file}`) || unknown.includes(`\"module:${sourceKey(file)}\"`) || unknown.includes(`\"symbol:${sourceKey(file)}#`));
    }), ...updated.unknowns])],
  };

  // Re-deduplicate
  merged.nodes = deduplicateNodes(merged.nodes);
  merged.edges = deduplicateEdges(merged.edges);
  const nodeIds = new Set(merged.nodes.map((node) => node.id));
  merged.edges = merged.edges.filter((edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to));
  // A package/external node exists only because something referenced it. When the last referrer
  // was a changed (e.g. deleted) source, drop it as a full rebuild would never create it.
  const referencedBefore = new Set(existing.edges.flatMap((edge) => [edge.from, edge.to]));
  const referencedNow = new Set(merged.edges.flatMap((edge) => [edge.from, edge.to]));
  merged.nodes = merged.nodes.filter((node) => node.path || !referencedBefore.has(node.id) || referencedNow.has(node.id));
  return merged;
}
