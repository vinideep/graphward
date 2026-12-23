/**
 * Pre-edit context: the first time a session edits a source file, tell the agent which modules
 * import it and which tests cover it, straight from the code graph. This replaces the grep rounds
 * an agent otherwise spends finding callers and the whole-suite runs it uses to check its work.
 */
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import type { DependencyGraph } from "../graph/schema.js";

const GRAPH = ".graphward/graph/dependency-graph.json";
const SEEN_DIR = ".graphward/.hooks-state";
const MAX_IMPORTERS = 8;
const MAX_TESTS = 6;
const TEST_FILE = /(?:\.test\.|\.spec\.|(?:^|\/)(?:tests?|__tests__)\/)/;

// Keyed by file as well as mtime: the warm hook process serves several projects.
let cachedGraph: { file: string; mtimeMs: number; size: number; graph: DependencyGraph } | undefined;

export async function loadGraph(root: string): Promise<DependencyGraph | undefined> {
  const file = path.join(root, GRAPH);
  try {
    const { mtimeMs, size } = await stat(file);
    if (cachedGraph?.file !== file || cachedGraph.mtimeMs !== mtimeMs || cachedGraph.size !== size) cachedGraph = { file, mtimeMs, size, graph: JSON.parse(await readFile(file, "utf8")) as DependencyGraph };
    return cachedGraph.graph;
  } catch {
    return undefined;
  }
}

/** Direct runtime importers (non-test) and covering tests for one source file. */
export function editNeighbourhood(graph: DependencyGraph, rel: string, selectTests: (file: string) => string[]): { importers: string[]; tests: string[] } {
  const own = new Set(graph.nodes.filter(node => node.path === rel || node.path === rel.replace(/\.[^./]+$/, "")).map(node => node.id));
  const pathOf = new Map(graph.nodes.filter(node => node.path).map(node => [node.id, node.path as string]));
  const importers = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.relation !== "imports" || !own.has(edge.to) || edge.metadata?.typeOnly) continue;
    const from = pathOf.get(edge.from);
    if (from && from !== rel && !TEST_FILE.test(from)) importers.add(from);
  }
  return { importers: [...importers].sort(), tests: selectTests(rel) };
}

/** The prompt's own pack listed every use of these files' symbol and the tests to run: no second note. */
export async function skipEditContext(root: string, files: string[], session: string): Promise<void> {
  const seenFile = path.join(root, SEEN_DIR, `${session}.edit-context.json`);
  let seen: string[] = [];
  try { seen = JSON.parse(await readFile(seenFile, "utf8")) as string[]; } catch { /* first note this session */ }
  await mkdir(path.dirname(seenFile), { recursive: true });
  await writeFile(seenFile, JSON.stringify([...new Set([...seen, ...files])]));
}

/** Builds the note once per file per session; returns undefined when there is nothing useful to say. */
export async function editContextFor(root: string, rel: string, session: string): Promise<string | undefined> {
  const seenFile = path.join(root, SEEN_DIR, `${session}.edit-context.json`);
  let seen: string[] = [];
  try { seen = JSON.parse(await readFile(seenFile, "utf8")) as string[]; } catch { /* first edit this session */ }
  if (seen.includes(rel)) return undefined;
  const graph = await loadGraph(root);
  if (!graph) return undefined;
  const { selectAffectedTests } = await import("../verify/impact.js");
  const { importers, tests } = editNeighbourhood(graph, rel, file => selectAffectedTests([file], graph, { maxDepth: 2 }).tests.filter(test => test !== file));
  try {
    await mkdir(path.dirname(seenFile), { recursive: true });
    await writeFile(seenFile, JSON.stringify([...seen, rel]));
  } catch { /* the note is advisory; repeating it is harmless */ }
  // Which of its functions other files call, so a signature change is made knowing the cost.
  const { calledFunctions } = await import("./signature-guard.js");
  const called = calledFunctions(graph as never, rel).slice(0, 4);
  if (!importers.length && !tests.length && !called.length) return undefined;
  const list = (items: string[], max: number) => `${items.slice(0, max).join(", ")}${items.length > max ? ` (+${items.length - max} more)` : ""}`;
  return [
    `GraphWard (${rel}):`,
    importers.length ? `imported by ${list(importers, MAX_IMPORTERS)}; keep their usage compatible.` : "no other module imports it.",
    tests.length ? `Covering tests: ${list(tests, MAX_TESTS)}; run these rather than the whole suite.` : "No test covers it yet.",
    called.length ? `Called from other files: ${called.map(item => `${item.name} (${item.sites} call site${item.sites === 1 ? "" : "s"} in ${item.files} file${item.files === 1 ? "" : "s"})`).join(", ")}; changing their parameters means updating those calls.` : "",
  ].filter(Boolean).join(" ");
}
