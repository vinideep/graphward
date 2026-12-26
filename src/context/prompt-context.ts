import { reachableDefinitions } from "./definitions.js";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { nativeScopedSearch, searchCodeContext } from "../providers/cce.js";
import { requestIntent } from "../routing/catalog.js";
import { personalisedRank } from "./graph-rank.js";
import { definitionTexts, impactLines, impactList, isCallerChange, isImpactQuestion, NAMED_PATH, NAMED_SYMBOL, useSiteLines, useSites, type ImpactList, type UseSite } from "./impact-list.js";

/**
 * Compact, budgeted context for a prompt (hooks.promptContext = "auto"). The benchmark showed
 * agents never called GraphWard's retrieval tools; they grepped. This puts CCE + graph results
 * where agents already look, the prompt itself, as file:line pointers with the span's
 * declaration line, plus the tests and direct importers the graph links to those files. It never
 * includes whole spans: pointers cost ~15 tokens each and let the agent open exactly what matters.
 */
export interface PromptContext { text: string; tokens: number; files: string[]; pointers: Array<{ path: string; line: number; signature: string }>; provider: string; elapsedMs: number;
  /** Files this pack already says everything about: every use, the definition and the tests to run. */
  covered?: string[] }

const DECLARATION = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var|def|fn|func)\s+[A-Za-z_$][\w$]*/;
const TEST_PATH = /(?:\.test\.|\.spec\.|(?:^|\/)tests?\/)/;
const estimate = (text: string) => Math.ceil(text.length / 4);

/**
 * The one line shown for a span. A window starts a few lines before its match, so its first
 * declaration is often a neighbour (`export const other37…` above `runAudit`): prefer the
 * declaration, then any line, carrying most of the request's words.
 */
function signature(content: string, words: string[] = []): string {
  const lines = content.split("\n");
  const hits = (item: string) => { const lower = item.toLowerCase(); return words.filter(word => lower.includes(word)).length; };
  const best = (candidates: string[]) => candidates.reduce<string | undefined>((top, item) => hits(item) > (top === undefined ? 0 : hits(top)) ? item : top, undefined);
  const line = best(lines.filter(item => DECLARATION.test(item))) ?? best(lines) ?? lines.find(item => DECLARATION.test(item)) ?? lines.find(item => item.trim().length > 0) ?? "";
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

interface Span { path: string; startLine: number; endLine: number; content: string }
interface GraphFile { nodes: Array<{ id: string; kind?: string; label?: string; path?: string; metadata?: { line?: number; sourcePath?: string } }>; edges: Array<{ from: string; to: string; relation: string }> }

/**
 * What the prompt names, pinned ahead of search results (TKT-036). Ranked retrieval missed named
 * targets: "Fix … in nativeScopedSearch" listed cce.ts ranking helpers and schema.ts but not the
 * function, and "In src/cli/app.ts make …" left app.ts out. A named symbol resolves through the
 * graph's definitions; a named file gets its best-matching span.
 */
async function pinnedSpans(root: string, prompt: string, query: string, graph: GraphFile | undefined): Promise<Span[]> {
  const pinned: Span[] = [];
  const readLines = async (file: string) => (await readFile(path.join(root, file), "utf8")).split("\n");
  if (graph) {
    const names = new Set<string>();
    for (const match of prompt.matchAll(NAMED_SYMBOL)) names.add(match[1] ?? match[2]);
    for (const name of [...names].slice(0, 6)) {
      const definitions = reachableDefinitions(graph.nodes.filter(node => node.kind === "symbol" && node.label === name && node.metadata?.sourcePath && node.metadata.line));
      // A name defined in many places (`load`, `index`) points nowhere in particular.
      if (!definitions.length || definitions.length > 2) continue;
      for (const node of definitions.sort((a, b) => Number(TEST_PATH.test(a.metadata!.sourcePath!)) - Number(TEST_PATH.test(b.metadata!.sourcePath!))).slice(0, 1)) {
        const file = node.metadata!.sourcePath!, line = node.metadata!.line!;
        try { const lines = await readLines(file); pinned.push({ path: file, startLine: line, endLine: Math.min(lines.length, line + 8), content: lines.slice(line - 1, line + 8).join("\n") }); } catch { /* moved since the graph was built */ }
      }
      if (pinned.length >= 3) break;
    }
  }
  const paths = new Set<string>();
  for (const match of prompt.matchAll(NAMED_PATH)) paths.add(match[1].replace(/^\.\//, ""));
  for (const file of [...paths].slice(0, 3)) {
    if (pinned.some(span => span.path === file)) continue;
    try { if (!(await stat(path.join(root, file))).isFile()) continue; } catch { continue; }
    // What the prompt quotes names the place in the file better than the whole sentence: for
    // "make `gw audit` print…" the whole query picked printActions; "audit" finds the handler.
    const quoted = [...prompt.matchAll(/`([^`\n]{2,60})`/g)].map(match => match[1]).filter(text => !text.includes("/")).join(" ");
    const [best] = (quoted ? await nativeScopedSearch(root, quoted, [file], 1).catch(() => []) : []).concat(await nativeScopedSearch(root, query, [file], 1).catch(() => []));
    if (best) { pinned.push({ path: best.path, startLine: best.startLine, endLine: best.endLine, content: best.content }); continue; }
    const lines = await readLines(file).catch(() => [] as string[]);
    const index = Math.max(0, lines.findIndex(item => DECLARATION.test(item)));
    if (lines.length) pinned.push({ path: file, startLine: index + 1, endLine: Math.min(lines.length, index + 9), content: lines.slice(index, index + 9).join("\n") });
  }
  return pinned;
}

const knob = (name: string, fallback: number) => { const value = Number(process.env[name]); return Number.isFinite(value) && process.env[name] !== undefined && process.env[name] !== "" ? value : fallback; };

/**
 * Orders word-matched spans for the pack. Tests come after source: the pack lists the tests that
 * import its files on their own line, and test files quoting the request's words crowded source
 * out of the pointers. Then a personalised PageRank over the file graph, seeded by the named files
 * and the word matches, lifts spans in files connected to the seeds above files that only share
 * words. Tuned on the retrieval benchmark's tune half (benchmark/retrieval): weight 0.35 and tests
 * last took recall from 57% to 63% and hit@1 from 49% to 57%. Adding the graph's best files that
 * search missed gained nothing and cost 35–70 ms, so it is not done.
 * GW_RANK_GRAPH and GW_RANK_TESTS_LAST override the two settings for benchmark runs.
 */
function rankCandidates(candidates: Span[], pinned: Span[], graph: GraphFile | undefined): Span[] {
  const testsLast = knob("GW_RANK_TESTS_LAST", 1) > 0;
  const weight = knob("GW_RANK_GRAPH", 0.35);
  const lexical = new Map<Span, number>(candidates.map((chunk, index) => [chunk, 1 / (index + 1)]));
  let order = [...candidates];
  if (graph && weight > 0) {
    const seeds = new Map<string, number>();
    for (const span of pinned) seeds.set(span.path, (seeds.get(span.path) ?? 0) + 2);
    for (const [index, chunk] of candidates.entries()) if (!TEST_PATH.test(chunk.path)) seeds.set(chunk.path, Math.max(seeds.get(chunk.path) ?? 0, 1 / (index + 1)));
    const rank = personalisedRank(graph, seeds, { isExcluded: file => TEST_PATH.test(file) });
    const top = Math.max(...rank.values(), 0) || 1;
    const score = (chunk: Span) => (1 - weight) * (lexical.get(chunk) ?? 0) + weight * ((rank.get(chunk.path) ?? 0) / top);
    order = order.map((chunk, index) => ({ chunk, index, value: score(chunk) })).sort((a, b) => b.value - a.value || a.index - b.index).map(item => item.chunk);
  }
  if (testsLast) order = [...order.filter(chunk => !TEST_PATH.test(chunk.path)), ...order.filter(chunk => TEST_PATH.test(chunk.path))];
  return order;
}

/** Named in the check command; the rest run when the agent finishes. */
const MAX_CHECK_TESTS = 6;

/** The command that builds and runs the tests that use the symbol, those with the most uses first. */
async function checkLine(root: string, list: ImpactList, sites: UseSite[], verifiesAtStop: boolean): Promise<string | undefined> {
  const uses = new Map<string, number>();
  const tests = new Set(list.users.filter(user => user.test).map(user => user.path));
  for (const site of sites) if (tests.has(site.path)) uses.set(site.path, (uses.get(site.path) ?? 0) + 1);
  // A helper under tests/ is not itself a test.
  const runnable = [...uses].filter(([file]) => /(?:\.test\.|\.spec\.|_test\.[a-z]+$|(?:^|\/)test_[^/]+$)/.test(file)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([file]) => file);
  if (!runnable.length) return undefined;
  const { commandForTests } = await import("../verify/index.js");
  const command = await commandForTests(root, runnable.slice(0, MAX_CHECK_TESTS), [...new Set(sites.map(site => site.path))]).catch(() => undefined);
  return command ? `To check the change, run \`${command}\`: the ${runnable.length > MAX_CHECK_TESTS ? `${MAX_CHECK_TESTS} test files that use it most` : "tests that use it"}.${verifiesAtStop ? " GraphWard runs the other affected tests when you finish, so they need no run of yours." : ""}` : undefined;
}

export async function buildPromptContext(root: string, prompt: string, options: { budgetTokens?: number; topK?: number; signal?: AbortSignal; cceDeadlineMs?: number; nativeOnly?: boolean; /** GraphWard runs the affected tests at the end of the turn. */ verifiesAtStop?: boolean } = {}): Promise<PromptContext | undefined> {
  const started = Date.now();
  const budget = Math.max(200, options.budgetTokens ?? 1200);
  const cceController = new AbortController();
  const forward = () => cceController.abort();
  options.signal?.addEventListener("abort", forward, { once: true });
  const deadline = setTimeout(() => cceController.abort(), Math.max(500, options.cceDeadlineMs ?? DEFAULT_CCE_DEADLINE_MS));
  const query = retrievalQuery(prompt);
  let graph: GraphFile | undefined;
  try { graph = JSON.parse(await readFile(path.join(root, ".graphward/graph/dependency-graph.json"), "utf8")); } catch { graph = undefined; }
  // An impact question gets the graph's complete list of importers and callers instead of ranked
  // search hits: hits that only share words made agents distrust the pack and search again.
  const callerChange = !isImpactQuestion(prompt) && isCallerChange(prompt);
  if (graph && (callerChange || isImpactQuestion(prompt))) {
    try {
      const [impact, pinnedForImpact] = await Promise.all([impactList(root, prompt, graph), pinnedSpans(root, prompt, query, graph).catch(() => [] as Span[])]);
      // A change to every use gets the lines themselves; with none to show, the general pack.
      const sites = impact && callerChange ? await useSites(root, impact) : undefined;
      if (impact && (sites || !callerChange) && !options.signal?.aborted) {
        clearTimeout(deadline); options.signal?.removeEventListener("abort", forward);
        const words = [...new Set((query.toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) ?? []).map(word => word.slice(0, 6)))];
        const lines = ["GraphWard context for this request (the dependency graph, checked against current files):"];
        const rename = /\brename\b/i.test(prompt);
        const definitions = sites && !rename ? await definitionTexts(root, impact, sites) : [];
        const listed = new Set(sites?.map(site => site.path));
        // The list shows a target's own lines; a pointer to them again is noise.
        for (const span of pinnedForImpact) if (!listed.has(span.path)) lines.push(`- ${span.path}:${span.startLine}-${span.endLine} — ${signature(span.content, words)} (named in the request)`);
        lines.push(...sites ? useSiteLines(impact, sites, definitions) : impactLines(impact));
        const check = sites ? await checkLine(root, impact, sites, options.verifiesAtStop ?? false) : undefined;
        if (check) lines.push(check);
        const text = lines.join("\n");
        const files = [...new Set([...pinnedForImpact.map(span => span.path), ...impact.users.map(user => user.path)])];
        return { text, tokens: estimate(text), files, pointers: pinnedForImpact.map(span => ({ path: span.path, line: span.startLine, signature: signature(span.content, words) })), provider: "graph", elapsedMs: Date.now() - started, ...(check ? { covered: [...listed] } : {}) };
      }
    } catch { /* fall back to the general pack */ }
  }
  let retrieval: Awaited<ReturnType<typeof searchCodeContext>>;
  let pinned: Span[];
  try {
    [retrieval, pinned] = await Promise.all([
      searchCodeContext(root, query, [], { topK: (options.topK ?? 6) * 2, signal: cceController.signal, nativeOnly: options.nativeOnly }),
      pinnedSpans(root, prompt, query, graph).catch(() => [] as Span[]),
    ]);
  } finally { clearTimeout(deadline); options.signal?.removeEventListener("abort", forward); }
  if (options.signal?.aborted) return undefined;
  const overlaps = (chunk: Span) => pinned.some(span => span.path === chunk.path && chunk.startLine <= span.endLine && span.startLine <= chunk.endLine);
  const ranked = rankCandidates(retrieval.chunks.filter(chunk => !overlaps(chunk)), pinned, graph);
  const chunks: Span[] = [...pinned, ...ranked.slice(0, Math.max(3, (options.topK ?? 6) - pinned.length))];
  if (!chunks.length) return undefined;
  const files = [...new Set(chunks.map(chunk => chunk.path))];
  const words = [...new Set((query.toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) ?? []).map(word => word.slice(0, 6)))].filter(word => !/^(?:the|this|that|with|from|when|what|make|should|print|fix|add)/.test(word));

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
  for (const [index, chunk] of chunks.entries()) {
    const line = `- ${chunk.path}:${chunk.startLine}-${chunk.endLine} — ${signature(chunk.content, words)}${index < pinned.length ? " (named in the request)" : ""}`;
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
  return { text, tokens: estimate(text), files, pointers: chunks.map(chunk => ({ path: chunk.path, line: chunk.startLine, signature: signature(chunk.content, words) })), provider: retrieval.provider, elapsedMs: Date.now() - started };
}
