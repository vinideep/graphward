#!/usr/bin/env node
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { buildGraph, analyzeImpact, loadExistingGraph, ensureFreshGraph, findSymbol, whoCalls } from "../graph/index.js";
import { preflight, postflight } from "../flight/index.js";
import { generateBrief, readBrief } from "../brief/index.js";
import { shape, terseNode, terseEdge, packRows } from "./shaper.js";
import { loadGwConfig } from "../config/index.js";
import { packageVersion } from "../version.js";
import { resolveRuntimeInvocation, runtimeIdentityStatus } from "../runtime/invocation.js";
import { MCP_API_VERSION } from "../graph/schema.js";
import { createConsolidatedRegistry } from "./consolidated.js";
import { advertisedTools, mcpToolProfile } from "./tool-profile.js";
import type { ApiSnapshotExchange } from "../gates/api-snapshot.js";

// Resolve the token budget for a tool call. Precedence:
//   explicit args.budget (0 = unlimited) → project config → built-in fallback.
// Answer fields are never truncated regardless (see mustKeep hints); the budget
// only bounds exploration fields.
function budgetOf(args: Record<string, unknown>, config: Record<string, number>, tool: string, fallback: number): number {
  if (typeof args.budget === "number") return args.budget; // includes 0 = unlimited
  if (typeof config[tool] === "number") return config[tool];
  return fallback;
}

// Optional per-project budget overrides: .graphward/config.json
// { "tokenBudgets": { "analyze_impact": 3000, ... } }
async function loadBudgetConfig(root: string): Promise<Record<string, number>> {
  try { return (await loadGwConfig(root)).tokenBudgets; } catch { return {}; }
}

const budgetProp = { budget: { type: "number", description: "Optional token budget for the response. Exploration fields are capped to fit (answer fields are never truncated); pass 0 for unlimited." } };

const TOOLS = [
  {
    name: "get_brief",
    description:
      "Get a ~500-token orientation digest of the repo (languages, entry points, most-depended-on modules, hotspots, test layout) — computed from the graph, not an LLM. Read this FIRST instead of opening many files to understand the codebase; it's the cheapest way to orient.",
    inputSchema: {
      type: "object" as const,
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
      },
    },
  },
  {
    name: "map_dependencies",
    description:
      "Build/refresh the deterministic dependency + call graph on disk. Returns a small SUMMARY only (counts + path) — the full graph is queried lazily via get_graph, analyze_impact, find_symbol, and who_calls, so it never floods the context.",
    inputSchema: {
      type: "object" as const,
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        update: { type: "boolean", description: "If true, run in incremental mode using the files list." },
        files: { type: "array", items: { type: "string" }, description: "Changed files for incremental update." },
      },
    },
  },
  {
    name: "get_graph",
    description:
      "Query the dependency graph with filters — returns a COMPACT, capped view, not the whole file. Filter with `pattern` (regex over node ids/labels or edge endpoints), `kind` (module/symbol/package), `relation` (imports/defines/calls), and `limit`. Over-budget results are truncated with a `truncated` marker telling you how to expand. Use `full:true` only when you truly need the raw graph.",
    inputSchema: {
      type: "object" as const,
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        type: { type: "string", enum: ["dependency", "service", "runtime", "business-flow", "data-flow"], description: "Graph type. Defaults to 'dependency'." },
        pattern: { type: "string", description: "Regex to match node id/label or edge from/to. Omit to match all." },
        kind: { type: "string", description: "Filter nodes by kind (module, symbol, package)." },
        relation: { type: "string", description: "Filter edges by relation (imports, defines, calls)." },
        limit: { type: "number", description: "Max nodes and max edges to return (default 100)." },
        full: { type: "boolean", description: "Return the raw, unfiltered graph (large). Default false." },
        ...budgetProp,
      },
    },
  },
  {
    name: "analyze_impact",
    description:
      "What breaks if I change these files? Traverses the dependency + call graph and returns impacted modules/functions (`direct`/`indirect`), `details`, `testsToRun`, and `riskNotes`. The ANSWER fields (`direct`, `testsToRun`, `riskNotes`) are never truncated; only exploration (`indirect`, `details`) is capped, ranked most-relevant-first, with a `truncated` marker. `details` is packed as `{cols,rows}` (lossless: each row aligns to cols). Auto-refreshes the graph first.",
    inputSchema: {
      type: "object" as const,
      required: ["changedFiles"],
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        changedFiles: { type: "array", items: { type: "string" }, description: "Changed file paths (relative or absolute)." },
        ...budgetProp,
      },
    },
  },
  {
    name: "find_symbol",
    description:
      "Locate function/class/method definitions by name. Returns matching symbol nodes with file:line evidence. Use when you know a name but not where it lives.",
    inputSchema: {
      type: "object" as const,
      required: ["name"],
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        name: { type: "string", description: "Symbol name (e.g. \"buildGraph\" or \"ClassName.method\")." },
        ...budgetProp,
      },
    },
  },
  {
    name: "who_calls",
    description:
      "What calls this function? Reverse-walks the call graph to find every caller of the named symbol, with call-site file:line evidence and confidence. The `callers` list is the answer and is never truncated; it is packed as `{cols,rows}` (lossless). `alsoUsedIn` adds files that use it without a call edge, such as calls through a module object. transitive=true includes indirect callers. Auto-refreshes first.",
    inputSchema: {
      type: "object" as const,
      required: ["name"],
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        name: { type: "string", description: "Symbol name whose callers to find." },
        transitive: { type: "boolean", description: "If true, include indirect (transitive) callers." },
        ...budgetProp,
      },
    },
  },
  {
    name: "preflight",
    description:
      "Before editing: declare intent + target files. Returns a flight id and the predicted blast radius from the graph. Call postflight afterwards to audit that your changes stayed in scope.",
    inputSchema: {
      type: "object" as const,
      required: ["intent"],
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        intent: { type: "string", description: "One-line summary of the change you are about to make." },
        files: { type: "array", items: { type: "string" }, description: "The files you intend to modify." },
        ...budgetProp,
      },
    },
  },
  {
    name: "postflight",
    description:
      "After editing: audit actual changes vs. the preflight declaration. Flags files changed that were neither declared nor in the predicted radius (out-of-bounds), with a clean/flagged verdict. Omit id to close the latest open flight.",
    inputSchema: {
      type: "object" as const,
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        id: { type: "string", description: "Flight id from preflight. Omit to use the latest open flight." },
      },
    },
  },
  {
    name: "run_gate",
    description:
      "Run one executable GraphWard gate and return pass/warn/fail/skipped/unavailable plus evidence. Gates cover env vars, dead exports, API diffs/snapshots, migrations, security, rollback, and conventions.",
    inputSchema: {
      type: "object" as const,
      required: ["gate"],
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        gate: {
          type: "string",
          enum: ["env-vars", "dead-exports", "api-diff", "migration-lint", "api-snapshot", "security-audit", "rollback-readiness", "conventions"],
          description: "Which gate to run.",
        },
        base: { type: "string", description: "Git base ref for api-diff/migration-lint. Defaults to HEAD." },
        risk: { type: "string", enum: ["low", "medium", "high", "critical"] },
        changedFiles: { type: "array", items: { type: "string" } },
        failOn: {
          type: "string",
          enum: ["error", "warning", "info"],
          description: "Minimum severity that fails the gate. Defaults to 'error'. Use 'warning' to make advisory gates (env-vars, dead-exports) blocking.",
        },
      },
    },
  },
  {
    name: "capture_api_snapshot",
    description: "Capture a redacted, normalized pre-change API request/response baseline for one unit.",
    inputSchema: {
      type: "object" as const,
      required: ["unit", "exchange", "sourceFiles"],
      properties: {
        root: { type: "string" }, unit: { type: "string" },
        exchange: { type: "object", additionalProperties: true },
        volatilePaths: { type: "array", items: { type: "string" } },
        sensitivePaths: { type: "array", items: { type: "string" } },
        sourceFiles: { type: "array", minItems: 1, items: { type: "string" } },
      },
    },
  },
  {
    name: "replay_api_snapshot",
    description: "Replay an API request/response exchange against a captured baseline and persist the semantic diff report.",
    inputSchema: {
      type: "object" as const,
      required: ["unit", "exchange"],
      properties: { root: { type: "string" }, unit: { type: "string" }, exchange: { type: "object", additionalProperties: true } },
    },
  },
  {
    name: "get_context",
    description:
      "Compatibility alias for get_engineering_context. Returns the ContextPackV2 Markdown summary built from verified GraphWard knowledge, GraphWard's normalized graph, current scoped source evidence, and explicit provider fallback.",
    inputSchema: {
      type: "object" as const,
      required: ["task"],
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        task: { type: "string", description: "What you are about to do, in a sentence." },
        files: { type: "array", items: { type: "string" }, description: "Files the task will touch (drives the graph neighborhood and claim relevance)." },
        budget: { type: "number", description: "Max tokens for the pack. Defaults to 2000; sections are trimmed lowest-value first." },
      },
    },
  },
  {
    name: "verify_claims",
    description:
      "Check recorded claims against the current source. DERIVED claims are re-computed from source, so 'verified' means the statement itself still holds and 'refuted' means it no longer does. ASSERTED claims are free text: their evidence is hash-checked, but the sentence is never machine-checked, so they report 'unverified' and must not be treated as fact. Deterministic, no LLM.",
    inputSchema: {
      type: "object" as const,
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
      },
    },
  },
  {
    name: "derive_claims",
    description:
      "Recompute the derived-fact baseline (module imports, package dependencies, HTTP routes) from source and store it as verifiable claims. Asserted claims written by humans are left untouched. Run after significant changes so `verify_claims` and `get_context` reflect reality.",
    inputSchema: {
      type: "object" as const,
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
      },
    },
  },
  {
    name: "read_knowledge",
    description:
      "List or read files from the knowledge-base/ directory. Omit 'file' to list all knowledge files (the repo brief is listed first). Provide 'file' to read its contents.",
    inputSchema: {
      type: "object" as const,
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        file: { type: "string", description: "Relative path within knowledge-base/ to read. Omit to list all files." },
      },
    },
  },
  {
    name: "simulate_change_intent",
    description:
      "Stage 1 Pre-Edit Intent Simulator: Traverses reverse dependencies from a proposed change intent to predict blast radius, affected routes, execution paths, and suggested regression tests.",
    inputSchema: {
      type: "object" as const,
      required: ["intent"],
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        intent: {
          type: "object",
          description: "Change intent details (action, description, filePath, symbol).",
        },
        maxDepth: { type: "number", description: "Max traversal depth (default 5)." },
        graph: { type: "object", description: "Optional in-memory graph." },
      },
    },
  },
  {
    name: "evaluate_counterfactual",
    description:
      "Evaluates tentative patch overlays for dependency cycles and missing graph endpoints; signature and behavioral compatibility require separate tests.",
    inputSchema: {
      type: "object" as const,
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        baseSnapshot: { type: "object", description: "Baseline Snapshot." },
        delta: { type: "object", description: "PatchDelta containing added/removed nodes and edges." },
        baseGraph: { type: "object", description: "Optional base graph." },
      },
    },
  },
  {
    name: "assess_risk",
    description:
      "Adaptive Risk Engine: Assesses multi-dimensional risk profile (blast radius, runtime exposure, unknown dynamic boundaries, test coverage deficit, architectural purity) and generates tiered verification plans.",
    inputSchema: {
      type: "object" as const,
      required: ["predictedImpact"],
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        predictedImpact: { type: "object", description: "PredictedImpact object." },
        inboundRuntimeRequests: { type: "number", description: "Observed runtime invocation count." },
        hasUnknownBoundaries: { type: "boolean", description: "Whether unknown dynamic boundaries exist." },
        existingTestCount: { type: "number", description: "Count of existing covering tests." },
        introducesCycle: { type: "boolean", description: "Whether change introduces a dependency cycle." },
        isPublicApi: { type: "boolean", description: "Whether change touches public API." },
        isFinancialOrDb: { type: "boolean", description: "Whether change touches payments or database schema." },
      },
    },
  },
  {
    name: "slice_graph",
    description:
      "Hierarchical Graph Partitioner: Extracts scoped subgraphs across 4 tiers (GLOBAL package architecture, PACKAGE intra-module closure, COMMUNITY modularity clustering, TASK seed-hop bounded view) for 100k+ symbol monorepos.",
    inputSchema: {
      type: "object" as const,
      required: ["level"],
      properties: {
        root: { type: "string", description: "Absolute path to the repository root. Defaults to cwd." },
        level: { type: "string", enum: ["GLOBAL", "PACKAGE", "COMMUNITY", "TASK"], description: "Partition tier." },
        package: { type: "string", description: "Package name for PACKAGE tier." },
        seeds: { type: "array", items: { type: "string" }, description: "Seed node IDs for TASK tier." },
        maxHops: { type: "number", description: "Max hop radius for TASK tier (default 2)." },
        tokenBudget: { type: "number", description: "Token ceiling for TASK tier (default 2500)." },
        graph: { type: "object", description: "Optional DependencyGraph to slice." },
      },
    },
  },
];

/** Tool names and one-line purposes, for the installed instructions. */
export const MCP_TOOL_SUMMARY: ReadonlyArray<readonly [string, string]> = [
  ["get_engineering_context", "build ContextPackV2 from verified GraphWard knowledge, canonical structure, and current scoped code"],
  ["analyze_change_impact", "compute direct and indirect impact, affected tests, risks, and unknowns"],
  ["validate_change", "run impact, safety gates, claims, knowledge, and citation validation"],
  ["sync_engineering_knowledge", "refresh affected graph, provider indexes, claims, and knowledge health after edits"],
  ["provider_status", "report pinned provider health, versions, fallbacks, and remediation"],
  ["find_symbol", "locate where a symbol is defined"],
  ["who_calls", "list the callers of a symbol"],
];

/**
 * Project-scoped MCP server registration. Hosts that read a project `.mcp.json`
 * (Claude Code) or `.cursor/mcp.json` (Cursor) will start the server themselves,
 * so the tools are actually reachable instead of requiring the user to register
 * the server by hand and then somehow know the tool names.
 */
export function mcpServerRegistration(projectRoot?: string): string {
  const invocation = resolveRuntimeInvocation({ kind: "mcp", projectRoot });
  return JSON.stringify(
    {
      mcpServers: {
        "graphward": {
          command: invocation.command,
          args: invocation.args,
        },
      },
    },
    null,
    2,
  ) + "\n";
}

function safeRegex(pattern: string | undefined): RegExp | undefined {
  if (!pattern) return undefined;
  try {
    return new RegExp(pattern, "i");
  } catch {
    return undefined;
  }
}

// After dist/ is rebuilt this process still runs the code it loaded, so it must not
// answer from it. Rather than refusing every call until a human reconnects, forward to
// a child started from the current build. resolveRuntimeInvocation verifies every
// module against the identity manifest and throws for a partial or invalid build.
function currentGenerationDelegate(projectRoot: string): () => Promise<Client> {
  let active: { generation: string; client: Promise<Client> } | undefined;
  let childPid: number | undefined;
  process.once("exit", () => { try { if (childPid) process.kill(childPid); } catch { /* already gone */ } });
  return async () => {
    const invocation = resolveRuntimeInvocation({ kind: "mcp", projectRoot });
    if (active?.generation === invocation.generation) return active.client;
    const previous = active;
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const transport = new StdioClientTransport({ command: invocation.command, args: invocation.args, cwd: projectRoot, env, stderr: "ignore" });
    const client = new Client({ name: "graphward-generation-delegate", version: invocation.version });
    const connecting = client.connect(transport).then(() => { childPid = transport.pid ?? undefined; return client; });
    const current = { generation: invocation.generation, client: connecting };
    active = current;
    const forget = () => { if (active === current) active = undefined; };
    client.onclose = forget;
    connecting.catch(forget);
    void previous?.client.then(old => old.close()).catch(() => {});
    return connecting;
  };
}

/** `idle`: offer no tools (the plugin in a project that is not set up, or that has its own server). */
export async function startMcpServer(projectRoot: string, options: { idle?: boolean } = {}): Promise<void> {
  const consolidated = await createConsolidatedRegistry(projectRoot);
  const server = new Server(
    { name: "graphward", version: await packageVersion() },
    { capabilities: { tools: { listChanged: true }, experimental: { graphward: { apiVersion: MCP_API_VERSION, runtime: runtimeIdentityStatus() } } } },
  );
  const delegate = currentGenerationDelegate(projectRoot);
  let announcedStale = false;
  // Tell the host once, so it re-lists and picks up the current build's schemas.
  const announceStale = () => {
    if (announcedStale) return;
    announcedStale = true;
    void server.sendToolListChanged().catch(() => {});
  };

  // Advertise only the cohesive GraphWard control-plane surface. The legacy tools
  // remain callable below as compatibility wrappers for existing clients, but
  // are intentionally absent from discovery so the model does not have to
  // orchestrate GraphWard, Graphify, and CCE primitives itself.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (options.idle) return { tools: [] };
    if (!runtimeIdentityStatus().current) {
      try { return await (await delegate()).listTools(); } catch { /* invalid build: calls will report it */ }
    }
    // The core profile keeps schema tokens low for hosts that load every tool; all stay callable.
    let config: Record<string, unknown> | undefined;
    try { config = await loadGwConfig(projectRoot); } catch { config = undefined; }
    return { tools: advertisedTools(consolidated.list(), mcpToolProfile(config)) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args = {} } = request.params;
    const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

    try {
      if (name !== "provider_status") {
        const runtime = runtimeIdentityStatus();
        if (!runtime.current) {
          let client: Client;
          try {
            client = await delegate();
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new Error(`GraphWard runtime generation changed after this MCP process loaded and the current build could not be started (${reason}). Restart this connection before using current evidence. Loaded: ${runtime.loadedGeneration ?? "unavailable"}; disk: ${"diskGeneration" in runtime ? runtime.diskGeneration : "invalid"}.`);
          }
          announceStale();
          // Arguments are forwarded unchanged; the current build performs all validation.
          return await client.callTool({ name, arguments: args }, undefined, { signal: extra.signal }) as any;
        }
      }
      const root = toCanonicalPath(typeof args.root === "string" ? args.root : projectRoot);
      if (root !== toCanonicalPath(projectRoot)) throw new Error("MCP connection is bound to another project; reconnect with the intended project root.");
      const cfg = await loadBudgetConfig(root);
      if (consolidated.has(name)) {
        if (name === "who_calls") {
          const rawResult = (await consolidated.execute(name, { ...args, root })) as any;
          const callersList = Array.isArray(rawResult.callers) ? rawResult.callers : (rawResult.callers?.rows ?? []);
          const callersPacked = packRows(
            callersList as unknown as Array<Record<string, unknown>>,
            ["id", "label", "kind", "confidence", "evidence", "path"],
          );
          return text(shape(
            { ...rawResult, callers: callersPacked },
            { budget: budgetOf(args, cfg, "who_calls", 1500), hints: { callers: { hint: "who_calls <caller> transitive=true (packed: {cols,rows})", mustKeep: true }, matched: { hint: "find_symbol <name>", mustKeep: true } } },
          ));
        }
        return text(JSON.stringify(await consolidated.execute(name, { ...args, root }, { signal: extra.signal })));
      }
      if (name === "get_brief") {
        await ensureFreshGraph(root);
        let brief = await readBrief(root);
        if (!brief) brief = (await generateBrief(root)).markdown;
        return text(brief);
      }

      if (name === "map_dependencies") {
        const update = args.update === true;
        const files = Array.isArray(args.files) ? (args.files as string[]) : undefined;
        const result = await buildGraph(root, { update, files, write: true });
        return text(shape({
          nodeCount: result.nodeCount,
          edgeCount: result.edgeCount,
          fileCount: result.fileCount,
          wasIncremental: result.wasIncremental,
          graphPath: result.graphPath,
          note: "Graph written to disk. Query it with get_graph / analyze_impact / who_calls / find_symbol.",
        }));
      }

      if (name === "get_graph") {
        const type = typeof args.type === "string" ? args.type : "dependency";
        if (type === "dependency") await ensureFreshGraph(root);
        const graphPath = path.join(root, ".graphward", "graph", `${type}-graph.json`);
        const graph = await loadExistingGraph(graphPath);
        if (!graph) return text(JSON.stringify({ error: `No ${type}-graph.json found. Run map_dependencies first.` }), true);

        if (args.full === true) {
          return text(shape({ scope: graph.scope, nodes: graph.nodes, edges: graph.edges, unknowns: graph.unknowns }, { budget: budgetOf(args, cfg, "get_graph_full", 100_000) }));
        }

        const re = safeRegex(typeof args.pattern === "string" ? args.pattern : undefined);
        const kind = typeof args.kind === "string" ? args.kind : undefined;
        const relation = typeof args.relation === "string" ? args.relation : undefined;
        const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : 100;

        const nodes = graph.nodes
          .filter((n) => (kind ? n.kind === kind : true) && (re ? re.test(n.id) || re.test(n.label) : true))
          .slice(0, limit)
          .map(terseNode);
        const edges = graph.edges
          .filter((e) => (relation ? e.relation === relation : true) && (re ? re.test(e.from) || re.test(e.to) : true))
          .slice(0, limit)
          .map(terseEdge);

        return text(shape(
          { scope: graph.scope, nodeCount: graph.nodes.length, edgeCount: graph.edges.length, nodes, edges },
          { budget: budgetOf(args, cfg, "get_graph", 2500), hints: { nodes: { hint: "get_graph pattern=<id> kind=<kind>", priority: 6 }, edges: { hint: "get_graph relation=<rel> pattern=<id>", priority: 4 } } },
        ));
      }

      if (name === "analyze_impact") {
        const changedFiles = Array.isArray(args.changedFiles) ? (args.changedFiles as string[]) : [];
        if (changedFiles.length === 0) return text(JSON.stringify({ error: "changedFiles is required and must be non-empty" }), true);
        const fresh = await ensureFreshGraph(root);
        const result = await analyzeImpact(root, changedFiles);
        // Pack `details` losslessly (cols/rows) — same data, ~40% fewer tokens.
        const detailsPacked = packRows(
          result.details as unknown as Array<Record<string, unknown>>,
          ["id", "kind", "label", "hop", "evidence", "churn", "isTest"],
        );
        return text(shape(
          { ...result, details: detailsPacked, ...(fresh.staleWarning ? { staleWarning: fresh.staleWarning } : {}) },
          {
            budget: budgetOf(args, cfg, "analyze_impact", 1500),
            hints: {
              // Answer fields — NEVER truncated. A missing dependent is a wrong answer.
              direct: { hint: "get_graph pattern=<id>", mustKeep: true },
              testsToRun: { hint: "run these test files", mustKeep: true },
              riskNotes: { mustKeep: true },
              // Exploration fields — trimmable, ranked most-relevant-first upstream.
              details: { hint: "get_graph pattern=<id> (packed: {cols,rows})", priority: 7 },
              indirect: { hint: "get_graph pattern=<id>", priority: 3 },
              unknowns: { priority: 2 },
            },
          },
        ));
      }

      if (name === "find_symbol") {
        const symName = typeof args.name === "string" ? args.name : "";
        if (!symName) return text(JSON.stringify({ error: "name is required" }), true);
        const fresh = await ensureFreshGraph(root);
        const matches = await findSymbol(root, symName);
        return text(shape(
          { matches, ...(fresh.staleWarning ? { staleWarning: fresh.staleWarning } : {}) },
          { budget: budgetOf(args, cfg, "find_symbol", 1500), hints: { matches: { hint: "who_calls <name>", mustKeep: true } } },
        ));
      }

      if (name === "who_calls") {
        const symName = typeof args.name === "string" ? args.name : "";
        if (!symName) return text(JSON.stringify({ error: "name is required" }), true);
        const transitive = args.transitive === true;
        const fresh = await ensureFreshGraph(root);
        const result = await whoCalls(root, symName, { transitive });
        // Pack callers losslessly. callers/matched are the ANSWER — never truncated.
        const callersPacked = packRows(
          result.callers as unknown as Array<Record<string, unknown>>,
          ["id", "label", "kind", "confidence", "evidence", "path"],
        );
        return text(shape(
          { ...result, callers: callersPacked, ...(fresh.staleWarning ? { staleWarning: fresh.staleWarning } : {}) },
          { budget: budgetOf(args, cfg, "who_calls", 1500), hints: { callers: { hint: "who_calls <caller> transitive=true (packed: {cols,rows})", mustKeep: true }, matched: { hint: "find_symbol <name>", mustKeep: true } } },
        ));
      }

      if (name === "preflight") {
        const intent = typeof args.intent === "string" ? args.intent : "";
        if (!intent) return text(JSON.stringify({ error: "intent is required" }), true);
        const files = Array.isArray(args.files) ? (args.files as string[]) : undefined;
        await ensureFreshGraph(root);
        const record = await preflight(root, { intent, files });
        return text(shape(record as unknown as Record<string, unknown>, {
          budget: budgetOf(args, cfg, "preflight", 1500),
          hints: { declaredFiles: { mustKeep: true } },
        }));
      }

      if (name === "postflight") {
        const id = typeof args.id === "string" ? args.id : undefined;
        const result = await postflight(root, { id });
        if ("error" in result) return text(JSON.stringify(result), true);
        // The audit verdict + out-of-bounds list is the answer — never truncate.
        return text(shape(
          { id: result.record.id, verdict: result.report.verdict, report: result.report },
          { budget: budgetOf(args, cfg, "postflight", 1500), hints: { report: { mustKeep: true } } },
        ));
      }

      if (name === "run_gate") {
        const { runGate, isGateName } = await import("../gates/index.js");
        const gate = typeof args.gate === "string" ? args.gate : "";
        if (!isGateName(gate)) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: `Unknown gate: ${gate}` }) }],
            isError: true,
          };
        }
        const base = typeof args.base === "string" ? args.base : undefined;
        const failOn = typeof args.failOn === "string" ? args.failOn as "error" | "warning" | "info" : undefined;
        const risk = typeof args.risk === "string" ? args.risk as "low" | "medium" | "high" | "critical" : undefined;
        const changedFiles = Array.isArray(args.changedFiles) ? args.changedFiles.filter((item): item is string => typeof item === "string") : undefined;
        const result = await runGate(gate, root, { base, failOn, risk, changedFiles });
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      if (name === "capture_api_snapshot" || name === "replay_api_snapshot") {
        const unit = typeof args.unit === "string" ? args.unit : "";
        const exchange = args.exchange;
        if (!unit || !exchange || typeof exchange !== "object" || Array.isArray(exchange)) return text(JSON.stringify({ error: "unit and exchange are required" }), true);
        const snapshots = await import("../gates/api-snapshot.js");
        const result = name === "capture_api_snapshot"
          ? await snapshots.captureApiSnapshot(root, unit, exchange as ApiSnapshotExchange, {
              volatilePaths: Array.isArray(args.volatilePaths) ? args.volatilePaths.filter((item): item is string => typeof item === "string") : undefined,
              sensitivePaths: Array.isArray(args.sensitivePaths) ? args.sensitivePaths.filter((item): item is string => typeof item === "string") : undefined,
              sourceFiles: Array.isArray(args.sourceFiles) ? args.sourceFiles.filter((item): item is string => typeof item === "string") : undefined,
            })
          : await snapshots.replayApiSnapshot(root, unit, exchange as ApiSnapshotExchange);
        return text(JSON.stringify(result, null, 2));
      }

      if (name === "get_context") {
        const task = typeof args.task === "string" ? args.task : "";
        if (!task) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "task is required" }) }], isError: true };
        }
        const { getEngineeringContext } = await import("../context/orchestrator.js");
        const files = Array.isArray(args.files) ? (args.files as string[]) : undefined;
        const budget = typeof args.budget === "number" ? args.budget : undefined;
        const pack = await getEngineeringContext(root, { task, files, budget });
        return { content: [{ type: "text", text: pack.markdown }] };
      }

      if (name === "verify_claims") {
        const { verifyClaims } = await import("../claims/index.js");
        const report = await verifyClaims(root);
        return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
      }

      if (name === "derive_claims") {
        const { deriveClaims } = await import("../claims/index.js");
        const result = await deriveClaims(root);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      if (name === "read_knowledge") {
        const kbDir = path.join(root, ".graphward", "knowledge-base");
        if (typeof args.file === "string" && args.file) {
          const filePath = path.join(kbDir, args.file);
          try {
            return text(await readFile(filePath, "utf8"));
          } catch {
            return text(JSON.stringify({ error: `.graphward/knowledge-base/${args.file} not found` }), true);
          }
        }
        try {
          const entries = await readdir(kbDir, { recursive: true });
          const files = (entries as string[]).filter((e) => e.endsWith(".md") || e.endsWith(".json"));
          return text(shape({ brief: "call get_brief for a ~500-token repo orientation", files }));
        } catch {
          return text(JSON.stringify({ files: [], note: "knowledge-base/ not found. Run setup or /initialize-graphward first." }));
        }
      }

      return text(JSON.stringify({ error: `Unknown tool: ${name}` }), true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return text(JSON.stringify({ error: message }), true);
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  const { recordServerPresence } = await import("./presence.js");
  await recordServerPresence(projectRoot, await packageVersion()).catch(() => undefined);
}
import { toCanonicalPath } from "../providers/workspace.js";
