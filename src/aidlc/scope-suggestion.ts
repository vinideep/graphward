import { existsSync } from "node:fs";
import { retrievalQuery } from "../context/prompt-context.js";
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
  // Each file collects independent signals; one weak signal alone is only a hint. Before this, a
  // single retrieval hit or identifier mention was "high" and pulled unrelated files into scope.
  const signals = new Map<string, { named?: boolean; identifier?: string; retrieved?: number; adjacent?: string; testOf?: string }>();
  const signal = (file: string) => { let entry = signals.get(file); if (!entry) signals.set(file, entry = {}); return entry; };

  for (const match of text.matchAll(PATH_IN_TEXT)) {
    const file = match[1].replace(/^\.\//, "");
    if (existsSync(path.join(root, file))) signal(file).named = true;
  }

  // Identifiers the request names (`readRecords`, computeFreshness, MAX_RECEIPTS): every file that
  // references one belongs to a rename or signature change.
  const renameLike = /\b(?:rename|signature|every (?:caller|call site|usage|reference)|all (?:callers|call sites|usages|references))\b/i.test(text);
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
        signal(path.relative(root, absolute).replace(/\\/g, "/")).identifier = hit.name;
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
    const retrieval = await searchCodeContext(root, retrievalQuery(text), [], { topK: 6, signal: controller.signal });
    const retrieved = [...new Set(retrieval.chunks.map(chunk => chunk.path))].filter(file => CODE_FILE.test(file) && !TEST_PATH.test(file)).slice(0, 4);
    retrieved.forEach((file, rank) => { signal(file).retrieved = rank; });
  } catch { /* suggestion is best-effort */ }
  finally { clearTimeout(deadline); }

  // Tests that exercise in-scope files, when the contract talks about tests.
  const mentionsTests = /\btests?\b/i.test(text);
  for (const [file, why] of adjacent) {
    if (TEST_PATH.test(file)) { if (mentionsTests && why.startsWith("tests")) signal(file).testOf = why; }
    else if (signals.has(file)) signal(file).adjacent = why;
  }

  const suggestions = new Map<string, ScopeSuggestion>();
  for (const [file, entry] of signals) {
    const reasons = [
      entry.named && "named in the request",
      entry.identifier && `references \`${entry.identifier}\``,
      entry.retrieved !== undefined && (entry.retrieved === 0 ? "best retrieval match for the request" : "retrieval match for the request"),
      entry.adjacent,
      entry.testOf,
    ].filter((reason): reason is string => Boolean(reason));
    if (!reasons.length) continue;
    const independent = [entry.identifier, entry.retrieved !== undefined, entry.adjacent].filter(Boolean).length;
    const high = Boolean(entry.named) || (Boolean(entry.identifier) && renameLike) || independent >= 2;
    suggestions.set(file, { file, reason: reasons.join("; "), confidence: high ? "high" : "medium" });
  }

  // Strongest first: high before medium, source before tests, then path order.
  const all = [...suggestions.values()].sort((a, b) => Number(b.confidence === "high") - Number(a.confidence === "high") || Number(TEST_PATH.test(a.file)) - Number(TEST_PATH.test(b.file)) || a.file.localeCompare(b.file));
  return { suggestions: all, missing: all.filter(item => !inScope(item.file)), elapsedMs: Date.now() - started };
}
