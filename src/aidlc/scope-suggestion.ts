import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { searchCodeContext } from "../providers/cce.js";
import { ProjectFilePolicy, collectProjectFiles } from "../project-files/index.js";

/**
 * GraphWard-suggested scope. In the round-7 benchmark a small model proposed a feature scope
 * without `src/cli/index.ts` (the file that defines the command it had to change); after approval
 * the gate correctly blocked that edit and the task was lost to a scoping mistake GraphWard's own
 * graph could have prevented. Suggestions come from paths named in the request, retrieval over the
 * request text, and direct graph neighbours of the proposed scope.
 */
export interface ScopeSuggestion { file: string; reason: string; confidence: "high" | "medium" }
export interface ScopeAdvice { suggestions: ScopeSuggestion[]; missing: ScopeSuggestion[]; elapsedMs: number }

interface GraphShape { nodes: Array<{ id: string; path?: string }>; edges: Array<{ from: string; to: string; relation: string }> }
const LINK_RELATIONS = new Set(["imports", "imports-type", "re_exports"]);
const TEST_PATH = /(?:\.test\.|\.spec\.|(?:^|\/)tests?\/)/;
const CODE_FILE = /\.(?:tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs|java|rb|php|cs|kt|swift|vue|svelte)$/;
const PATH_IN_TEXT = /(?:^|[\s`'"(])((?:\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)+\.\w{1,5})\b/g;

export async function loadGraph(root: string): Promise<GraphShape | undefined> {
  try { return JSON.parse(await readFile(path.join(root, ".graphward/graph/dependency-graph.json"), "utf8")); } catch { return undefined; }
}

/** Files directly linked to `file` in the graph: what it imports, what imports it (tests included). */
export function graphNeighbours(graph: GraphShape | undefined, file: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!graph) return out;
  const pathOf = new Map(graph.nodes.filter(node => node.path).map(node => [node.id, node.path as string]));
  const ids = new Set(graph.nodes.filter(node => node.path === file).map(node => node.id));
  for (const edge of graph.edges) {
    if (!LINK_RELATIONS.has(edge.relation)) continue;
    if (ids.has(edge.to)) { const from = pathOf.get(edge.from); if (from && from !== file) out.set(from, TEST_PATH.test(from) ? `tests ${file}` : `imports ${file}`); }
    if (ids.has(edge.from)) { const to = pathOf.get(edge.to); if (to && to !== file) out.set(to, `imported by ${file}`); }
  }
  return out;
}

/** Concrete files a scope entry names (globs and directories contribute nothing here). */
const literalFiles = (scope: string[]) => scope.map(entry => entry.trim().replace(/^\.\//, "")).filter(entry => entry && !/[*?]/.test(entry) && CODE_FILE.test(entry));

export async function suggestScope(root: string, contract: { request: string; behavior: string[]; acceptanceCriteria: string[]; scope: string[] }, inScope: (file: string) => boolean, options: { cceDeadlineMs?: number } = {}): Promise<ScopeAdvice> {
  const started = Date.now();
  const text = [contract.request, ...contract.behavior, ...contract.acceptanceCriteria].join("\n");
  const suggestions = new Map<string, ScopeSuggestion>();
  const add = (file: string, reason: string, confidence: ScopeSuggestion["confidence"]) => {
    const prior = suggestions.get(file);
    if (!prior || (prior.confidence === "medium" && confidence === "high")) suggestions.set(file, { file, reason, confidence });
  };

  for (const match of text.matchAll(PATH_IN_TEXT)) {
    const file = match[1].replace(/^\.\//, "");
    if (existsSync(path.join(root, file))) add(file, "named in the request", "high");
  }

  // Identifiers the request names (`readRecords`, computeFreshness, MAX_RECEIPTS): every file that
  // references one belongs to a rename or signature change.
  const identifiers = [...new Set([...text.matchAll(/`([A-Za-z_$][\w$]{2,})`|\b([a-z]+[A-Z][A-Za-z0-9]+|[A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g)].map(match => match[1] ?? match[2]))].slice(0, 6);
  if (identifiers.length) {
    try {
      const policy = await ProjectFilePolicy.load(root);
      const files = await collectProjectFiles(policy, { accept: relative => CODE_FILE.test(relative) });
      const patterns = identifiers.map(name => ({ name, regex: new RegExp(`(?<![\\w$])${name.replace(/[$]/g, "\\$")}(?![\\w$])`) }));
      let found = 0;
      for (const absolute of files) {
        if (found >= 12) break;
        let content: string;
        try { content = await readFile(absolute, "utf8"); } catch { continue; }
        const hit = patterns.find(pattern => pattern.regex.test(content));
        if (!hit) continue;
        add(path.relative(root, absolute).replace(/\\/g, "/"), `references \`${hit.name}\``, "high");
        found += 1;
      }
    } catch { /* best-effort */ }
  }

  const graph = await loadGraph(root);
  const adjacent = new Map<string, string>();
  for (const file of literalFiles(contract.scope)) for (const [neighbour, why] of graphNeighbours(graph, file)) if (!adjacent.has(neighbour)) adjacent.set(neighbour, why);

  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), Math.max(500, options.cceDeadlineMs ?? 4_000));
  try {
    const retrieval = await searchCodeContext(root, text, [], { topK: 6, signal: controller.signal });
    const retrieved = [...new Set(retrieval.chunks.map(chunk => chunk.path))].filter(file => CODE_FILE.test(file) && !TEST_PATH.test(file)).slice(0, 4);
    retrieved.forEach((file, rank) => {
      // Retrieval plus a graph link to the proposed scope is strong evidence; retrieval alone is a hint.
      if (adjacent.has(file)) add(file, `matches the request and ${adjacent.get(file)}`, "high");
      else if (rank === 0) add(file, "best retrieval match for the request", "high");
      else add(file, "retrieval match for the request", "medium");
    });
  } catch { /* suggestion is best-effort */ }
  finally { clearTimeout(deadline); }

  // Tests that exercise in-scope files, when the contract talks about tests.
  if (/\btests?\b/i.test(text)) for (const [file, why] of adjacent) if (TEST_PATH.test(file) && why.startsWith("tests")) add(file, why, "medium");

  // Strongest first: high before medium, source before tests, then path order.
  const all = [...suggestions.values()].sort((a, b) => Number(b.confidence === "high") - Number(a.confidence === "high") || Number(TEST_PATH.test(a.file)) - Number(TEST_PATH.test(b.file)) || a.file.localeCompare(b.file));
  return { suggestions: all, missing: all.filter(item => !inScope(item.file)), elapsedMs: Date.now() - started };
}
