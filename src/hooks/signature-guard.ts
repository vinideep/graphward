/**
 * Call sites an edit left behind (TKT-037). When an edit removes or renames a function, or changes
 * how many arguments it takes, the callers that were not updated are listed with file:line right
 * after the edit. A compiler would catch some of these at build time; in JavaScript and Python
 * nothing does: a dropped parameter is silently ignored, and a missing argument becomes
 * `undefined` or a runtime TypeError. Language servers can list references, but only when the
 * agent asks; this is pushed at the moment it matters.
 *
 * A false entry sends the agent to change correct code, so whatever the text leaves open is not
 * reported: only top-level functions are compared, against the file at HEAD, and a call is listed
 * only when it reaches this very function through its imports, fitted it before and no longer does.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isBuiltin } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
type Language = "js" | "py";
export interface Signature { name: string; required: number; total: number; line: number; exported: boolean; /** Required by the declaration alone, where the body copes with fewer (plain JavaScript). */ declared?: number }
export interface StaleCalls { name: string; change: string; sites: string[] }

const languageOf = (file: string): Language | undefined => /\.d\.[cm]?ts$/.test(file) ? undefined : /\.(?:[cm]?[jt]sx?)$/.test(file) ? "js" : /\.py$/.test(file) ? "py" : undefined;
/** Generated or minified code: nobody edits its callers. */
const isGenerated = (file: string) => /(?:^|\/)(?:dist|build|out|coverage|node_modules|\.next|\.nuxt|vendor)\/|\.min\.[cm]?js$|\.bundle\.js$/.test(file);
const EXTENSIONS = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
const MAX_SOURCE = 600_000;
/** The post-edit hook waits for this, however many files a command changed; what was found by then is still true. */
const TIME_LIMIT_MS = 2_500;
/** Names a page, a runtime or a test runner provides: without a definition of their own, calls reach those. */
const PROVIDED = new Set("alert atob blur btoa cancelAnimationFrame close confirm focus getComputedStyle getSelection matchMedia open postMessage print prompt requestAnimationFrame requestIdleCallback scroll scrollBy scrollTo stop $ jQuery h define require importScripts describe context suite it test expect assert before after beforeAll afterAll beforeEach afterEach".split(" "));
const PYTHON_BUILTINS = new Set("abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex copyright credits delattr dict dir display divmod enumerate eval exec exit filter float format frozenset getattr globals hasattr hash help hex id input int isinstance issubclass iter len license list locals map max memoryview min next object oct open ord pow print property quit range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip".split(" "));

async function git(root: string, args: string[]): Promise<string | undefined> {
  try { return (await run("git", args, { cwd: root, maxBuffer: 32 * 1024 * 1024 })).stdout; } catch { return undefined; }
}

interface GraphLike { nodes: Array<{ id: string; kind?: string; label?: string; path?: string; metadata?: { sourcePath?: string; line?: number } }>; edges: Array<{ from: string; to: string; relation: string; evidence?: string[] }> }

const directoryOf = (file: string) => { const directory = path.posix.dirname(file); return directory === "." ? "" : directory; };
const withoutExtension = (file: string) => file.replace(/\.[cm]?[jt]sx?$/, "");
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const range = (signature: Signature) => signature.total === Infinity ? `${signature.required}+` : signature.required === signature.total ? `${signature.total}` : `${signature.required}–${signature.total}`;

/** The Git repository that holds `rel`: the project itself, or one of several inside its folder. */
function repositoryOf(root: string, rel: string): string {
  for (let directory = directoryOf(rel); directory; directory = directoryOf(directory)) if (existsSync(path.join(root, directory, ".git"))) return directory;
  return "";
}

/** Project files (relative to `root`) in `rel`'s repository that contain one of `words`. */
async function filesNaming(root: string, repository: string, words: string[], language: Language): Promise<string[]> {
  const listed = await git(path.join(root, repository), ["grep", "-l", "-z", "-w", "-F", "--untracked", ...words.flatMap(word => ["-e", word]), "--", ":(exclude,glob)**/node_modules/**", ":(exclude).graphward"]);
  return (listed ?? "").split("\0").filter(file => file && languageOf(file) === language).map(file => path.posix.join(repository, file)).filter(file => !isGenerated(file));
}

/** Which project files import which, as the code graph resolved it (path aliases and workspace packages included). */
function importsIn(graph: GraphLike | undefined): { targets: Map<string, Set<string>>; importers: Map<string, Set<string>> } {
  const pathOf = new Map((graph?.nodes ?? []).filter(node => node.kind === "module" && node.path).map(node => [node.id, node.path!]));
  const targets = new Map<string, Set<string>>(), importers = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, key: string, value: string) => { const set = map.get(key); if (set) set.add(value); else map.set(key, new Set([value])); };
  for (const edge of graph?.edges ?? []) {
    if (edge.relation !== "imports" && edge.relation !== "re_exports") continue;
    const from = pathOf.get(edge.from), to = pathOf.get(edge.to);
    if (from && to && from !== to) { add(targets, from, to); add(importers, to, from); }
  }
  return { targets, importers };
}

/**
 * Notes listing the call sites that no longer fit the functions of the edited files, by file; none
 * where every caller still fits. A command that changed many files gets a few sites for each. `key`
 * stands for the whole finding, however much of it is shown.
 */
export async function staleCallNotes(root: string, files: string[], graph?: GraphLike): Promise<Map<string, { text: string; key: string }>> {
  const stale = [...await staleCallsIn(root, files, graph, TIME_LIMIT_MS)].filter(([, findings]) => findings.length);
  const shown = stale.length > 2 ? 2 : 6, changes = stale.length > 2 ? 2 : 4;
  return new Map(stale.map(([rel, findings]) => {
    const text = findings.slice(0, changes).map(({ change, sites }) => `${change}; not updated: ${sites.slice(0, shown).join(", ")}${sites.length > shown ? ` (+${sites.length - shown} more)` : ""}.`);
    const more = findings.length > changes ? ` (+${findings.length - changes} more changed functions)` : "";
    return [rel, { key: createHash("sha256").update(JSON.stringify(findings)).digest("hex").slice(0, 16), text: `GraphWard (${rel}): callers this edit has not updated yet. ${text.join(" ")}${more} Update them or keep the old form working before you finish.` }];
  }));
}
/** The same for one file as data, with every site. Empty when the file is new, untracked, generated or in another language. */
export async function staleCalls(root: string, rel: string, graph?: GraphLike, limit = TIME_LIMIT_MS): Promise<StaleCalls[]> {
  return (await staleCallsIn(root, [rel], graph, limit)).get(rel) ?? [];
}

interface Edited { rel: string; before: string; after: string }
interface Project { root: string; repository: string; graph: ReturnType<typeof importsIn>; deadline: number }

async function staleCallsIn(root: string, files: string[], graph: GraphLike | undefined, limit: number): Promise<Map<string, StaleCalls[]>> {
  const deadline = Date.now() + limit, found = new Map<string, StaleCalls[]>();
  const groups = new Map<string, { repository: string; language: Language; edited: Edited[] }>();
  await Promise.all([...new Set(files)].map(async rel => {
    const language = languageOf(rel);
    if (!language || isGenerated(rel)) return;
    const repository = repositoryOf(root, rel);
    const after = await readFile(path.join(root, rel), "utf8").catch(() => undefined);
    if (after === undefined || after.length > MAX_SOURCE) return;
    const before = await git(path.join(root, repository), ["show", `HEAD:./${repository ? rel.slice(repository.length + 1) : rel}`]);
    if (before === undefined || before === after || before.length > MAX_SOURCE) return;
    const key = `${language}:${repository}`, group = groups.get(key) ?? { repository, language, edited: [] };
    group.edited.push({ rel, before, after });
    groups.set(key, group);
  }));
  const imports = groups.size ? importsIn(graph) : undefined;
  for (const { repository, language, edited } of groups.values()) {
    const project = { root, repository, graph: imports!, deadline };
    for (const [rel, findings] of await (language === "js" ? jsCallers : pythonCallers)(project, edited)) found.set(rel, findings);
  }
  return found;
}

async function jsCallers({ root, repository, graph, deadline }: Project, edited: Edited[]): Promise<Map<string, StaleCalls[]>> {
  const { parseJs, readModule, findCalls, pathAliases, exportedFiles } = await import("./callers-js.js");
  type View = ReturnType<typeof readModule>;
  const texts = new Map<string, string | undefined>(edited.map(({ rel, after }) => [rel, after]));
  const textOf = async (file: string) => { if (!texts.has(file)) texts.set(file, await readFile(path.join(root, file), "utf8").catch(() => undefined)); const text = texts.get(file); return text !== undefined && text.length <= MAX_SOURCE ? text : undefined; };
  const sources = new Map<string, ReturnType<typeof parseJs>>();
  const sourceOf = async (file: string) => { if (!sources.has(file)) { const text = await textOf(file); if (text === undefined) return undefined; sources.set(file, parseJs(text, file)); } return sources.get(file); };
  const views = new Map<string, View | undefined>();
  const viewOf = async (file: string) => { if (!views.has(file)) { const source = await sourceOf(file); views.set(file, source && readModule(source)); } return views.get(file); };
  const existing = new Map<string, boolean>();
  const exists = (file: string) => { if (!existing.has(file)) existing.set(file, existsSync(path.join(root, file))); return existing.get(file)!; };

  const present = (base: string): string | undefined => {
    const plain = base.replace(/\/$/, ""), own = /\.[cm]?jsx?$/.test(plain);
    const names = [...own ? [plain.replace(/js(x?)$/, "ts$1"), plain.replace(/jsx?$/, "tsx")] : [], plain, ...EXTENSIONS.map(extension => `${plain}.${extension}`), ...EXTENSIONS.map(extension => path.posix.join(plain, `index.${extension}`))];
    return names.find(name => !name.startsWith("../") && languageOf(name) === "js" && exists(name));
  };
  const above = function* (file: string) { for (let directory = directoryOf(file); ; directory = directoryOf(directory)) { yield directory; if (!directory) return; } };
  type Manifest = { name?: string; exports?: unknown; source?: unknown; module?: unknown; main?: unknown };
  const manifests = new Map<string, Manifest | undefined>();
  const packageOf = (file: string): { directory: string; manifest: Manifest } | undefined => {
    for (const directory of above(file)) {
      const manifest = path.posix.join(directory, "package.json");
      if (!manifests.has(directory)) { let read: Manifest | undefined; if (exists(manifest)) { try { read = JSON.parse(readFileSync(path.join(root, manifest), "utf8")); } catch { /* being edited */ } read ??= {}; } manifests.set(directory, read); }
      if (manifests.get(directory)) return { directory, manifest: manifests.get(directory)! };
    }
    return undefined;
  };
  /** A name used without an import can still be right: a framework imports it, or it is declared as a global. */
  const providedElsewhere = (file: string, name: string, text: string): boolean => {
    const word = name.replace(/\$/g, "\\$");
    if (new RegExp(`/\\*\\s*(?:globals?|exported)\\b[^*]*\\b${word}\\b|\\b(?:globalThis|window|global|self)\\.${word}\\s*=(?!=)`).test(text)) return true;
    for (const directory of above(file)) {
      packageOf(posixJoin(directory, "x"));
      const { dependencies, devDependencies } = (manifests.get(directory) ?? {}) as { dependencies?: object; devDependencies?: object };
      if (Object.keys({ ...dependencies, ...devDependencies }).some(item => /^(?:nuxt|nuxt-nightly|nuxt3|@nuxt\/kit|nitro|nitropack|wxt|unplugin-auto-import|unimport)$/.test(item))) return true;
      for (const folder of ["", "src", "types", "@types", "typings"]) {
        const names = declarations.get(posixJoin(directory, folder)) ?? (() => { try { return readdirSync(path.join(root, directory, folder)).filter(item => item.endsWith(".d.ts")).slice(0, 50); } catch { return []; } })();
        declarations.set(posixJoin(directory, folder), names);
        for (const item of names) { try { if (new RegExp(`\\b(?:function|const|let|var|class)\\s+${word}\\b`).test(readFileSync(path.join(root, directory, folder, item), "utf8"))) return true; } catch { /* gone */ } }
      }
    }
    return false;
  };
  const posixJoin = path.posix.join, declarations = new Map<string, string[]>();
  const aliases = new Map<string, ReturnType<typeof pathAliases>>();
  const aliased = (file: string, specifier: string): string | undefined => {
    if (isBuiltin(specifier)) return undefined; // Node's own `events`, whatever `baseUrl` would find
    for (const directory of above(file)) {
      if (!aliases.has(directory)) aliases.set(directory, pathAliases(root, directory, exists));
      const paths = aliases.get(directory);
      if (!paths) continue;
      for (const { prefix, suffix, exact, targets } of paths) {
        if (exact ? specifier !== prefix : !specifier.startsWith(prefix) || !specifier.endsWith(suffix) || specifier.length < prefix.length + suffix.length) continue;
        const middle = specifier.slice(prefix.length, specifier.length - suffix.length);
        for (const target of targets) { const found = present(path.posix.normalize(target.replace("*", middle))); if (found) return found; }
      }
      return undefined;
    }
    // Aliases set by a framework or a bundler's configuration: `@/x` is by custom the app's own src/x, `$lib` SvelteKit's src/lib.
    const library = /^\$lib(?:\/(.+))?$/.exec(specifier);
    if (library) return present(path.posix.join(packageOf(file)?.directory ?? "", "src/lib", library[1] ?? ""));
    const custom = /^[@~]\/(.+)$/.exec(specifier)?.[1], home = packageOf(file)?.directory ?? "";
    return custom ? present(path.posix.join(home, "src", custom)) ?? present(path.posix.join(home, custom)) : undefined;
  };

  // Packages of this workspace that hold one of the modules in question, by name.
  const homes = new Map<string, { directory: string; manifest: Manifest }>();
  const packaged = (specifier: string): string | undefined => {
    const name = /^(?:@[^/]+\/)?[^/]+/.exec(specifier)?.[0], home = name === undefined ? undefined : homes.get(name);
    if (!home) return undefined;
    const { directory, manifest } = home, rest = specifier.slice(name!.length + 1);
    const named = [...exportedFiles(manifest.exports, rest ? `./${rest}` : "."), ...rest ? [] : [manifest.source, manifest.module, manifest.main].filter((file): file is string => typeof file === "string")];
    // What `exports` names is often built from the file of the same name in src.
    const files = [...named.flatMap(file => [file, file.replace(/^(?:\.\/)?(?:dist|build|lib|out)\/(?:(?:esm|cjs|es)\/)?/, "src/")]), ...rest ? [`src/${rest}`, rest, `lib/${rest}`] : ["src/index", "src/main", "index", "main", "lib/index", "lib/main"]];
    for (const file of files) { const found = present(path.posix.join(directory, file)); if (found && !isGenerated(found)) return found; }
    return undefined;
  };
  /** The project file that `specifier` means in `file`; undefined for a package or anything unknown. */
  const resolve = (file: string, specifier: string): string | undefined => {
    if (/^\.{1,2}(?:\/|$)/.test(specifier)) return present(path.posix.join(directoryOf(file), specifier));
    const found = aliased(file, specifier) ?? packaged(specifier);
    if (found) return found;
    // Anything else the code graph resolved; `utils` may match two targets, the nearer the top the better.
    const tail = withoutExtension(specifier).replace(/\/(?:index)?$/, "");
    return tail.includes("/") ? [...graph.targets.get(file) ?? []].filter(target => `/${withoutExtension(target).replace(/\/index$/, "")}`.endsWith(`/${tail}`)).sort((a, b) => a.length - b.length)[0] : undefined;
  };

  /** What `name` of `file` is now: a function, something that cannot be read, or gone. */
  const lookup = async (file: string, name: string, depth = 0): Promise<Signature | "unknown" | "gone"> => {
    const view = depth > 4 ? undefined : await viewOf(file);
    if (!view) return "unknown";
    const passed = view.passed.get(name);
    if (passed) { const target = resolve(file, passed.from); return target ? lookup(target, passed.name, depth + 1) : "unknown"; }
    if (view.exports.has(name)) { const local = view.exports.get(name); return (local !== undefined && view.functions.get(local)) || "unknown"; }
    if (view.open || (depth && view.errors)) return "unknown";
    if (name !== "default") for (const star of view.stars) {
      const target = resolve(file, star), found = target ? await lookup(target, name, depth + 1) : "unknown";
      if (found !== "gone") return found;
    }
    return "gone";
  };

  interface Change { id: string; label: string; was: Signature; is?: Signature; export?: string; local?: string; sites: string[]; imports: string[] }
  const judge = (change: Change, file: string, call: { line: number; args?: number }) => {
    if (!change.is) { change.sites.push(`${file}:${call.line}`); return; }
    const fits = (signature: Signature) => call.args! >= signature.required && call.args! <= signature.total;
    if (call.args !== undefined && fits(change.was) && !fits(change.is)) change.sites.push(`${file}:${call.line} (${plural(call.args, "argument")})`);
  };
  const declared = (signature: Signature) => signature.declared ?? signature.required;
  const differs = (was: Signature, is: Signature) => declared(is) !== declared(was) || is.total !== was.total;

  /** An edited module, what changed in it, and every module through which that can be reached, with the name there. */
  interface Module { rel: string; old: View; now: View; changes: Change[]; reach: Map<string, Map<string, string>> }
  const modules: Module[] = [], byId = new Map<string, Change>();
  const settle = (rel: string) => { const home = packageOf(rel); if (home?.manifest.name) homes.set(home.manifest.name, home); };
  for (const { rel } of edited) settle(rel);
  for (const { rel, before } of edited) {
    const old = readModule(parseJs(before, rel)), now = (await viewOf(rel))!;
    // Between two edits a bracket may be open: what follows would read as part of something else.
    if (now.errors > old.errors) continue;
    const changes: Change[] = [];
    const change = (kind: string, rest: Omit<Change, "id" | "sites" | "imports">) => { const made = { id: `${rel}:${kind}`, sites: [], imports: [], ...rest }; changes.push(made); byId.set(made.id, made); };
    for (const [name, local] of old.exports) {
      const was = local === undefined ? undefined : old.functions.get(local);
      if (!was) continue;
      const is = await lookup(rel, name);
      if (is === "unknown" || (is !== "gone" && !differs(was, is))) continue;
      change(`export:${name}`, { label: name !== "default" ? name : was.name !== "default" ? was.name : "the default export", was, is: is === "gone" ? undefined : is, export: name });
    }
    for (const [local, was] of old.functions) {
      const is = now.functions.get(local);
      // Gone, with calls in the file itself left behind. A name the runtime provides reaches that now.
      if (!is && (now.bound.has(local) || !now.module || /^(?:default$|exports\.)/.test(local) || local in globalThis || PROVIDED.has(local) || providedElsewhere(rel, local, await textOf(rel) ?? ""))) continue;
      if (is && !differs(was, is)) continue;
      const same = changes.find(item => is ? item.is === is : !item.is && item.label === local);
      if (same) same.local = local; else change(`local:${local}`, { label: was.name, was, is, local });
    }
    if (!changes.length) continue;
    const own = new Map(changes.filter(item => item.local).map(item => [item.local!, item.id]));
    if (own.size) for (const [id, calls] of findCalls((await sourceOf(rel))!, () => undefined, own).calls) for (const call of calls) judge(byId.get(id)!, rel, call);

    const reach = new Map([[rel, new Map(changes.filter(item => item.export).map(item => [item.export!, item.id]))]]);
    for (const queue = [rel]; queue.length && Date.now() < deadline;) {
      const file = queue.shift()!, offered = reach.get(file)!;
      for (const barrel of graph.importers.get(file) ?? []) {
        if (reach.has(barrel) || isGenerated(barrel) || languageOf(barrel) !== "js") continue;
        if (!/\bexport\b[^;]*\bfrom\b|\bexport\s*\{/.test(await textOf(barrel) ?? "")) continue;
        const view = await viewOf(barrel);
        if (!view) continue;
        const passes = new Map<string, string>();
        for (const [name, passed] of view.passed) if (offered.has(passed.name) && resolve(barrel, passed.from) === file) passes.set(name, offered.get(passed.name)!);
        const stars = view.stars.map(star => resolve(barrel, star));
        if (stars.includes(file)) for (const [name, id] of offered) {
          if (name === "default" || view.exports.has(name)) continue;
          let elsewhere = false; // moved to, or also defined in, another module the barrel passes on
          for (const star of stars) if (star !== file && (!star || await lookup(star, name) !== "gone")) elsewhere = true;
          if (!elsewhere) passes.set(name, id);
        }
        if (passes.size) { reach.set(barrel, passes); settle(barrel); queue.push(barrel); }
      }
    }
    modules.push({ rel, old, now, changes, reach });
  }

  // Each caller is read once, for all edited modules together.
  const stem = (file: string) => { const module = withoutExtension(file).replace(/\/index$/, ""); return module.slice(module.lastIndexOf("/") + 1); };
  const words = new Set(modules.flatMap(({ reach }) => [...reach].flatMap(([file, offered]) => [...offered.keys()].map(name => name === "default" ? stem(file) : name))));
  for (const file of words.size ? new Set(await filesNaming(root, repository, [...words], "js")) : []) {
    if (Date.now() > deadline) break;
    const text = await textOf(file);
    if (text === undefined || !/\b(?:import|require|from)\b/.test(text)) continue;
    const wanted = (specifier: string) => {
      const target = resolve(file, specifier), offering = target === undefined ? [] : modules.filter(({ rel, reach }) => rel !== file && reach.has(target));
      if (!offering.length) return undefined;
      return { names: new Map(offering.flatMap(({ reach }) => [...reach.get(target!)!])), commonJs: !!views.get(target!)?.commonJs || offering.some(({ rel, old }) => rel === target && old.commonJs) };
    };
    // Parsing is the slow part: only files that import one of these modules are parsed.
    if (![...text.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"'\n]+)["']/g)].some(match => wanted(match[1]))) continue;
    const { calls, imports } = findCalls((await sourceOf(file))!, wanted);
    if (!edited.some(({ rel }) => rel === file)) { sources.delete(file); texts.delete(file); }
    for (const [id, found] of calls) for (const call of found) judge(byId.get(id)!, file, call);
    for (const [id, line] of imports) if (!calls.has(id)) byId.get(id)!.imports.push(`${file}:${line} (imported)`);
  }

  return new Map(modules.map(({ rel, now, changes }) => {
    // Exported by name and as default, a function has two entries here: one finding, with the callers of both.
    const findings = new Map<string, StaleCalls>();
    for (const { label, was, is, sites, imports } of changes) {
      const text = is ? `\`${label}\` now takes ${range(is)} argument(s) (was ${range(was)})` : `\`${label}\` is no longer ${now.bound.has(was.name) ? "exported from" : "defined in"} ${rel}`;
      const finding = findings.get(text) ?? { name: label, change: text, sites: [] };
      finding.sites = [...new Set([...finding.sites, ...sites, ...is ? [] : imports])];
      findings.set(text, finding);
    }
    return [rel, [...findings.values()].filter(finding => finding.sites.length)];
  }));
}

async function pythonCallers(project: Project, edited: Edited[]): Promise<Map<string, StaleCalls[]>> {
  const python = await import("./callers-py.js"), read: PythonFiles = new Map(), found = new Map<string, StaleCalls[]>();
  // Between two edits a bracket or a docstring may be open: what follows would not be read as code.
  for (const file of edited) if (!python.pythonBroken(file.after) || python.pythonBroken(file.before)) found.set(file.rel, await pythonCallersOf(project, file, python, read));
  return found;
}
type PythonFiles = Map<string, { code: string; lineAt: (position: number) => number } | undefined>;

async function pythonCallersOf({ root, repository, graph, deadline }: Project, { rel, before, after }: Edited, python: typeof import("./callers-py.js"), codes: PythonFiles): Promise<StaleCalls[]> {
  const existing = new Map<string, boolean>();
  const exists = (file: string) => { if (!existing.has(file)) existing.set(file, existsSync(path.join(root, file))); return existing.get(file)!; };
  const code = python.pythonCode(after);
  const old = python.pythonFunctions(python.pythonCode(before)), now = python.pythonFunctions(code);
  const shape = ({ positional, keywordOnly, anyPositional, anyKeyword }: import("./callers-py.js").PySignature) => JSON.stringify([positional, keywordOnly, anyPositional, anyKeyword]);
  const changed = [...old.values()].map(was => ({ was, is: now.get(was.name) }))
    .filter(({ was, is }) => is ? shape(is) !== shape(was) : !python.pythonProvides(code, was.name));
  if (!changed.length) return [];

  codes.set(rel, { code, lineAt: python.lineIndex(code) });
  const read = async (file: string) => {
    if (!codes.has(file)) { const text = await readFile(path.join(root, file), "utf8").catch(() => undefined); const plain = text !== undefined && text.length <= MAX_SOURCE ? python.pythonCode(text) : undefined; codes.set(file, plain === undefined ? undefined : { code: plain, lineAt: python.lineIndex(plain) }); }
    return codes.get(file);
  };
  const files = await filesNaming(root, repository, changed.map(({ was }) => was.name), "py");
  const packages = [...new Set([...graph.importers.get(rel) ?? [], path.posix.join(directoryOf(rel), "__init__.py"), path.posix.join(directoryOf(directoryOf(rel)), "__init__.py")])].filter(file => file !== rel && /(?:^|\/)__init__\.py$/.test(file) && exists(file));

  const findings: StaleCalls[] = [];
  for (const { was, is } of changed) {
    // Where the function can be imported from: its module, and packages that pass it on under some name.
    const reach = [{ file: rel, name: was.name }];
    for (const file of packages) {
      const source = await read(file);
      if (!source) continue;
      for (const name of python.pythonBindings(source.code, was.name, specifier => python.importsPython(file, specifier, rel, exists), source.lineAt).names) if (!python.bindsAgain(source.code, name)) reach.push({ file, name });
    }
    const sites: string[] = [], imports: string[] = [];
    const same = is && is.required === was.required && is.total === was.total;
    for (const file of new Set([rel, ...files])) {
      if (Date.now() > deadline) break;
      const source = await read(file);
      if (!source) continue;
      const calls: import("./callers-py.js").PyCall[] = [];
      if (file === rel) {
        // Its own definition binds the name once; a second binding makes every call doubtful. Without one, a built-in may answer.
        if ((is || !PYTHON_BUILTINS.has(was.name)) && !python.bindsAgain(code.replace(new RegExp(`^((?:async[ \\t]+)?def[ \\t]+)${was.name}\\b`, "m"), "$1_"), was.name)) calls.push(...python.pythonCalls(code, [was.name], [], was.name, source.lineAt));
      } else for (const { file: target, name } of reach) {
        const bound = python.pythonBindings(source.code, name, specifier => python.importsPython(file, specifier, target, exists), source.lineAt);
        const usable = (local: string) => !python.bindsAgain(source.code, local.split(".")[0]);
        const local = bound.names.filter(usable), found = python.pythonCalls(source.code, local, bound.objects.filter(usable), name, source.lineAt);
        calls.push(...found);
        if (!found.length && local.length && bound.line) imports.push(`${file}:${bound.line} (imported)`);
      }
      const seen = new Set<string>();
      for (const call of calls) {
        const count = call.positional + call.keywords.length, wrong = call.keywords.find(keyword => is && !is.anyKeyword && ![...is.positional, ...is.keywordOnly].some(parameter => parameter.name === keyword));
        const site = !is ? `${file}:${call.line}` : `${file}:${call.line} (${same && wrong ? `passes ${wrong}=` : plural(count, "argument")})`;
        if (seen.has(site) || (is && (call.open || !python.fitsPython(was, call) || python.fitsPython(is, call)))) continue;
        seen.add(site);
        sites.push(site);
      }
    }
    if (!is) sites.push(...imports);
    const list = ({ positional, keywordOnly, anyPositional, anyKeyword }: import("./callers-py.js").PySignature) => `(${[...positional.map(item => item.name), ...anyPositional ? ["*args"] : keywordOnly.length ? ["*"] : [], ...keywordOnly.map(item => item.name), ...anyKeyword ? ["**kwargs"] : []].join(", ")})`;
    if (sites.length) findings.push({ name: was.name, sites, change: !is ? `\`${was.name}\` is no longer defined in ${rel}` : same ? `\`${was.name}\` now takes ${list(is)} (was ${list(was)})` : `\`${was.name}\` now takes ${range(is)} argument(s) (was ${range(was)})` });
  }
  return findings;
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
