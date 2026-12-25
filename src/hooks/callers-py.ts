/**
 * What a Python module offers and who calls it, read from the text without a parser: strings and
 * comments are blanked first, only plain top-level functions are judged, and a file that binds a
 * function's name a second time is left out, because the text does not say which one a call means.
 */
import path from "node:path";
import type { Signature } from "./signature-guard.js";

export interface PySignature extends Signature { positional: Array<{ name: string; required: boolean }>; keywordOnly: Array<{ name: string; required: boolean }>; anyPositional: boolean; anyKeyword: boolean }
export interface PyCall { line: number; positional: number; keywords: string[]; /** `*args` or `**kwargs`: not judged. */ open: boolean }

const escaped = (name: string) => name.replace(/[$]/g, "\\$&");

const STRINGS = /#[^\n]*|("""|''')(?:\\[\s\S]|(?!\1)[\s\S])*(?:\1|$)|"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?/g;

/** The source with comments blanked and strings emptied, at the same length and with the same lines. */
export function pythonCode(source: string): string {
  const parts: string[] = [];
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  let from = 0;
  for (const match of source.matchAll(STRINGS)) {
    parts.push(source.slice(from, match.index));
    const text = match[0];
    parts.push(text[0] === "#" ? blank(text) : text.length < 2 ? " " : `"${blank(text.slice(1, -1))}"`);
    from = match.index! + text.length;
  }
  parts.push(source.slice(from));
  return parts.join("");
}

/** Whether a string or a bracket is still open at the end: an edit is half done. */
export function pythonBroken(source: string): boolean {
  for (const [text] of source.matchAll(STRINGS)) if (/^(?:"""|\'\'\')/.test(text) && (text.length < 6 || !text.endsWith(text.slice(0, 3)))) return true;
  const open: string[] = [];
  for (const [char] of pythonCode(source).matchAll(/[()[\]{}]/g)) {
    if ("([{".includes(char)) open.push(char);
    else if (")]}".indexOf(char) !== "([{".indexOf(open.pop() ?? "?")) return true;
  }
  return open.length > 0;
}

/** Line numbers by position, without counting from the start each time. */
export function lineIndex(text: string): (position: number) => number {
  const starts = [0];
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
  return position => {
    let low = 0, high = starts.length - 1;
    while (low < high) { const middle = (low + high + 1) >> 1; if (starts[middle] <= position) low = middle; else high = middle - 1; }
    return low + 1;
  };
}

/** The items between the bracket at `open` and the one that closes it, split at the commas in between. */
function itemsAt(code: string, open: number): string[] | undefined {
  const items: string[] = [];
  let depth = 0, start = open + 1, lambda = 0;
  for (let index = open; index < code.length; index++) {
    const char = code[index];
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) { if (--depth === 0) { items.push(code.slice(start, index)); return items.map(item => item.trim()).filter((item, at) => item || at < items.length - 1); } }
    else if (depth !== 1) continue;
    else if (char === "l" && /^lambda\b/.test(code.slice(index, index + 7)) && !/[\w.]/.test(code[index - 1])) lambda++;
    else if (char === ":" && lambda) lambda--;
    else if (char === "," && !lambda) { items.push(code.slice(start, index)); start = index + 1; }
  }
  return undefined;
}
const NEUTRAL_DECORATOR = /^@(?:staticmethod|(?:functools\.)?(?:lru_cache|cache|wraps)|(?:contextlib\.)?(?:async)?contextmanager|(?:typing\.)?(?:override|final|no_type_check))\b/;

/** Top-level functions whose parameters say how they may be called. */
export function pythonFunctions(code: string): Map<string, PySignature> {
  const found = new Map<string, PySignature>(), seen = new Set<string>(), lineAt = lineIndex(code), lines = code.split("\n");
  for (const match of code.matchAll(/^([ \t]*)(?:async[ \t]+)?(?:def|class)[ \t]+(\w+)/gm)) {
    const name = match[2];
    // Overloads, a fallback under `try`, or a helper of the same name: which one a caller gets is not in the text.
    if (seen.has(name)) { if (!match[1]) found.delete(name); continue; }
    if (match[1]) continue;
    seen.add(name);
    const open = /^\s*(?:\[[^\]]*\]\s*)?\(/.exec(code.slice(match.index! + match[0].length, match.index! + match[0].length + 400));
    const items = open && !/class/.test(match[0].slice(0, 6)) ? itemsAt(code, match.index! + match[0].length + open[0].length - 1) : undefined;
    if (!items) continue;
    const line = lineAt(match.index!);
    let plain = true;
    for (let above = line - 2; above >= 0 && /\S/.test(lines[above]) && !/^(?:def|class|async|import|from|\w+\s*=)/.test(lines[above]); above--) if (lines[above].startsWith("@") && !NEUTRAL_DECORATOR.test(lines[above])) plain = false;
    if (!plain) continue;
    const signature: PySignature = { name, required: 0, total: 0, line, exported: !name.startsWith("_"), positional: [], keywordOnly: [], anyPositional: false, anyKeyword: false };
    let afterStar = false;
    items.forEach((item, index) => {
      if (item === "/" || !item) return;
      if (item.startsWith("**")) { signature.anyKeyword = true; return; }
      if (item.startsWith("*")) { afterStar = true; if (item !== "*") signature.anyPositional = true; return; }
      const parameter = { name: /^\w+/.exec(item)?.[0] ?? "", required: !/=/.test(item) };
      if (!index && /^(?:self|cls)$/.test(parameter.name)) return;
      (afterStar ? signature.keywordOnly : signature.positional).push(parameter);
    });
    const all = [...signature.positional, ...signature.keywordOnly];
    signature.required = all.filter(parameter => parameter.required).length;
    signature.total = signature.anyPositional || signature.anyKeyword ? Infinity : all.length;
    found.set(name, signature);
  }
  // `price = cached(price)` below the definition: callers get something else.
  for (const name of [...found.keys()]) if (new RegExp(`^${escaped(name)}[ \\t]*(?::[^=\\n]+)?=(?!=)`, "m").test(code)) found.delete(name);
  return found;
}

/** Whether `code` still gives the module something called `name`, in any way. */
/** `(price, tax) = load()`, also over several lines. */
const inTargetList = (code: string, word: string) => new RegExp(`^[ \\t]*[(\\[](?:[^()\\[\\]=]*[^\\w.()\\[\\]=])?${word}\\b[^()\\[\\]=]*[)\\]][ \\t]*=(?!=)`, "m").test(code);

export function pythonProvides(code: string, name: string): boolean {
  const word = escaped(name);
  if (inTargetList(code, word)) return true;
  return new RegExp(`(?:def|class)[ \\t]+${word}\\b|\\bimport[ \\t]*\\([^)]*\\b${word}\\b|\\bimport\\b[^\\n(]*\\b${word}\\b|\\bimport[ \\t]+\\*|^[^\\n=(#]*(?<![\\w.])${word}\\b[^\\n=(]*=(?!=)|\\b(?:as|for|global)[ \\t]+${word}\\b|\\bglobals\\(|\\bdef[ \\t]+__getattr__\\b|\\bsetattr\\(`, "m").test(code);
}

export function fitsPython(signature: PySignature, call: PyCall): boolean {
  if (call.open) return true;
  if (call.positional > signature.positional.length && !signature.anyPositional) return false;
  if (signature.positional.some((parameter, index) => parameter.required && index >= call.positional && !call.keywords.includes(parameter.name))) return false;
  if (signature.keywordOnly.some(parameter => parameter.required && !call.keywords.includes(parameter.name))) return false;
  return signature.anyKeyword || call.keywords.every(keyword => [...signature.positional, ...signature.keywordOnly].some(parameter => parameter.name === keyword));
}

/** Calls of `name`, or of `object.name` for one of `objects`. */
export function pythonCalls(code: string, names: string[], objects: string[], member: string, lineAt = lineIndex(code)): PyCall[] {
  const callees = [...names.map(escaped), ...objects.map(object => `${object.split(".").join("\\s*\\.\\s*")}\\s*\\.\\s*${escaped(member)}`)];
  if (!callees.length) return [];
  const calls: PyCall[] = [];
  for (const match of code.matchAll(new RegExp(`(?<![\\w.])(?:${callees.join("|")})[ \\t]*\\(`, "g"))) {
    if (/(?:\bdef|\bclass)[ \t]+$/.test(code.slice(Math.max(0, match.index! - 12), match.index!))) continue;
    const items = itemsAt(code, match.index! + match[0].length - 1);
    if (!items) continue;
    const keywords = items.map(item => /^(\w+)\s*=(?!=)/.exec(item)?.[1]).filter((keyword): keyword is string => !!keyword);
    calls.push({ line: lineAt(match.index!), positional: items.length - keywords.length, keywords, open: items.some(item => item.startsWith("*")) });
  }
  return calls;
}

/** The code with everything inside brackets blanked: there, `total=1` names an argument. */
function outsideBrackets(code: string): string {
  if (lastOutside?.code === code) return lastOutside.outside;
  const parts: string[] = [];
  let depth = 0, from = 0;
  for (const match of code.matchAll(/[()[\]{}]/g)) {
    const at = match.index!;
    if ("([{".includes(match[0])) { if (!depth++) { parts.push(code.slice(from, at + 1)); from = at + 1; } }
    else if (depth && !--depth) { parts.push(code.slice(from, at).replace(/[^\n]/g, " ")); from = at; }
  }
  parts.push(depth ? code.slice(from).replace(/[^\n]/g, " ") : code.slice(from));
  lastOutside = { code, outside: parts.join("") };
  return lastOutside.outside;
}
let lastOutside: { code: string; outside: string } | undefined;

/** Whether `code` binds `name` other than by importing it: a parameter, a variable, a function. */
export function bindsAgain(code: string, name: string): boolean {
  const word = escaped(name);
  if (inTargetList(code, word)) return true;
  if (new RegExp(`(?:def|class)[ \\t]+${word}\\b|\\bfor[ \\t(]+(?:\\w+[ \\t]*,[ \\t(]*)*${word}\\b|\\b(?:with|except)\\b[^\\n]*\\bas[ \\t(]+${word}\\b|\\b${word}[ \\t]*:=`).test(code)) return true;
  if (new RegExp(`^[ \\t]*${word}[ \\t]*(?::[^=\\n]+)?=(?!=)|^[ \\t]*(?:[\\w.]+[ \\t]*,[ \\t]*)+${word}\\b[^\\n=(]*=(?!=)|^[ \\t]*${word}[ \\t]*,[^\\n=(]*=(?!=)`, "m").test(outsideBrackets(code))) return true;
  for (const match of code.matchAll(/\bdef[ \t]+\w+\s*(?:\[[^\]]*\]\s*)?\(/g)) if (itemsAt(code, match.index! + match[0].length - 1)?.some(item => new RegExp(`^\\*{0,2}${word}\\b`).test(item))) return true;
  for (const match of code.matchAll(/\blambda\b([^:\n]*):/g)) if (new RegExp(`(?<![\\w.=])${word}\\b`).test(match[1])) return true;
  return false;
}

const STANDARD = new Set("abc argparse array ast asyncio base64 bisect builtins calendar cmath cmd code codecs collections colorsys concurrent configparser contextlib copy csv ctypes curses dataclasses datetime decimal difflib dis email enum errno fractions functools gc getopt getpass glob graphlib gzip hashlib heapq hmac html http imaplib importlib inspect io ipaddress itertools json keyword linecache locale logging lzma mailbox math mimetypes multiprocessing numbers operator os pathlib pickle pkgutil platform plistlib pprint profile queue random re readline resource sched secrets select selectors shelve shlex shutil signal site smtplib socket sqlite3 ssl stat statistics string struct subprocess symtable sys sysconfig tarfile tempfile test textwrap threading time timeit token tokenize tomllib trace traceback types typing unicodedata unittest urllib uuid venv warnings wave weakref webbrowser xml zipfile zlib zoneinfo".split(" "));

const directoryOf = (file: string) => { const directory = path.posix.dirname(file); return directory === "." ? "" : directory; };
const within = (file: string, directory: string) => !directory || file.startsWith(`${directory}/`);
/** What an import names: `lib/__init__.py` is the folder. */
const moduleOf = (file: string) => file.replace(/\.py$/, "").replace(/(?:^|\/)__init__$/, "");

/** Whether `specifier`, as written in `file`, means the module `target`. */
export function importsPython(file: string, specifier: string, target: string, exists: (file: string) => boolean): boolean {
  const wanted = moduleOf(target);
  const dots = /^\.*/.exec(specifier)![0].length;
  const parts = specifier.slice(dots).split(".").filter(Boolean).join("/");
  if (dots) {
    let base = directoryOf(file);
    for (let up = 1; up < dots; up++) base = directoryOf(base);
    return path.posix.join(base, parts).replace(/^\.$/, "") === wanted;
  }
  if (!parts || (wanted !== parts && !wanted.endsWith(`/${parts}`))) return false;
  // A module inside a package is imported with the package's name: plain `json` is never app/json.py.
  let top = directoryOf(wanted);
  while (top && exists(path.posix.join(top, "__init__.py"))) top = directoryOf(top);
  if (parts.length < wanted.length - (top ? top.length + 1 : 0)) return false;
  if (STANDARD.has(parts.split("/")[0]) && directoryOf(file) !== directoryOf(wanted)) return false;
  // `import utils` means the utils next to the caller or above it, not one in some other package.
  const base = wanted.slice(0, wanted.length - parts.length).replace(/\/$/, "");
  return within(file, base) || (/(?:^|\/)(?:src|lib)$/.test(base) && within(file, directoryOf(base)));
}

/** The names and module objects through which `code` reaches `name` of a module `means` accepts, and the line of the import. */
export function pythonBindings(code: string, name: string, means: (specifier: string) => boolean, lineAt = lineIndex(code)): { names: string[]; objects: string[]; line?: number } {
  const names = new Set<string>(), objects = new Set<string>();
  let line: number | undefined;
  for (const match of code.matchAll(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]*(\([^)]*\)|[^\n;]+)/gm)) {
    const start = match.index! + match[0].length - match[2].length;
    const direct = means(match[1]);
    let offset = 0;
    for (const item of match[2].replace(/[()]/g, " ").split(",")) {
      const [original, alias] = item.trim().split(/\s+as\s+/);
      if (direct && original === name) { names.add(alias || name); line ??= lineAt(start + offset + item.search(/\S/)); }
      if (direct && original === "*") names.add(name);
      // `from app import prices` binds the module itself.
      if (/^\w+$/.test(original ?? "") && means(match[1].endsWith(".") ? `${match[1]}${original}` : `${match[1]}.${original}`)) objects.add(alias || original);
      offset += item.length + 1;
    }
  }
  for (const match of code.matchAll(/^[ \t]*import[ \t]+([^\n;]+)/gm)) for (const item of match[1].split(",")) {
    const [module, alias] = item.trim().split(/\s+as\s+/);
    if (/^[\w.]+$/.test(module) && means(module)) objects.add(alias || module);
  }
  return { names: [...names], objects: [...objects], line };
}
