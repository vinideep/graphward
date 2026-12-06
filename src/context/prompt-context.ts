import { readFile } from "node:fs/promises";
import path from "node:path";
import { searchCodeContext } from "../providers/cce.js";
import { requestIntent } from "../routing/catalog.js";

/**
 * Compact, budgeted context for a prompt (hooks.promptContext = "auto"). The benchmark showed
 * agents never called GraphWard's retrieval tools; they grepped. This puts CCE + graph results
 * where agents already look, the prompt itself, as file:line pointers with the span's
 * declaration line, plus the tests and direct importers the graph links to those files. It never
 * includes whole spans: pointers cost ~15 tokens each and let the agent open exactly what matters.
 */
export interface PromptContext { text: string; tokens: number; files: string[]; pointers: Array<{ path: string; line: number; signature: string }>; provider: string; elapsedMs: number }

const DECLARATION = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var|def|fn|func)\s+[A-Za-z_$][\w$]*/;
const TEST_PATH = /(?:\.test\.|\.spec\.|(?:^|\/)tests?\/)/;
const estimate = (text: string) => Math.ceil(text.length / 4);

function signature(content: string): string {
  const lines = content.split("\n");
  const line = lines.find(item => DECLARATION.test(item)) ?? lines.find(item => item.trim().length > 0) ?? "";
  const trimmed = line.trim().replace(/\s+/g, " ");
  return trimmed.length > 110 ? `${trimmed.slice(0, 107)}...` : trimmed;
}

/** Whether a prompt is worth a context pack: a real request, not an approval reply or a one-word ack. */
export function wantsPromptContext(prompt: string): boolean {
  const text = prompt.trim();
  if (text.length < 25 || /^(?:Approve|Accept reduced context for) GraphWard task\b/.test(text)) return false;
  return requestIntent(text) !== "plan";
}

/**
 * The part of a prompt that describes the code to find. Prompts carry instructions about the
 * reply and the process ("end your reply with ANSWER_JSON: {...}", "do not modify any files",
 * "make sure the tests pass"), and on a large workspace those words outrank the subject: in a
 * 17k-file Python/TypeScript workspace a JSON answer template (`frontendFile`, `status`, `value`)
 * pulled six unrelated UI files into the pack while the plain question found the right three.
 * Falls back to the whole prompt when stripping would leave too little.
 */
export function retrievalQuery(prompt: string): string {
  const withoutBlocks = prompt.replace(/```(?:json|jsonc)?\s*\n[\s\S]*?```/gi, " ");
  const kept: string[] = [];
  for (const raw of withoutBlocks.split(/\n+|(?<=[.?!])\s+(?=[A-Z])/)) {
    const sentence = raw.trim();
    if (!sentence) continue;
    if (/ANSWER_JSON|\bin exactly this format\b|^end your (?:reply|answer|response)\b|^(?:reply|respond|answer|format|output) (?:with|in|as)\b/i.test(sentence)) continue;
    if (/^[{[]/.test(sentence) && /"[^"]*"\s*:/.test(sentence)) continue; // a JSON template
    if (/^(?:please\s+)?(?:do not|don't|never) (?:modify|change|edit|touch|write)\b[^.?!]*\.?$/i.test(sentence)) continue;
    if (/^(?:please\s+)?make sure (?:that )?(?:the )?(?:project|code|build|it)\b[^.?!]*\b(?:builds?|compiles?|tests? (?:still )?pass)\b[^.?!]*\.?$/i.test(sentence)) continue;
    kept.push(sentence);
  }
  const query = kept.join(" ").trim();
  return query.length >= 20 ? query : prompt;
}

/**
 * CCE starts a process that loads its embedding model on every search: ~1.5 s on an idle machine,
 * 10–15 s under load. A prompt must not wait for that, so CCE gets a short deadline and the
 * search falls back to native ranking (about 1 s) when it is exceeded.
 */
const DEFAULT_CCE_DEADLINE_MS = 6_000;

export async function buildPromptContext(root: string, prompt: string, options: { budgetTokens?: number; topK?: number; signal?: AbortSignal; cceDeadlineMs?: number } = {}): Promise<PromptContext | undefined> {
  const started = Date.now();
  const budget = Math.max(200, options.budgetTokens ?? 1200);
  const cceController = new AbortController();
  const forward = () => cceController.abort();
  options.signal?.addEventListener("abort", forward, { once: true });
  const deadline = setTimeout(() => cceController.abort(), Math.max(500, options.cceDeadlineMs ?? DEFAULT_CCE_DEADLINE_MS));
  let retrieval: Awaited<ReturnType<typeof searchCodeContext>>;
  try { retrieval = await searchCodeContext(root, retrievalQuery(prompt), [], { topK: options.topK ?? 6, signal: cceController.signal }); }
  finally { clearTimeout(deadline); options.signal?.removeEventListener("abort", forward); }
  if (options.signal?.aborted) return undefined;
  if (!retrieval.chunks.length) return undefined;
  const chunks = retrieval.chunks;
  const files = [...new Set(chunks.map(chunk => chunk.path))];

  let graph: { nodes: Array<{ id: string; path?: string }>; edges: Array<{ from: string; to: string; relation: string }> } | undefined;
  try { graph = JSON.parse(await readFile(path.join(root, ".graphward/graph/dependency-graph.json"), "utf8")); } catch { graph = undefined; }
  const testLinks = new Map<string, number>();
  const callers = new Set<string>();
  if (graph) {
    const pathOf = new Map(graph.nodes.filter(node => node.path).map(node => [node.id, node.path as string]));
    const idsFor = (file: string) => new Set(graph!.nodes.filter(node => node.path === file).map(node => node.id));
    // Only the two best-ranked source files: hub modules otherwise list half the repository.
    for (const file of files.filter(item => !TEST_PATH.test(item)).slice(0, 2)) {
      const ids = idsFor(file);
      const linked = new Set<string>();
      for (const edge of graph.edges) {
        if (edge.relation !== "imports" || !ids.has(edge.to)) continue;
        const from = pathOf.get(edge.from);
        if (!from || from === file) continue;
        if (TEST_PATH.test(from)) linked.add(from); else callers.add(from);
      }
      for (const test of linked) testLinks.set(test, (testLinks.get(test) ?? 0) + 1);
    }
  }
  // A hub module is imported by dozens of tests; listed alphabetically, the one that exercises the
  // requested feature fell into "+N more". Tests named after a word in the request come first,
  // then tests linked to more of the pack's files.
  const stems = new Set((retrievalQuery(prompt).toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []).map(word => word.slice(0, 6)));
  const named = (test: string) => (path.basename(test).toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []).some(word => !/^(?:test|spec)s?$/.test(word) && stems.has(word.slice(0, 6)));
  const tests = [...testLinks.keys()].sort((a, b) => Number(named(b)) - Number(named(a)) || testLinks.get(b)! - testLinks.get(a)! || a.localeCompare(b));

  const header = `GraphWard context for this request (${retrieval.provider === "cce" ? "CCE + native hybrid" : "native lexical"} retrieval and the dependency graph, checked against current files). Open these spans directly instead of searching the whole repository:`;
  const lines = [header];
  let used = estimate(header);
  for (const chunk of chunks) {
    const line = `- ${chunk.path}:${chunk.startLine}-${chunk.endLine} — ${signature(chunk.content)}`;
    if (used + estimate(line) > budget) break;
    lines.push(line); used += estimate(line);
  }
  // `items` in priority order: an array keeps its order, a set is listed alphabetically.
  const list = (label: string, items: string[] | Set<string>) => {
    const all = Array.isArray(items) ? items : [...items].sort();
    if (!all.length) return;
    let shown = all.slice(0, 8);
    let line = `${label}: ${shown.join(", ")}${all.length > shown.length ? ` (+${all.length - shown.length} more)` : ""}`;
    while (shown.length > 1 && used + estimate(line) > budget) { shown = shown.slice(0, -1); line = `${label}: ${shown.join(", ")} (+${all.length - shown.length} more)`; }
    if (used + estimate(line) <= budget) { lines.push(line); used += estimate(line); }
  };
  list("Tests importing these files", tests);
  list("Direct importers", callers);
  const text = lines.join("\n");
  return { text, tokens: estimate(text), files, pointers: chunks.map(chunk => ({ path: chunk.path, line: chunk.startLine, signature: signature(chunk.content) })), provider: retrieval.provider, elapsedMs: Date.now() - started };
}
