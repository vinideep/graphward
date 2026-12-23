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
 * resolve), and a call with a spread argument is never judged.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
type Language = "js" | "py";
export interface Signature { name: string; required: number; total: number; line: number; exported: boolean }

const languageOf = (file: string): Language | undefined => /\.(?:[cm]?[jt]sx?)$/.test(file) ? "js" : /\.py$/.test(file) ? "py" : undefined;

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

/** Calls of `name` in `source`, with their argument count (undefined when a spread makes it unknown). */
export function callsOf(source: string, name: string, language: Language): Array<{ line: number; args: number | undefined }> {
  const calls: Array<{ line: number; args: number | undefined }> = [];
  const escaped = name.replace(/\$/g, "\\$");
  const pattern = new RegExp(`(?<![\\w$])(?:[A-Za-z_$][\\w$]*\\.)?${escaped}\\s*(?:<[^()]*?>)?\\s*\\(`, "g");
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

interface GraphLike { nodes: Array<{ id: string; kind?: string; label?: string; metadata?: { sourcePath?: string; line?: number } }>; edges: Array<{ from: string; to: string; relation: string; evidence?: string[] }> }

/** Files that call or import `name` from `rel`: the graph's call evidence plus files that name both. */
async function callerFiles(root: string, rel: string, name: string, graph: GraphLike | undefined): Promise<string[]> {
  const files = new Set<string>([rel]);
  if (graph) {
    const ids = new Set(graph.nodes.filter(node => node.kind === "symbol" && node.label === name && node.metadata?.sourcePath === rel).map(node => node.id));
    for (const edge of graph.edges) if (edge.relation === "calls" && ids.has(edge.to)) for (const item of edge.evidence ?? []) files.add(item.replace(/:\d+$/, ""));
  }
  const stem = path.basename(rel).replace(/\.[^.]+$/, "");
  const listed = await git(root, ["grep", "-l", "-w", "-e", name, "--", ":(exclude)node_modules", ":(exclude)dist", ":(exclude).graphward"]);
  for (const file of (listed ?? "").split("\n").filter(Boolean)) {
    if (!languageOf(file)) continue;
    // Another file counts only when it also names the module (an import or require of it).
    const text = await readFile(path.join(root, file), "utf8").catch(() => "");
    if (new RegExp(`(?:from|import|require)\\s*\\(?\\s*['"\`][^'"\`]*\\b${stem.replace(/[.$]/g, "\\$&")}(?:\\.[a-z]+)?['"\`]|(?:from|import)\\s+[\\w.]*\\b${stem}\\b`).test(text)) files.add(file);
  }
  return [...files].filter(file => languageOf(file));
}

/**
 * A note listing call sites that no longer fit an edited file's functions, or undefined when every
 * caller still fits (or the file is new, untracked or not JavaScript/TypeScript/Python).
 */
export async function staleCallSites(root: string, rel: string, graph?: GraphLike): Promise<string | undefined> {
  const language = languageOf(rel);
  if (!language) return undefined;
  const before = await git(root, ["show", `HEAD:${rel}`]);
  if (before === undefined) return undefined;
  const after = await readFile(path.join(root, rel), "utf8").catch(() => undefined);
  if (after === undefined) return undefined;
  const old = signatures(before, language);
  const now = signatures(after, language);
  const findings: string[] = [];
  for (const [name, was] of old) {
    const is = now.get(name);
    if (is && is.required === was.required && is.total === was.total) continue;
    if (!is && !was.exported) continue; // a private helper removed with its only callers
    const sites: string[] = [];
    for (const file of await callerFiles(root, rel, name, graph)) {
      const text = file === rel ? after : await readFile(path.join(root, file), "utf8").catch(() => "");
      const fileLanguage = languageOf(file)!;
      for (const call of callsOf(text, name, fileLanguage)) {
        if (file === rel && is && call.line === is.line) continue;
        if (!is) { if (file !== rel) sites.push(`${file}:${call.line}`); continue; }
        if (call.args === undefined) continue;
        if (call.args < is.required || call.args > is.total) sites.push(`${file}:${call.line} (${call.args} argument${call.args === 1 ? "" : "s"})`);
      }
      if (!is && file !== rel && !callsOf(text, name, fileLanguage).length && new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(text)) {
        const line = text.split("\n").findIndex(item => new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(item));
        sites.push(`${file}:${line + 1} (imported or referenced)`);
      }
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
