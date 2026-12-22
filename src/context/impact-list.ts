import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { hostEnv } from "../process/host-env.js";

/**
 * The complete list of files that import or call what an impact question names ("I want to
 * change computeFreshness… tell me exactly which files would be affected"). The general pack
 * answered these with ranked search hits and the importers of its two best files, capped at
 * eight with "(+2 more)": a prose match pulled adapters/index.ts and its importers in, the list
 * was cut short, and Haiku re-checked it with who_calls, taking about twice plain Claude Code's
 * time. This list comes from the dependency graph's import and call edges and is re-checked
 * against the current files: a file stays only if it still names the symbol, and files changed
 * since the graph was built are scanned for new imports.
 */

/** Asks which files a change would affect, or who imports, calls or uses something. */
const IMPACT_QUESTION = [
  /\b(?:which|what) (?:other )?(?:files?|modules?|code|callers?|places?|tests?|parts of the code(?:base)?)\b[^.?!]{0,60}?\b(?:affected|impacted|break|depends? on|imports?|calls?|uses?|references?)\b/i,
  /\b(?:who|what) (?:calls|uses|imports|depends on|references)\b/i,
  /\b(?:list|find|show|give me|tell me)\b[^.?!]{0,40}?\b(?:every|all|each)\b[^.?!]{0,50}?\b(?:files?|callers?|usages?|uses|places|importers|modules|call sites)\b[^.?!]{0,50}?\b(?:imports?|calls?|uses?|references?|depends? on)\b/i,
  /\bwhat (?:would |will )?breaks? if\b/i,
  /\b(?:impact|blast radius) of (?:changing|renaming|removing|deleting|editing)\b/i,
];
export function isImpactQuestion(prompt: string): boolean {
  return IMPACT_QUESTION.some(pattern => pattern.test(prompt));
}

interface GraphNode { id: string; kind?: string; label?: string; path?: string; confidence?: string; metadata?: { line?: number; sourcePath?: string } }
interface GraphFile { commit?: string; workspaceHash?: string; nodes: GraphNode[]; edges: Array<{ from: string; to: string; relation: string; confidence?: string }> }

export interface ImpactUser { path: string; line: number; test: boolean }
export interface ImpactList {
  /** What the list is for: the names and the files that define them, or the named files. */
  targets: Array<{ name?: string; file: string }>;
  users: ImpactUser[];
  /** Files changed since the graph was built were found and scanned (or there were none). */
  checkedChanges: boolean;
  /**
   * Source files that contain a target's name without importing it: comments, strings, test
   * fixtures. Agents grep for the name, find these and re-check them one by one.
   */
  mentions?: string[];
}

const TEST_PATH = /(?:\.test\.|\.spec\.|(?:^|\/)tests?\/|_test\.[a-z]+$|(?:^|\/)test_[^/]+$)/;
const SOURCE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift)$/i;
const IMPORT_RELATIONS = new Set(["imports", "imports-type", "re_exports"]);
/** A file path the prompt names ("src/cli/app.ts", `lib/x.py`). */
export const NAMED_PATH = /(?:^|[\s`'"(])((?:[\w.@-]+\/)+[\w.-]+\.[a-z]{1,5})(?=$|[\s`'"),:;]|\.(?:\s|$))/gi;
/**
 * An identifier the prompt names: backticked, camelCase, PascalCase with two humps, or snake_case.
 * A dot after it ends the sentence ("…change computeFreshness."); a dot before a word is member
 * access (`build.cache`), and a call (`update()`) names code the prompt is quoting.
 */
export const NAMED_SYMBOL = /`([A-Za-z_$][\w$]{3,})`|(?<![\w./-])([a-z]+(?:[A-Z][a-z0-9]*)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+|[a-z]+(?:_[a-z0-9]+)+)(?![\w(/-]|\.\w)/g;
/** Listed in full up to this many files; past it the list says how many it left out. */
const MAX_USERS = 80;
/** More changed files than this since the graph was built: too stale to re-check in a prompt hook. */
const MAX_RECHECK = 1500;

/** Files whose text has one of `names` as a whole word, from git's index; undefined outside git or when slow. */
function gitGrep(root: string, names: string[]): Promise<string[] | undefined> {
  return new Promise(resolve => {
    execFile("git", ["grep", "--untracked", "-l", "-I", "-w", "-F", ...names.flatMap(name => ["-e", name]), "--", "."], { cwd: root, env: hostEnv(), timeout: 2_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      // Exit status 1 is "no match".
      if (error && (error as { code?: unknown }).code !== 1) return resolve(undefined);
      resolve(String(stdout ?? "").split("\n").map(line => line.trim()).filter(Boolean));
    });
  });
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The module specifiers a file's import statements name, with their lines (1-based). */
const IMPORT_STATEMENT = [
  /^\s*(?:import|export)\b[^'"`]*?\bfrom\s*['"]([^'"]+)['"]/,
  /^\s*import\s*['"]([^'"]+)['"]/,
  // The last line of a multi-line import or export: `} from "../freshness/index.js";`
  /^\s*\}\s*from\s*['"]([^'"]+)['"]/,
  /^\s*(?:(?:const|let|var)\b[^=]*=\s*)?(?:await\s+)?(?:import|require)\(\s*['"]([^'"]+)['"]/,
  /^\s*from\s+([\w.]+)\s+import\b/,
  /^\s*import\s+([\w.]+)/,
];
function importSpecifiers(text: string): Array<{ line: number; spec: string }> {
  const found: Array<{ line: number; spec: string }> = [];
  for (const [index, line] of text.split("\n").entries()) {
    for (const pattern of IMPORT_STATEMENT) {
      const match = pattern.exec(line);
      if (match) { found.push({ line: index + 1, spec: match[1] }); break; }
    }
  }
  return found;
}

/**
 * Whether `spec`, imported by `from`, names `target`. Relative specifiers are resolved; others
 * (`@/lib/honeypot`, `lib.honeypot`, a test's `../dist/freshness/index.js`) match on their last two
 * path segments. A fixture string such as `'import { x } from "./freshness.js"'` is not an import
 * statement, and `test/freshness` is not `src/freshness/index`.
 */
function resolvesTo(from: string, spec: string, target: string): boolean {
  const strip = (file: string) => file.replace(/\.(?:[cm]?[jt]sx?|py)$/i, "");
  let resolved = strip(spec);
  if (/^\.\.?\//.test(resolved)) resolved = path.posix.normalize(path.posix.join(path.posix.dirname(from), resolved));
  else if (!resolved.includes("/") && /^[\w]+(?:\.[\w]+)+$/.test(resolved)) resolved = resolved.replace(/\./g, "/");
  const forms = [strip(target)];
  if (/\/(?:index|__init__|mod)$/.test(forms[0])) forms.push(path.posix.dirname(forms[0]));
  const tail = (file: string) => file.split("/").filter(Boolean).slice(-2).join("/");
  return forms.some(form => resolved === form || (form.includes("/") && tail(resolved) === tail(form)));
}

export async function impactList(root: string, prompt: string, graph: GraphFile): Promise<ImpactList | undefined> {
  const moduleOf = new Map<string, GraphNode>();
  const pathOf = new Map<string, string>();
  for (const node of graph.nodes) {
    const file = node.kind === "module" ? node.path : node.metadata?.sourcePath;
    if (file) pathOf.set(node.id, file);
    if (node.kind === "module" && node.path) moduleOf.set(node.path, node);
  }

  const namedFiles = new Set<string>();
  for (const match of prompt.matchAll(NAMED_PATH)) {
    const file = match[1].replace(/^\.\//, "");
    if (moduleOf.has(file)) namedFiles.add(file);
  }
  const targets: Array<{ name?: string; file: string; symbolIds: string[] }> = [];
  const names = new Set<string>();
  for (const match of prompt.matchAll(NAMED_SYMBOL)) names.add(match[1] ?? match[2]);
  for (const name of [...names].slice(0, 6)) {
    const definitions = graph.nodes.filter(node => node.kind === "symbol" && node.label === name && node.metadata?.sourcePath);
    // A definition in a file the prompt names wins ("computeFreshness … (in src/freshness/index.ts)");
    // `writeFreshnessReport` is also a local binding in src/cli/app.ts, where it is imported.
    const inNamed = definitions.filter(node => namedFiles.has(node.metadata!.sourcePath!));
    const chosen = inNamed.length ? inNamed : definitions.filter(node => !TEST_PATH.test(node.metadata!.sourcePath!));
    // A name defined in many places (`load`, `index`) points nowhere in particular.
    if (!chosen.length || chosen.length > 2) continue;
    for (const file of new Set(chosen.map(node => node.metadata!.sourcePath!))) {
      targets.push({ name, file, symbolIds: chosen.filter(node => node.metadata!.sourcePath === file).map(node => node.id) });
    }
  }
  // A named file with no named symbol in it ("every file that imports from lib/honeypot.ts").
  for (const file of namedFiles) if (!targets.some(target => target.file === file)) targets.push({ file, symbolIds: [] });
  if (!targets.length) return undefined;

  const importersOf = new Map<string, Set<string>>();
  const reExporters = new Map<string, Set<string>>();
  const callersOf = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (IMPORT_RELATIONS.has(edge.relation)) {
      const from = pathOf.get(edge.from), to = pathOf.get(edge.to);
      if (!from || !to || from === to) continue;
      (importersOf.get(to) ?? importersOf.set(to, new Set()).get(to)!).add(from);
      if (edge.relation === "re_exports") (reExporters.get(to) ?? reExporters.set(to, new Set()).get(to)!).add(from);
    } else if ((edge.relation === "calls" || edge.relation === "references") && edge.confidence === "verified") {
      const from = pathOf.get(edge.from);
      if (from) (callersOf.get(edge.to) ?? callersOf.set(edge.to, new Set()).get(edge.to)!).add(from);
    }
  }

  const { filesChangedSinceGraph } = await import("../graph/index.js");
  const found = await filesChangedSinceGraph(root, graph).catch(() => undefined);
  const changed = found && found.length <= MAX_RECHECK ? found : undefined;
  const texts = new Map<string, string | null>();
  const textOf = async (file: string) => {
    if (!texts.has(file)) texts.set(file, await readFile(path.join(root, file), "utf8").catch(() => null));
    return texts.get(file)!;
  };
  const users = new Map<string, ImpactUser>();
  const defining = new Set(targets.map(target => target.file));

  const changedSet = new Set(changed ?? []);
  for (const target of targets) {
    // A symbol reaches files through modules that re-export it; "imports from lib/x.ts" means direct importers.
    const barrels = target.name ? [...reExporters.get(target.file) ?? []] : [];
    // Importers of the defining file, and of files that re-export it, plus verified callers.
    const candidates = new Set<string>(importersOf.get(target.file) ?? []);
    for (const barrel of barrels) for (const file of importersOf.get(barrel) ?? []) candidates.add(file);
    for (const id of target.symbolIds) for (const file of callersOf.get(id) ?? []) candidates.add(file);
    for (const file of changedSet) candidates.add(file);
    const word = target.name ? new RegExp(`(?<![\\w$])${escape(target.name)}(?![\\w$])`) : undefined;
    for (const file of candidates) {
      if (defining.has(file) || users.has(file)) continue;
      const text = await textOf(file);
      if (text === null) continue;
      const lines = text.split("\n");
      // An import statement that still names the target (or a file re-exporting it). The graph's
      // edge is trusted for files unchanged since it was built; changed files must show one.
      const statement = importSpecifiers(text).find(item => [target.file, ...barrels].some(module => resolvesTo(file, item.spec, module)));
      if (changedSet.has(file) && !statement) continue;
      // A symbol's user must still name it; a named file's importer is shown at its import.
      const index = word ? lines.findIndex(line => word.test(line)) : (statement ? statement.line - 1 : 0);
      if (index < 0) continue;
      users.set(file, { path: file, line: index + 1, test: TEST_PATH.test(file) });
    }
  }
  const symbolNames = [...new Set(targets.flatMap(target => target.name ? [target.name] : []))];
  const mentioned = symbolNames.length ? await gitGrep(root, symbolNames) : undefined;
  return {
    targets: targets.map(({ name, file }) => ({ name, file })),
    users: [...users.values()].sort((a, b) => Number(a.test) - Number(b.test) || a.path.localeCompare(b.path)),
    checkedChanges: changed !== undefined,
    mentions: mentioned?.filter(file => SOURCE.test(file) && !users.has(file) && !defining.has(file)).sort(),
  };
}

/** The pack's lines for an impact list: one line per group, every file with the line that uses the target. */
export function impactLines(list: ImpactList): string[] {
  const names = [...new Set(list.targets.filter(target => target.name).map(target => target.name!))];
  const files = [...new Set(list.targets.map(target => target.file))];
  const what = names.length
    ? `${names.join(" or ")} (defined in ${files.join(", ")})`
    : files.join(" or ");
  const how = list.checkedChanges
    ? "from the dependency graph's import and call edges, re-checked against the current files including uncommitted changes. It is complete for direct imports and calls: answer from it, opening a file only to confirm a particular use"
    : "from the dependency graph's import and call edges, re-checked against the current files";
  const lines = [`Every file that imports or calls ${what}, ${how}:`];
  const group = (label: string, items: ImpactUser[]) => {
    if (!items.length) { lines.push(`- ${label} (0): none`); return; }
    const shown = items.slice(0, MAX_USERS);
    lines.push(`- ${label} (${items.length}): ${shown.map(item => `${item.path}:${item.line}`).join(", ")}${items.length > shown.length ? ` (+${items.length - shown.length} not shown)` : ""}`);
  };
  group("Source", list.users.filter(user => !user.test));
  group("Tests", list.users.filter(user => user.test));
  if (list.mentions?.length) {
    const shown = list.mentions.slice(0, 20);
    lines.push(`- Name ${names.length > 1 ? "them" : "it"} without importing (comments, strings, test fixtures; not affected): ${shown.join(", ")}${list.mentions.length > shown.length ? ` (+${list.mentions.length - shown.length} not shown)` : ""}`);
  }
  return lines;
}
