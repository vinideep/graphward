/**
 * Call sites an edit left behind (TKT-037). When an edit removes or renames a function, or changes
 * how many arguments it takes, the callers that were not updated are listed with file:line right
 * after the edit. A compiler would catch some of these at build time; in JavaScript and Python
 * nothing does: a dropped parameter is silently ignored, and a missing argument becomes
 * `undefined` or a runtime TypeError. Language servers can list references, but only when the
 * agent asks; this is pushed at the moment it matters.
 *
 * The comparison is against the file at HEAD, so several edits in a row are judged together.
 * Only top-level functions are compared (methods are reached through objects the text cannot
 * resolve), and a call with a spread argument is never judged. A call counts only when the file
 * imports the function from the edited module; the same name from elsewhere is another function.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
type Language = "js" | "py";
export interface Signature { name: string; required: number; total: number; line: number; exported: boolean }

const languageOf = (file: string): Language | undefined => /\.(?:[cm]?[jt]sx?)$/.test(file) ? "js" : /\.py$/.test(file) ? "py" : undefined;

/**
 * The source with comments blanked and strings emptied, at the same length and with the same line
 * breaks, so names in prose and data are not taken for code. What a template literal interpolates
 * is code and stays; its text is put in square brackets, which make it one argument.
 */
export function codeOnly(source: string, language: Language): string {
  const out = [...source].length === source.length ? source.split("") : Array.from({ length: source.length }, (_, index) => source[index]);
  const blank = (from: number, to: number) => { for (let index = from; index < Math.min(to, out.length); index++) if (out[index] !== "\n") out[index] = " "; };
  const string = (from: number, end: number) => { blank(from, end + 1); out[from] = '"'; out[end] = '"'; };
  /** Reads code until `until` closes it (the brace of a template's `${`), returning where it stopped. */
  const code = (start: number, until?: "}"): number => {
    let depth = 0;
    for (let index = start; index < source.length; index++) {
      const char = source[index];
      if (language === "py") {
        if (char === "#") { const end = source.indexOf("\n", index); blank(index, end < 0 ? source.length : end); index = end < 0 ? source.length : end; continue; }
        if (char !== "'" && char !== '"') continue;
        const triple = source.startsWith(char.repeat(3), index);
        const end = closing(index + (triple ? 3 : 1), triple ? char.repeat(3) : char, triple);
        if (end < 0) { out[index] = " "; continue; }
        string(index, end + (triple ? 2 : 0)); index = end + (triple ? 2 : 0);
        continue;
      }
      if (char === "/" && source[index + 1] === "/") { const end = source.indexOf("\n", index); blank(index, end < 0 ? source.length : end); index = end < 0 ? source.length : end; continue; }
      if (char === "/" && source[index + 1] === "*") { const end = source.indexOf("*/", index + 2); blank(index, end < 0 ? source.length : end + 2); index = end < 0 ? source.length : end + 1; continue; }
      if (char === "/" && /(?:^|[(,=:[!&|?{};+*%<>~^-]|\b(?:return|typeof|case|in|of))\s*$/.test(source.slice(Math.max(0, index - 40), index))) {
        const literal = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/.exec(source.slice(index, index + 2000));
        if (literal) { string(index, index + literal[0].length - 1); index += literal[0].length - 1; }
        continue;
      }
      if (char === "'" || char === '"') {
        const end = closing(index + 1, char, false);
        // An apostrophe in JSX text opens nothing.
        if (end < 0) { out[index] = " "; continue; }
        string(index, end); index = end;
        continue;
      }
      if (char === "`") { index = template(index); continue; }
      if (until && char === "{") depth++;
      if (until && char === "}" && depth-- === 0) return index;
    }
    return source.length;
  };
  const closing = (from: number, quote: string, multiline: boolean): number => {
    for (let index = from; index < source.length; index++) {
      if (source[index] === "\\") { index++; continue; }
      if (!multiline && source[index] === "\n") return -1;
      if (source.startsWith(quote, index)) return index;
    }
    return -1;
  };
  const template = (start: number): number => {
    out[start] = "[";
    for (let index = start + 1; index < source.length; index++) {
      if (source[index] === "\\") { blank(index, index + 2); index++; continue; }
      if (source[index] === "`") { out[index] = "]"; return index; }
      if (source[index] === "$" && source[index + 1] === "{") { blank(index, index + 2); index = code(index + 2, "}"); blank(index, index + 1); continue; }
      blank(index, index + 1);
    }
    return source.length;
  };
  code(0);
  return out.join("");
}

/** The text between the bracket at `open` and its match, or undefined when unbalanced. */
function enclosed(text: string, open: number): { inner: string; end: number } | undefined {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const stack: string[] = [];
  let quote: string | undefined;
  for (let index = open; index < text.length; index++) {
    const char = text[index];
    if (quote) { if (char === "\\") index++; else if (char === quote) quote = undefined; continue; }
    if (char === "'" || char === '"' || char === "`") { quote = char; continue; }
    if (pairs[char]) stack.push(pairs[char]);
    else if (char === ")" || char === "]" || char === "}") {
      if (stack.pop() !== char) return undefined;
      if (!stack.length) return { inner: text.slice(open + 1, index), end: index };
    }
  }
  return undefined;
}

/** Splits at commas outside brackets, strings and type arguments; drops a trailing empty item. */
function topLevel(list: string): string[] {
  const items: string[] = [];
  let depth = 0, angle = 0, current = "";
  let quote: string | undefined;
  for (let index = 0; index < list.length; index++) {
    const char = list[index];
    if (quote) { current += char; if (char === "\\") current += list[++index] ?? ""; else if (char === quote) quote = undefined; continue; }
    if (char === "'" || char === '"' || char === "`") { quote = char; current += char; continue; }
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth--;
    else if (char === "<" && /[\w\]]\s*$/.test(current)) angle++;
    else if (char === ">" && angle > 0 && list[index - 1] !== "=") angle--;
    if (char === "," && depth === 0 && angle === 0) { items.push(current.trim()); current = ""; continue; }
    current += char;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function parameters(list: string, language: Language): { required: number; total: number } {
  let params = topLevel(list.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*/g, ""));
  if (language === "js") params = params.filter(param => !/^this\s*:/.test(param));
  else params = params.filter(param => !/^(?:self|cls)\b/.test(param) && param !== "/" && param !== "*");
  let required = 0, total = 0;
  for (const param of params) {
    if (/^(?:\.\.\.|\*)/.test(param)) return { required, total: Infinity };
    total++;
    const optional = language === "js"
      ? /^[\w$]+\?\s*:|^[\w$]+\?$/.test(param) || /=(?!>)/.test(param.replace(/:[^=]*=>/g, ""))
      : /=/.test(param);
    if (!optional) required = total;
  }
  return { required, total };
}

const JS_DECLARATION = /^[ \t]*(export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^()]*?>)?\s*\(|^[ \t]*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:<[^()]*?>)?\s*\((?=[^)]*\)\s*(?::[^=]+)?=>)/gm;
const PY_DECLARATION = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm;

/** Top-level functions of a source file, by name. A name declared twice (overloads) is left out. */
export function signatures(source: string, language: Language): Map<string, Signature> {
  const found = new Map<string, Signature>();
  const repeated = new Set<string>();
  const pattern = language === "js" ? JS_DECLARATION : PY_DECLARATION;
  pattern.lastIndex = 0;
  source = codeOnly(source, language);
  for (const match of source.matchAll(pattern)) {
    const name = language === "js" ? match[2] ?? match[4] : match[1];
    const open = (match.index ?? 0) + match[0].length - 1;
    const params = enclosed(source, open);
    if (!name || !params) continue;
    if (found.has(name)) { repeated.add(name); continue; }
    const exported = language === "py" ? !name.startsWith("_") : !!(match[1] ?? match[3]);
    found.set(name, { name, ...parameters(params.inner, language), line: source.slice(0, match.index).split("\n").length, exported });
  }
  for (const name of repeated) found.delete(name);
  return found;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Calls of `name` in `source`, with their argument count (undefined when a spread makes it unknown):
 * as `name(…)`, as `x.name(…)` for the objects in `through`, or both ways for any object by default.
 */
export function callsOf(source: string, name: string, language: Language, through?: "bare" | string[]): Array<{ line: number; args: number | undefined }> {
  const calls: Array<{ line: number; args: number | undefined }> = [];
  source = codeOnly(source, language);
  const object = through === "bare" ? "" : through ? `(?:${through.map(item => escaped(item).replace(/\\\./g, "\\s*\\.\\s*")).join("|") || "(?!)"})\\s*\\??\\.\\s*` : "(?:[A-Za-z_$][\\w$]*\\.)?";
  const pattern = new RegExp(`(?<![\\w$]|\\.\\s*)${object}${escaped(name)}\\s*(?:<[^()]*?>)?\\s*\\(`, "g");
  for (const match of source.matchAll(pattern)) {
    const start = match.index ?? 0;
    const lineStart = source.lastIndexOf("\n", start) + 1;
    const before = source.slice(lineStart, start);
    // Declarations and comments are not calls.
    if (/(?:function\s*\*?|def|class|new)\s*$/.test(before) || /^\s*(?:\/\/|\*|#)/.test(before)) continue;
    const args = enclosed(source, start + match[0].length - 1);
    if (!args) continue;
    // Nor is a method definition: `name(a, b) {` or `async name(a): T {` at the start of a line.
    if (/(?:^|[{;,])\s*(?:(?:async|static|public|private|protected|override|get|set)\s+)*$/.test(before) && /^\s*(?::[^;{=]+)?\{/.test(source.slice(args.end + 1, args.end + 200))) continue;
    const items = topLevel(args.inner);
    calls.push({ line: source.slice(0, start).split("\n").length, args: items.some(item => /^(?:\.\.\.|\*)/.test(item)) ? undefined : items.length });
  }
  return calls;
}

async function git(root: string, args: string[]): Promise<string | undefined> {
  try { return (await run("git", args, { cwd: root, maxBuffer: 32 * 1024 * 1024 })).stdout; } catch { return undefined; }
}

interface GraphLike { nodes: Array<{ id: string; kind?: string; label?: string; path?: string; metadata?: { sourcePath?: string; line?: number } }>; edges: Array<{ from: string; to: string; relation: string; evidence?: string[] }> }

const withoutExtension = (file: string) => file.replace(/\.(?:d\.ts|[cm]?[jt]sx?|py)$/, "");
/** What an import names: `lib/index.ts` and `lib/__init__.py` are the folder. */
const moduleOf = (file: string) => withoutExtension(file).replace(/(?:^|\/)(?:index|__init__)$/, "");
const directoryOf = (file: string) => { const directory = path.posix.dirname(file); return directory === "." ? "" : directory; };
const within = (file: string, directory: string) => !directory || file.startsWith(`${directory}/`);

/** Whether `specifier`, as written in `file`, means the module `target`. */
export function importsModule(file: string, specifier: string, target: string, language: Language): boolean {
  const wanted = moduleOf(target);
  if (language === "js") {
    const plain = withoutExtension(specifier).replace(/\/(?:index)?$/, "");
    if (/^\.{1,2}(?:\/|$)/.test(specifier)) {
      const resolved = path.posix.join(directoryOf(file), plain);
      return (resolved === "." ? "" : resolved) === wanted;
    }
    // A path alias (`@/lib/price`, `~/lib/price`, `src/lib/price`); a bare package name is no project file.
    const tail = plain.replace(/^(?:[@~#]\/|\/)/, "");
    return (tail !== plain || tail.includes("/")) && !!tail && (wanted === tail || wanted.endsWith(`/${tail}`));
  }
  const dots = /^\.*/.exec(specifier)![0].length;
  const parts = specifier.slice(dots).split(".").filter(Boolean).join("/");
  if (dots) {
    let base = directoryOf(file);
    for (let up = 1; up < dots; up++) base = directoryOf(base);
    return path.posix.join(base, parts).replace(/^\.$/, "") === wanted;
  }
  if (!parts || (wanted !== parts && !wanted.endsWith(`/${parts}`))) return false;
  // `import utils` means the utils next to the caller or above it, not one in some other package.
  const base = wanted.slice(0, wanted.length - parts.length).replace(/\/$/, "");
  return within(file, base) || (/(?:^|\/)(?:src|lib)$/.test(base) && within(file, directoryOf(base)));
}

/** The names under which `text` (the file `file`) holds `name` from one of `modules`, and where it imports it. */
export function bindingsOf(text: string, file: string, name: string, modules: string[], language: Language, isDefault = false): { names: string[]; objects: string[]; line?: number } {
  const names = new Set<string>(), objects = new Set<string>();
  let line: number | undefined;
  const at = (index: number) => { line ??= text.slice(0, index).split("\n").length; };
  const means = (specifier: string) => modules.some(target => importsModule(file, specifier, target, language));
  const listed = (list: string, index: number, separator: RegExp) => {
    for (const item of list.split(",")) {
      const [original, alias] = item.trim().replace(/^type\s+/, "").split(separator).map(part => part.trim());
      if (original === name) { names.add(alias || name); at(index + Math.max(0, list.search(new RegExp(`(?<![\\w$])${escaped(name)}(?![\\w$])`)))); }
      if (original === "default" && isDefault) { names.add(alias || name); at(index); }
    }
  };
  // Specifiers are strings, so the commented-out ones are dropped by looking at the code beside them.
  const code = codeOnly(text, language);
  const live = (index: number) => /\S/.test(code[index] ?? "");
  if (language === "js") {
    for (const match of text.matchAll(/(?<![\w$.])(import|export)\s+(?:type\s+)?([\w$]+\s*,?\s*)?(\*\s*(?:as\s+[\w$]+)?|\{[^}]*\})?\s*from\s*["']([^"'\n]+)["']/g)) {
      const index = match.index ?? 0;
      if (!live(index) || !means(match[4])) continue;
      const only = match[2]?.replace(/[\s,]/g, "");
      if (only && isDefault) { names.add(only); at(index); }
      const all = /^\*\s*as\s+([\w$]+)/.exec(match[3] ?? "")?.[1];
      if (all) objects.add(all);
      if (only && !isDefault) objects.add(only); // `import api from` a module that exports an object of functions
      if (match[3]?.startsWith("{")) listed(match[3].slice(1, -1), index + match[0].indexOf("{") + 1, /\s+as\s+/);
    }
    for (const match of text.matchAll(/(?:(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*(?::[^=]+)?=\s*(?:await\s+)?)?\b(?:require|import)\s*\(\s*["']([^"'\n]+)["']\s*\)/g)) {
      const index = match.index ?? 0;
      if (!live(index) || !means(match[2]) || !match[1]) continue;
      if (match[1].startsWith("{")) listed(match[1].slice(1, -1), index + match[0].indexOf("{") + 1, /\s*:\s*/);
      else objects.add(match[1]);
    }
  } else {
    for (const match of text.matchAll(/^[ \t]*from\s+([.\w]+)\s+import\s+(\([^)]*\)|[^\n#;]+)/gm)) {
      const index = match.index ?? 0;
      if (!live(index + match[0].search(/\S/))) continue;
      const list = match[2].replace(/^\(|\)$/g, "").replace(/#[^\n]*/g, comment => " ".repeat(comment.length));
      if (means(match[1])) {
        listed(list, index + match[0].length - match[2].length, /\s+as\s+/);
        if (/^\s*\*/.test(list)) names.add(name);
      }
      // `from app import prices` binds the module itself.
      for (const item of list.split(",")) {
        const [module, alias] = item.trim().split(/\s+as\s+/);
        if (/^\w+$/.test(module) && means(match[1].endsWith(".") ? `${match[1]}${module}` : `${match[1]}.${module}`)) objects.add(alias || module);
      }
    }
    for (const match of text.matchAll(/^[ \t]*import\s+([^\n#;]+)/gm)) {
      if (!live((match.index ?? 0) + match[0].search(/\S/))) continue;
      for (const item of match[1].split(",")) {
        const [module, alias] = item.trim().split(/\s+as\s+/);
        if (/^[\w.]+$/.test(module) && means(module)) objects.add(alias || module);
      }
    }
  }
  return { names: [...names], objects: [...objects], line };
}

const INLINE = "_gw$";
/** `(await import("./x.js")).f()` and `require("./x").f()` with the module replaced by the object name INLINE, at the same length. */
export function inlineModules(text: string, file: string, modules: string[]): string {
  return text.replace(/\(\s*await\s+import\(\s*["']([^"'\n]+)["']\s*\)\s*\)(?=\s*\.)|(?<![\w$.])require\(\s*["']([^"'\n]+)["']\s*\)(?=\s*\.)/g, (whole, imported, required) =>
    modules.some(target => importsModule(file, imported ?? required, target, "js")) ? INLINE + whole.slice(INLINE.length).replace(/[^\n]/g, " ") : whole);
}

/** The Git repository that holds `rel`: the project itself, or one of several inside its folder. */
function repositoryOf(root: string, rel: string): string {
  for (let directory = directoryOf(rel); ; directory = directoryOf(directory)) {
    if (existsSync(path.join(root, directory, ".git"))) return directory;
    if (!directory) return "";
  }
}

/** Project files (relative to `root`) in `rel`'s repository that name `name` in JavaScript, TypeScript or Python. */
async function filesNaming(root: string, repository: string, name: string): Promise<string[]> {
  const listed = await git(path.join(root, repository), ["grep", "-l", "-w", "-F", "--untracked", "-e", name, "--", ":(exclude,glob)**/node_modules/**", ":(exclude,glob)**/dist/**", ":(exclude).graphward"]);
  return (listed ?? "").split("\n").filter(file => file && languageOf(file)).map(file => path.posix.join(repository, file));
}

/** Files that pass `rel`'s exports on (`export * from`, an `__init__.py`), so importing them reaches the same function. */
async function barrelsOf(root: string, rel: string, graph: GraphLike | undefined, language: Language): Promise<string[]> {
  if (!graph) return [];
  const pathOf = new Map(graph.nodes.filter(node => node.path).map(node => [node.id, node.path!]));
  const own = new Set(graph.nodes.filter(node => node.path === rel).map(node => node.id));
  const importers = new Set(graph.edges.filter(edge => (edge.relation === "imports" || edge.relation === "re_exports") && own.has(edge.to)).map(edge => pathOf.get(edge.from)).filter((file): file is string => !!file && file !== rel && languageOf(file) === language));
  if (language === "py") return [...importers].filter(file => /(?:^|\/)__init__\.py$/.test(file));
  const barrels: string[] = [];
  for (const file of [...importers].slice(0, 300)) {
    const text = await readFile(path.join(root, file), "utf8").catch(() => "");
    for (const match of text.matchAll(/(?<![\w$.])export\s*(?:\*|\{[^}]*\})\s*from\s*["']([^"'\n]+)["']/g)) if (importsModule(file, match[1], rel, language)) { barrels.push(file); break; }
  }
  return barrels;
}

/**
 * A note listing call sites that no longer fit an edited file's functions, or undefined when every
 * caller still fits (or the file is new, untracked or not JavaScript/TypeScript/Python).
 */
export async function staleCallSites(root: string, rel: string, graph?: GraphLike): Promise<string | undefined> {
  const language = languageOf(rel);
  if (!language) return undefined;
  const repository = repositoryOf(root, rel);
  const before = await git(path.join(root, repository), ["show", `HEAD:${repository ? rel.slice(repository.length + 1) : rel}`]);
  if (before === undefined) return undefined;
  const after = await readFile(path.join(root, rel), "utf8").catch(() => undefined);
  if (after === undefined) return undefined;
  const old = signatures(before, language);
  const now = signatures(after, language);
  const findings: string[] = [];
  let modules: string[] | undefined;
  for (const [name, was] of old) {
    const is = now.get(name);
    if (is && is.required === was.required && is.total === was.total) continue;
    if (!is && !was.exported) continue; // a private helper removed with its only callers
    const sites: string[] = [];
    modules ??= [rel, ...await barrelsOf(root, rel, graph, language)];
    const isDefault = language === "js" && new RegExp(`export\\s+default\\s+(?:async\\s+)?(?:function\\s*\\*?\\s*)?${escaped(name)}(?![\\w$])`).test(codeOnly(before, language));
    for (const file of new Set([rel, ...await filesNaming(root, repository, name)])) {
      const fileLanguage = languageOf(file)!;
      if (fileLanguage !== language) continue;
      if (file === rel) {
        for (const call of is ? callsOf(after, name, language, "bare") : []) {
          if (call.line !== is!.line && call.args !== undefined && (call.args < is!.required || call.args > is!.total)) sites.push(`${file}:${call.line} (${call.args} argument${call.args === 1 ? "" : "s"})`);
        }
        continue;
      }
      const text = await readFile(path.join(root, file), "utf8").catch(() => "");
      const bound = bindingsOf(text, file, name, modules, language, isDefault);
      const calls = [...bound.names.flatMap(local => callsOf(text, local, language, "bare")), ...bound.objects.length ? callsOf(text, name, language, bound.objects) : [],
        ...language === "js" ? callsOf(inlineModules(text, file, modules), name, language, [INLINE]) : []];
      for (const call of calls) {
        if (!is) sites.push(`${file}:${call.line}`);
        else if (call.args !== undefined && (call.args < is.required || call.args > is.total)) sites.push(`${file}:${call.line} (${call.args} argument${call.args === 1 ? "" : "s"})`);
      }
      if (!is && !calls.length && bound.names.length && bound.line) sites.push(`${file}:${bound.line} (imported)`);
    }
    if (!sites.length) continue;
    const range = (sig: Signature) => sig.total === Infinity ? `${sig.required}+` : sig.required === sig.total ? `${sig.total}` : `${sig.required}–${sig.total}`;
    const what = is ? `\`${name}\` now takes ${range(is)} argument(s) (was ${range(was)})` : `\`${name}\` is no longer defined in ${rel}`;
    findings.push(`${what}; not updated: ${sites.slice(0, 6).join(", ")}${sites.length > 6 ? ` (+${sites.length - 6} more)` : ""}.`);
  }
  if (!findings.length) return undefined;
  return `GraphWard (${rel}): callers this edit has not updated yet. ${findings.slice(0, 4).join(" ")} Update them or keep the old form working before you finish.`;
}

/** For the pre-edit note: functions in `rel` that other files call, with how many call sites. */
export function calledFunctions(graph: GraphLike, rel: string): Array<{ name: string; sites: number; files: number }> {
  const symbols = new Map(graph.nodes.filter(node => node.kind === "symbol" && node.metadata?.sourcePath === rel).map(node => [node.id, node.label ?? ""]));
  const counts = new Map<string, { sites: number; files: Set<string> }>();
  for (const edge of graph.edges) {
    if (edge.relation !== "calls" || !symbols.has(edge.to)) continue;
    const outside = (edge.evidence ?? []).map(item => item.replace(/:\d+$/, "")).filter(file => file !== rel);
    if (!outside.length) continue;
    const entry = counts.get(edge.to) ?? { sites: 0, files: new Set<string>() };
    entry.sites += outside.length;
    for (const file of outside) entry.files.add(file);
    counts.set(edge.to, entry);
  }
  return [...counts].map(([id, entry]) => ({ name: symbols.get(id)!, sites: entry.sites, files: entry.files.size })).sort((a, b) => b.sites - a.sites || a.name.localeCompare(b.name));
}
