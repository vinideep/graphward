import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DependencyGraph } from "../graph/schema.js";

export interface ImpactAnalysis {
  affectedTests: string[];
  reason: Map<string, string[]>;
}

export function computeTestImpact(
  changedFiles: string[],
  graph: DependencyGraph,
  testPattern?: RegExp
): ImpactAnalysis {
  const pattern = testPattern ?? /(?:\.test\.|^test[/\\])/;
  const affectedTests = new Set<string>();
  const reason = new Map<string, string[]>();

  // Build reverse adjacency list: to -> from
  const reverseEdges = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = reverseEdges.get(edge.to) || [];
    list.push(edge.from);
    reverseEdges.set(edge.to, list);
  }

  for (const file of changedFiles) {
    // Find initial nodes for the changed file
    const initialNodeIds = new Set<string>();
    for (const node of graph.nodes) {
      if (node.path === file || node.id === file) {
        initialNodeIds.add(node.id);
      }
    }

    const queue = Array.from(initialNodeIds);
    const visited = new Set<string>(queue);

    while (queue.length > 0) {
      const current = queue.shift()!;
      const dependents = reverseEdges.get(current) || [];
      for (const dep of dependents) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }

    for (const nodeId of visited) {
      const node = graph.nodes.find(n => n.id === nodeId);
      if (node && node.path && pattern.test(node.path)) {
        affectedTests.add(node.path);
        const existingReasons = reason.get(node.path) || [];
        if (!existingReasons.includes(file)) {
          existingReasons.push(file);
        }
        reason.set(node.path, existingReasons);
      }
    }
  }

  return {
    affectedTests: Array.from(affectedTests),
    reason
  };
}

export interface AffectedSelection {
  /** Test files to run, sorted. */
  tests: string[];
  /** Changed source file -> the selected tests that reach it. */
  perFile: Record<string, string[]>;
  /** Changed source files the graph maps to no test within the depth limit. */
  unmapped: string[];
  /** Changed files that can affect every test (manifests, compiler/test config). */
  global: string[];
  /** Changed source files the project's file policy excludes from GraphWard (never test-mapped, reported). */
  excluded: string[];
  maxDepth: number;
}

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|rb|php|c|h|cc|cpp|hpp|cs|swift|kt|scala|sql|vue|svelte)$/;
/** Changes to these can alter any test's behaviour, so they always require the full baseline. */
const GLOBAL_INPUT = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json|jsconfig\.json|babel\.config\.[cm]?js|\.babelrc|(?:vite|vitest|jest|webpack|rollup|esbuild)\.config\.[cm]?[jt]s|\.mocharc\.[^/]+|conftest\.py|__init__\.py|setup\.py|setup\.cfg|pytest\.ini|tox\.ini|pyproject\.toml|requirements[^/]*\.txt|Pipfile(?:\.lock)?|poetry\.lock|uv\.lock)$/;
/** What pytest collects. A helper module under `tests/` is not a test: its importers are. */
const PYTHON_TEST = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/;
const RUNTIME_RELATIONS = new Set(["imports", "re_exports"]);
const isTestFile = (file: string) => file.endsWith(".py") ? PYTHON_TEST.test(file) : /(?:\.test\.|\.spec\.|(?:^|\/)tests?\/)/.test(file);

/**
 * Tests that exercise the changed files, following only runtime module edges up to
 * `maxDepth` hops (1 = tests importing the file directly). An unbounded walk reaches
 * almost every test through hub modules (CLI, MCP registry) and saves nothing; a
 * bounded walk selects the tests a developer would run, while `unmapped` and `global`
 * tell the caller when that selection cannot stand in for the full suite.
 */
export function selectAffectedTests(changedFiles: string[], graph: DependencyGraph, options: { maxDepth?: number; testPattern?: RegExp; isExcluded?: (file: string) => boolean } = {}): AffectedSelection {
  const maxDepth = Math.max(1, Math.floor(options.maxDepth ?? 2));
  const custom = options.testPattern;
  const isTest = (file: string) => custom ? custom.test(file) : isTestFile(file);
  const reverse = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (!RUNTIME_RELATIONS.has(edge.relation)) continue;
    const list = reverse.get(edge.to) ?? []; list.push(edge.from); reverse.set(edge.to, list);
  }
  const pathOf = new Map(graph.nodes.filter(node => node.path).map(node => [node.id, node.path as string]));
  const perFile: Record<string, string[]> = {};
  const unmapped: string[] = [];
  const global: string[] = [];
  const excluded: string[] = [];
  const tests = new Set<string>();
  for (const file of [...new Set(changedFiles)].sort()) {
    if (GLOBAL_INPUT.test(file)) { global.push(file); continue; }
    if (!SOURCE_FILE.test(file)) continue; // docs, data and assets need no tests
    const found = new Set<string>();
    if (isTest(file)) found.add(file); // a changed test runs itself
    const start = graph.nodes.filter(node => node.path === file).map(node => node.id);
    const depth = new Map(start.map(id => [id, 0]));
    const queue = [...start];
    while (queue.length) {
      const current = queue.shift()!;
      const level = depth.get(current)!;
      const from = pathOf.get(current);
      if (level > 0 && from && isTest(from)) found.add(from);
      if (level >= maxDepth) continue;
      for (const dependent of reverse.get(current) ?? []) if (!depth.has(dependent)) { depth.set(dependent, level + 1); queue.push(dependent); }
    }
    if (!found.size) { if (options.isExcluded?.(file)) excluded.push(file); else unmapped.push(file); continue; }
    perFile[file] = [...found].sort();
    for (const test of found) tests.add(test);
  }
  return { tests: [...tests].sort(), perFile, unmapped, global, excluded, maxDepth };
}

/** A test that starts programs: only there is a path in quotes something it runs. */
const STARTS_PROGRAMS = /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|execa|execaSync|execaNode|Popen|check_output|check_call|run_path|run_module)\s*\(|\bsubprocess\.|\bnew Worker\(|\$`/;
const MAX_TESTS_READ = 3_000;

/** How a test names `file` when it starts it: `"src/cli.js"`, `"../src/cli.js"`, `join(root, "src", "cli.js")`, `-m shop.cli`, or its compiled form in `dist/`. */
function startPattern(file: string): RegExp {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const forms = [file];
  const compiled = file.replace(/\.([cm]?)tsx?$/, ".$1js");
  if (compiled !== file) forms.push(compiled, ...["dist", "build", "out", "lib"].map(folder => compiled.replace(/^((?:.*\/)?)src\//, `$1${folder}/`)));
  const named = [...new Set(forms)].map(form => form.split("/").map(escape).join(`(?:/|["'\`]\\s*[,/]\\s*["'\`])`));
  // With only the file's own name to go by, the quote has to start there.
  const start = file.includes("/") ? `["'\`/\\s=]` : `["'\`]\\.?/?`;
  const module = file.endsWith(".py") ? `|-m["'\\s,]+${escape(file.replace(/\.py$/, "").replace(/\//g, "."))}\\b` : "";
  return new RegExp(`${start}(?:${named.join("|")})(?=["'\`\\s])${module}`);
}

/** For each of `files`, the test files that start it as a program. */
export async function testsStarting(root: string, files: string[], graph: DependencyGraph): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>(files.map(file => [file, []]));
  const patterns = files.filter(file => SOURCE_FILE.test(file)).map(file => [file, startPattern(file)] as const);
  const tests = [...new Set(graph.nodes.flatMap(node => node.path && isTestFile(node.path) && SOURCE_FILE.test(node.path) ? [node.path] : []))].sort().slice(0, MAX_TESTS_READ);
  for (let at = 0; patterns.length && at < tests.length; at += 64) {
    await Promise.all(tests.slice(at, at + 64).map(async test => {
      const text = await readFile(path.join(root, test), "utf8").catch(() => "");
      if (STARTS_PROGRAMS.test(text)) for (const [file, pattern] of patterns) if (file !== test && pattern.test(text)) found.get(file)!.push(test);
    }));
  }
  for (const list of found.values()) list.sort();
  return found;
}
