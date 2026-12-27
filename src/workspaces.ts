/**
 * The packages inside one project: folders below the root with a manifest of their own, declared as
 * a workspace or not. The code graph uses them to follow an import from one package into another,
 * and the checks to run a package's tests where they live.
 */
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";

export interface PackageManifest {
  name?: string; exports?: unknown; source?: unknown; module?: unknown; main?: unknown;
  scripts?: Record<string, string>; dependencies?: object; devDependencies?: object; peerDependencies?: object;
}
export interface ProjectPackage {
  /** Project-relative directory, with "/". */
  dir: string;
  /** Its package.json, when it has a readable one. */
  manifest?: PackageManifest;
  /** Manifests and settings of other languages found there. */
  markers: string[];
}

const MARKERS = new Set(["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "pytest.ini", "tox.ini", "Cargo.toml", "go.mod", "Gemfile"]);
/** Sample projects and copies of other people's code: neither imported nor tested as part of this one. */
const NOT_PACKAGES = new Set(["node_modules", "vendor", "third_party", "dist", "build", "out", "target", "coverage", "venv", "site-packages", "__pycache__", "test", "tests", "__tests__", "testdata", "fixtures", "__fixtures__", "examples", "example", "samples", "templates", "template", "benchmark", "benchmarks"]);
const MAX_DEPTH = 3;
const MAX_FOLDERS = 5_000;

/** Packages at most three folders below `root`, by path. Files the project's own rules leave out do not count. */
export async function projectPackages(root: string): Promise<ProjectPackage[]> {
  const found: ProjectPackage[] = [];
  let level = [""], folders = 0;
  for (let depth = 0; depth <= MAX_DEPTH && level.length; depth++) {
    const next: string[] = [];
    await Promise.all(level.map(async dir => {
      if (++folders > MAX_FOLDERS) return;
      const entries = await readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) if (entry.isDirectory() && !entry.name.startsWith(".") && !NOT_PACKAGES.has(entry.name)) next.push(dir ? `${dir}/${entry.name}` : entry.name);
      if (!dir) return;
      const files = new Set(entries.filter(entry => !entry.isDirectory()).map(entry => entry.name));
      let manifest: PackageManifest | undefined;
      if (files.has("package.json")) {
        try { const read = JSON.parse(await readFile(path.join(root, dir, "package.json"), "utf8")); if (read && typeof read === "object") manifest = read; } catch { /* being edited */ }
      }
      const markers = [...files].filter(name => MARKERS.has(name)).sort();
      if (manifest || markers.length) found.push({ dir, ...(manifest ? { manifest } : {}), markers });
    }));
    level = next;
  }
  if (!found.length) return [];
  const { ProjectFilePolicy } = await import("./project-files/index.js");
  const policy = await ProjectFilePolicy.load(root);
  const inside = (dir: string) => dir.split("/").every((_, index, parts) => policy.explain(parts.slice(0, index + 1).join("/"), { directory: true }).included);
  return found.filter(item => inside(item.dir)).sort((a, b) => a.dir < b.dir ? -1 : 1);
}

/** The package `file` belongs to: the deepest one that contains it. */
export function owningPackage<T extends { dir: string }>(packages: T[], file: string): T | undefined {
  let best: T | undefined;
  for (const item of packages) if (file.startsWith(`${item.dir}/`) && (!best || item.dir.length > best.dir.length)) best = item;
  return best;
}

// ---------------------------------------------------------------------------
// Imports between packages
// ---------------------------------------------------------------------------

/** The files a package's `exports` name for `key` ("." or "./date"), under any condition. */
export function exportedFiles(exports: unknown, key: string): string[] {
  const leaves = (value: unknown): string[] => typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(leaves) : [];
  const entries = exports && typeof exports === "object" && !Array.isArray(exports) ? Object.entries(exports).filter(([name]) => name.startsWith(".")) : [];
  if (!entries.length) return key === "." ? leaves(exports) : [];
  const exact = entries.find(([name]) => name === key);
  if (exact) return leaves(exact[1]);
  for (const [name, value] of entries.sort(([a], [b]) => b.length - a.length)) {
    const [prefix, suffix] = name.split("*");
    if (suffix === undefined || !key.startsWith(prefix) || !key.endsWith(suffix) || key.length < prefix.length + suffix.length) continue;
    return leaves(value).map(file => file.replace("*", key.slice(prefix.length, key.length - suffix.length)));
  }
  return [];
}

const BUILT = /^(?:\.\/)?(?:dist|build|lib|out)\/(?:(?:esm|cjs|es)\/)?/;
const entriesNamed = (manifest: PackageManifest, rest: string) => [
  ...exportedFiles(manifest.exports, rest ? `./${rest}` : "."),
  ...rest ? [] : [manifest.source, manifest.module, manifest.main].filter((file): file is string => typeof file === "string"),
];

/**
 * Where the source of `rest` ("" for the package itself) can be in a package, best first and
 * relative to it. What `exports` names is often built from the file of the same name in src.
 */
export function packageSourceCandidates(manifest: PackageManifest, rest: string): string[] {
  return [
    ...entriesNamed(manifest, rest).flatMap(file => [file, file.replace(BUILT, "src/")]),
    ...rest ? [`src/${rest}`, rest, `lib/${rest}`] : ["src/index", "src/main", "index", "main", "lib/index", "lib/main"],
  ];
}

const JS_EXTENSIONS = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
/** The project-relative source file `base` means, with or without its extension or as a folder. */
function sourceAt(root: string, base: string): string | undefined {
  const plain = path.posix.normalize(base).replace(/\/$/, "");
  if (plain === ".." || plain.startsWith("../") || plain.endsWith(".d.ts")) return undefined;
  const own = /\.[cm]?jsx?$/.test(plain);
  const names = [...own ? [plain.replace(/js(x?)$/, "ts$1"), plain.replace(/jsx?$/, "tsx")] : [], ...JS_EXTENSIONS.some(extension => plain.endsWith(`.${extension}`)) ? [plain] : [],
    ...JS_EXTENSIONS.map(extension => `${plain}.${extension}`), ...JS_EXTENSIONS.map(extension => path.posix.join(plain, `index.${extension}`))];
  return names.find(name => existsSync(path.join(root, name)));
}

/** Resolves what neither a relative path nor the compiler does: another package of the project, or the usual `@/` alias. */
export class PackageImports {
  private readonly byName = new Map<string, ProjectPackage | null>();
  private readonly found = new Map<string, string | undefined>();
  constructor(private readonly root: string, readonly packages: ProjectPackage[]) {
    // Two packages of one name (copies, versions): which one is meant is not known.
    for (const item of packages) if (typeof item.manifest?.name === "string") this.byName.set(item.manifest.name, this.byName.has(item.manifest.name) ? null : item);
  }

  static async load(root: string): Promise<PackageImports> { return new PackageImports(root, await projectPackages(root)); }

  /** The project-relative file `specifier` means in `file` (project-relative too); undefined when it is not one of the project's. */
  resolve(specifier: string, file: string): string | undefined {
    const custom = /^[@~]\/(.+)$/.exec(specifier)?.[1];
    if (custom) {
      const home = owningPackage(this.packages, file)?.dir ?? "";
      return this.remember(`${home}\0${specifier}`, () => sourceAt(this.root, path.posix.join(home, "src", custom)) ?? sourceAt(this.root, path.posix.join(home, custom)));
    }
    const name = /^(?:@[^/]+\/)?[^/]+/.exec(specifier)?.[0], home = name === undefined || isBuiltin(specifier) ? undefined : this.byName.get(name);
    if (!home) return undefined;
    return this.remember(specifier, () => {
      for (const candidate of packageSourceCandidates(home.manifest!, specifier.slice(name!.length + 1))) {
        const source = sourceAt(this.root, path.posix.join(home.dir, candidate));
        // A built file is not where the code is: the next candidate is its source.
        if (source && !(BUILT.test(candidate) && packageIsBuilt(this.root, home))) return source;
      }
      return undefined;
    });
  }

  private remember(key: string, find: () => string | undefined): string | undefined {
    if (!this.found.has(key)) this.found.set(key, find());
    return this.found.get(key);
  }
}

/** The built files other packages load when they import `item`, relative to the project; none when it is used from source. */
export function builtEntries(root: string, item: ProjectPackage): string[] {
  if (!item.manifest) return [];
  return [...new Set(entriesNamed(item.manifest, "").filter(file => BUILT.test(file) && !/\.d\.[cm]?ts$/.test(file) && sourceAt(root, path.posix.join(item.dir, file.replace(BUILT, "src/")))))]
    .map(file => path.posix.join(item.dir, file));
}
const packageIsBuilt = (root: string, item: ProjectPackage) => builtEntries(root, item).length > 0;

// ---------------------------------------------------------------------------
// Checks of one package
// ---------------------------------------------------------------------------

/** The script `npm init` writes, which only fails. */
export const isPlaceholderTest = (script: string | undefined) => !!script && /no test specified/i.test(script);

/** A root test script that hands over to the packages' own test scripts. */
export function delegatesToPackages(script: string): boolean {
  return /(?:^|[\s;&|])(?:turbo|nx|lerna|rush|moon|wsrun)(?:\s|$)/.test(script)
    || /(?:^|\s)npm\s(?:[^;&|]*\s)?(?:--workspaces?|-ws?)(?:[\s=]|$)/.test(script)
    || /(?:^|\s)(?:pnpm|yarn)\s(?:.*\s)?(?:-r|--recursive|--filter|-F|workspaces?)(?:[\s=]|$)/.test(script);
}

/** Whether pytest would find anything in `directory`: with nothing to collect it fails. */
export async function hasPythonTests(directory: string): Promise<boolean> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  if (entries.some(entry => entry.isFile() && /^test_.*\.py$|_test\.py$/.test(entry.name))) return true;
  for (const entry of entries) if (entry.isDirectory() && /^tests?$/.test(entry.name)) {
    const files = await readdir(path.join(directory, entry.name), { recursive: true }).catch(() => [] as string[]);
    if (files.some(file => /(?:^|[\\/])(?:test_[^\\/]*|[^\\/]*_test)\.py$/.test(file))) return true;
  }
  return false;
}

/**
 * Packages to build, in order, before tests of the packages in `testing` give a result about the
 * present source: the changed ones other packages use as built files, and any such package they
 * need that has no build yet.
 */
export function buildsBefore(root: string, packages: ProjectPackage[], changed: string[], testing: string[]): string[] {
  const byName = new Map(packages.filter(item => item.manifest?.name).map(item => [item.manifest!.name!, item]));
  const needs = (item: ProjectPackage) => Object.keys({ ...item.manifest?.dependencies, ...item.manifest?.devDependencies, ...item.manifest?.peerDependencies }).map(name => byName.get(name)).filter((dep): dep is ProjectPackage => !!dep);
  const edited = new Set(changed.map(file => owningPackage(packages, file)?.dir));
  const order: string[] = [], seen = new Set<string>();
  const visit = (item: ProjectPackage) => {
    if (seen.has(item.dir)) return;
    seen.add(item.dir);
    needs(item).forEach(visit);
    const built = item.manifest?.scripts?.build ? builtEntries(root, item) : [];
    if (built.length && (edited.has(item.dir) || built.some(file => !existsSync(path.join(root, file))))) order.push(item.dir);
  };
  for (const dir of testing) { const item = packages.find(candidate => candidate.dir === dir); if (item) { seen.add(item.dir); needs(item).forEach(visit); } }
  return order;
}
