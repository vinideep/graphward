import type { TsConfigInfo } from "./typescript-compiler.js";
import type { PackageImports } from "../../workspaces.js";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { GraphNode, GraphEdge } from "../schema.js";
import { LITERAL_TOKEN, lineOf, literalAt, maskSource } from "./scan.js";
import { ProjectFilePolicy, readApprovedSource } from "../../project-files/index.js";

export interface ImportResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Specifiers we could not resolve to a file on disk, with evidence. */
  unknowns?: string[];
}

// Extensions tried when resolving a relative specifier, in order. `.js` maps to
// `.ts` first because TypeScript ESM writes `./x.js` for a file named `x.ts` —
// treating that literally is why 25 of 48 module nodes carried a `path` that
// does not exist on disk.
const RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

async function isFile(candidate: string): Promise<boolean> {
  try { return (await stat(candidate)).isFile(); } catch { return false; }
}

/**
 * Resolve a relative specifier to a real file, returning the repo-relative path
 * or null. Never guesses: an unresolved specifier becomes an `unknown`, not a
 * confident edge to a file that isn't there.
 */
async function resolveRelative(specifier: string, fromFile: string, root: string): Promise<string | null> {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const withoutExt = base.replace(/\.(tsx?|jsx?|mjs|cjs|mts|cts)$/, "");

  const candidates: string[] = [];
  if (path.extname(base)) candidates.push(base);
  for (const ext of RESOLVE_EXTS) candidates.push(`${withoutExt}${ext}`);
  for (const ext of RESOLVE_EXTS) candidates.push(path.join(withoutExt, `index${ext}`));

  for (const candidate of candidates) {
    if (await isFile(candidate)) return path.relative(root, candidate).replace(/\\/g, "/");
  }
  return null;
}

/**
 * Tests commonly import the compiled build (`../dist/x.js`, resolved to `dist/x.d.ts`), which
 * project policy excludes as generated output. Treating that as an external dependency left
 * every such test with no edge to the code it exercises, so impact analysis selected no tests.
 * Map build output back to its source through the TypeScript `outDir` -> `rootDir` relation
 * (falling back to `dist|build` -> `src` when no config declares an outDir). Only an existing,
 * policy-approved source file is returned; otherwise the import stays an honest unknown.
 */
const BUILD_OUTPUT_SUFFIX = /(?:\.d\.(?:m|c)?ts|\.(?:m|c)?js)$/;
const SOURCE_EXTS = [".ts", ".tsx", ".mts", ".cts"];
async function sourceForBuildOutput(candidate: string, root: string, configs: Array<{ configPath?: string; options?: { outDir?: string; rootDir?: string } }>, policy: ProjectFilePolicy): Promise<string | undefined> {
  const pairs: Array<{ outDir: string; rootDirs: string[] }> = [];
  for (const config of configs) {
    const outDir = config.options?.outDir;
    if (!outDir) continue;
    pairs.push({ outDir: path.resolve(root, outDir), rootDirs: config.options?.rootDir ? [path.resolve(root, config.options.rootDir)] : [...new Set([config.configPath ? path.dirname(config.configPath) : root, root])].flatMap(dir => [path.join(dir, "src"), dir]) });
  }
  if (!pairs.length) for (const out of ["dist", "build"]) pairs.push({ outDir: path.join(root, out), rootDirs: [path.join(root, "src")] });
  for (const { outDir, rootDirs } of pairs) {
    const relativeToOut = path.relative(outDir, path.resolve(root, candidate));
    if (!relativeToOut || relativeToOut.startsWith("..") || path.isAbsolute(relativeToOut) || !BUILD_OUTPUT_SUFFIX.test(relativeToOut)) continue;
    const stem = relativeToOut.replace(BUILD_OUTPUT_SUFFIX, "");
    for (const rootDir of rootDirs) {
      for (const ext of SOURCE_EXTS) {
        const source = path.join(rootDir, `${stem}${ext}`);
        const relative = path.relative(root, source).replace(/\\/g, "/");
        if (relative.startsWith("..") || path.isAbsolute(relative) || !(await isFile(source))) continue;
        if ((await policy.explainExisting(relative))?.included) return relative;
      }
    }
  }
  return undefined;
}

// Resolve a JS/TS specifier to a stable node id
function resolveSpecifier(specifier: string, sourceFile: string, root: string): { id: string; kind: "module" | "package" | "external"; label: string; filePath?: string } {
  if (specifier.startsWith(".")) {
    // Internal module — resolve relative to source file
    const resolved = path.relative(root, path.resolve(path.dirname(sourceFile), specifier)).replace(/\\/g, "/");
    // Normalise: strip extensions for stability
    const base = resolved.replace(/\.(ts|tsx|js|mjs|cjs)$/, "");
    return { id: `module:${base}`, kind: "module", label: path.basename(base), filePath: resolved };
  }
  // External package: strip subpath (lodash/merge → lodash; @scope/pkg/sub → @scope/pkg)
  const parts = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
  return { id: `pkg:${parts}`, kind: "package", label: parts };
}

/**
 * A node for a file we are actually reading. The id stays extension-stripped so
 * it is stable across `./x` and `./x.js` references, but `path` carries the REAL
 * file — previously it was the stripped id, so `src/templates` was recorded for a
 * file named `src/templates.ts` and 25 of 48 module nodes pointed at nothing.
 */
function moduleNodeFor(sourceFile: string, root: string): GraphNode {
  const relWithExt = path.relative(root, sourceFile).replace(/\\/g, "/");
  const id = relWithExt.replace(/\.(tsx?|jsx?|mjs|cjs|mts|cts)$/, "");
  return {
    id: `module:${id}`,
    kind: "module",
    label: path.basename(id),
    path: relWithExt,
    confidence: "verified",
    metadata: {},
    evidence: [relWithExt],
  };
}

/**
 * Import/export/require/dynamic-import forms, matched against MASKED source so
 * comments and string bodies cannot contribute edges. `[\s\S]*?` spans newlines,
 * which is what makes multi-line imports visible.
 */
const JS_PATTERN_SOURCES: { source: string; kind: "static" | "reexport" | "require" | "dynamic" }[] = [
  // import ... from "x"  /  import "x"
  { source: String.raw`\bimport\b([\s\S]*?)\bfrom\s*${LITERAL_TOKEN}`, kind: "static" },
  { source: String.raw`\bimport\s*${LITERAL_TOKEN}`, kind: "static" },
  // export ... from "x"
  { source: String.raw`\bexport\b([\s\S]*?)\bfrom\s*${LITERAL_TOKEN}`, kind: "reexport" },
  // require("x")
  { source: String.raw`\brequire\s*\(\s*${LITERAL_TOKEN}\s*\)`, kind: "require" },
  // import("x")
  { source: String.raw`\bimport\s*\(\s*${LITERAL_TOKEN}\s*\)`, kind: "dynamic" },
];

interface RawMatch {
  specifier: string;
  typeOnly: boolean;
  line: number;
  kind: "static" | "reexport" | "require" | "dynamic";
}

/**
 * Collect every import site SYNCHRONOUSLY.
 *
 * Two hazards this shape avoids: `g`-flagged regexes carry a mutable `lastIndex`,
 * so they must never be shared across concurrent calls (the builder parses 50
 * files at once); and awaiting inside an `exec` loop lets another invocation
 * advance that index mid-iteration, silently dropping imports. Fresh regexes per
 * call, and no `await` until matching is finished.
 */
function collectJSMatches(source: ReturnType<typeof maskSource>): RawMatch[] {
  const out: RawMatch[] = [];
  for (const { source: pattern, kind } of JS_PATTERN_SOURCES) {
    const re = new RegExp(pattern, "g");
    let match: RegExpExecArray | null;
    while ((match = re.exec(source.masked)) !== null) {
      const hasClause = match.length > 2;
      const clause = hasClause ? match[1] : "";
      const specifier = literalAt(source, hasClause ? match[2] : match[1]);
      if (!specifier || specifier.startsWith("node:")) continue;
      out.push({
        specifier,
        typeOnly: /^\s*type\b/.test(clause) || /\bexport\s+type\b/.test(match[0]),
        line: lineOf(source.masked, match.index),
        kind,
      });
    }
  }
  return out;
}

function collectASTMatches(content: string, filePath: string, ts: any): RawMatch[] {
  const file = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const out: RawMatch[] = [];
  const add = (node: any, literal: any, typeOnly: boolean, kind: RawMatch["kind"]) => {
    if (!literal || !ts.isStringLiteralLike(literal) || literal.text.startsWith("node:")) return;
    out.push({ specifier: literal.text, typeOnly, kind, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
  };
  const visit = (node: any) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const namedTypeOnly = !clause?.name && named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((item: any) => item.isTypeOnly);
      add(node, node.moduleSpecifier, clause?.isTypeOnly === true || namedTypeOnly === true, "static");
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      add(node, node.moduleSpecifier, node.isTypeOnly === true || clause && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((item: any) => item.isTypeOnly), "reexport");
    } else if (ts.isCallExpression(node) && node.arguments.length === 1) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node, node.arguments[0], false, "dynamic");
      else if (ts.isIdentifier(node.expression) && node.expression.text === "require") add(node, node.arguments[0], false, "require");
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

async function extractJSImports(filePath: string, root: string, existingPolicy?: ProjectFilePolicy, knownConfigs?: TsConfigInfo[], packages?: PackageImports): Promise<ImportResult> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return { nodes: [], edges: [] };
  }

  const source = maskSource(content);
  const sourceNode = moduleNodeFor(filePath, root);
  const nodes: GraphNode[] = [sourceNode];
  const edges: GraphEdge[] = [];
  const unknowns: string[] = [];
  const relFile = path.relative(root, filePath).replace(/\\/g, "/");

  // from|to|relation -> already emitted, so a type-only import is never also
  // counted as a runtime import (the old `[^'"]*` spanned `type { Foo }`).
  const seen = new Set<string>();
  const { loadTypeScriptCompiler, discoverTsConfigs, owningConfig } = await import("./typescript-compiler.js");
  const compiler = await loadTypeScriptCompiler(root);
  const policy = existingPolicy ?? await ProjectFilePolicy.load(root);
  // Discovering configs expands their include globs over the whole tree: a graph build passes
  // them in once instead of rediscovering them for every file.
  const configs = compiler ? knownConfigs ?? [...discoverTsConfigs(root, compiler).values()] : [];
  const applicable = owningConfig(configs, filePath);

  if (!compiler) unknowns.push(`AST import analysis unavailable for ${relFile}; lexical import matches are inferred.`);
  for (const { specifier, typeOnly, line, kind } of compiler ? collectASTMatches(content, filePath, compiler) : collectJSMatches(source)) {
    {
      const relation = typeOnly ? "imports-type" : "imports";

      let targetId: string;
      let targetNode: GraphNode;

      const compilerResolution = compiler?.resolveModuleName(specifier, filePath, applicable?.options ?? {}, compiler.sys).resolvedModule?.resolvedFileName;
      const compilerRelative = compilerResolution ? path.relative(root, compilerResolution).replace(/\\/g, "/") : undefined;
      const localResolution = compilerRelative && !compilerRelative.startsWith("../") && !compilerRelative.includes("node_modules/") ? compilerRelative : undefined;
      const packaged = localResolution || specifier.startsWith(".") ? undefined : packages?.resolve(specifier, relFile);
      if (specifier.startsWith(".") || localResolution || packaged) {
        const candidate = localResolution ?? packaged ?? await resolveRelative(specifier, filePath, root);
        const decision = candidate ? await policy.explainExisting(candidate) : undefined;
        const fromBuildOutput = candidate && decision && !decision.included ? await sourceForBuildOutput(candidate, root, configs, policy) ?? (specifier.startsWith(".") ? undefined : packages?.resolve(specifier, relFile)) : undefined;
        const resolvedPath = fromBuildOutput ?? (candidate && decision?.included ? candidate : undefined);
        if (candidate && decision && !decision.included && !fromBuildOutput) {
          targetId = `external:${candidate}`;
          targetNode = { id: targetId, kind: "external", label: path.basename(candidate), confidence: "unknown", metadata: { external: true, excludedPath: candidate, policySource: decision.source, policyReason: decision.reason }, evidence: [`${relFile}:${line}`] };
          unknowns.push(`Import target excluded by project policy at ${relFile}:${line}: ${candidate} (${decision.reason})`);
        } else if (resolvedPath) {
          const idPath = resolvedPath.replace(/\.(tsx?|jsx?|mjs|cjs|mts|cts)$/, "");
          targetId = `module:${idPath}`;
          targetNode = {
            id: targetId,
            kind: "module",
            label: path.basename(idPath),
            path: resolvedPath, // a real file — verified against disk
            confidence: "verified",
            metadata: { resolution: localResolution ? "typescript-compiler" : packaged ? "project-package" : "filesystem" },
            evidence: [`${relFile}:${line}`],
          };
        } else {
          // Unresolvable relative import: record it as an unknown rather than
          // inventing a node with a path that does not exist.
          const idPath = path.relative(root, path.resolve(path.dirname(filePath), specifier)).replace(/\\/g, "/");
          targetId = `module:${idPath}`;
          targetNode = {
            id: targetId,
            kind: "module",
            label: path.basename(idPath),
            confidence: "unknown",
            metadata: { unresolved: true },
            evidence: [`${relFile}:${line}`],
          };
          unknowns.push(`unresolved import "${specifier}" at ${relFile}:${line}`);
        }
      } else {
        const pkg = specifier.startsWith("@")
          ? specifier.split("/").slice(0, 2).join("/")
          : specifier.split("/")[0];
        targetId = `pkg:${pkg}`;
        targetNode = {
          id: targetId,
          kind: "package",
          label: pkg,
          confidence: "verified",
          metadata: {},
          evidence: [`${relFile}:${line}`],
        };
      }

      const key = `${sourceNode.id}→${targetId}→${relation}`;
      const runtimeKey = `${sourceNode.id}→${targetId}→imports`;
      // A runtime import supersedes a type-only one; never emit both.
      if (seen.has(key) || (typeOnly && seen.has(runtimeKey))) continue;
      seen.add(key);

      nodes.push(targetNode);
      edges.push({
        from: sourceNode.id,
        to: targetId,
        relation,
        confidence: compiler ? "verified" : "inferred",
        metadata: { extraction: compiler ? "typescript-ast" : "lexical-fallback", ...(kind === "dynamic" || kind === "require" ? { [kind]: true } : {}) },
        evidence: [`${relFile}:${line}`],
      });
    }
  }

  return { nodes, edges, unknowns };
}

async function extractPythonImports(filePath: string, root: string, policy?: ProjectFilePolicy, packages?: PackageImports): Promise<ImportResult> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return { nodes: [], edges: [] };
  }
  const relWithExt = path.relative(root, filePath).replace(/\\/g, "/");
  const rel = relWithExt.replace(/\.py$/, "");
  const sourceId = `module:${rel}`;
  const sourceNode: GraphNode = {
    id: sourceId,
    kind: "module",
    label: path.basename(rel),
    path: relWithExt,
    confidence: "verified",
    metadata: {},
    evidence: [relWithExt],
  };
  const nodes: GraphNode[] = [sourceNode];
  const edges: GraphEdge[] = [];
  const add = (id: string, kind: "module" | "package", label: string, line: number, file?: string) => {
    if (id === sourceId) return;
    nodes.push({ id, kind, label, ...(file ? { path: file } : {}), confidence: "verified", metadata: {}, evidence: [] });
    edges.push({ from: sourceId, to: id, relation: "imports", confidence: "verified", metadata: {}, evidence: [`${relWithExt}:${line}`] });
  };
  const unknowns: string[] = [];
  const addFile = async (file: string, line: number) => {
    const decision = policy ? await policy.explainExisting(path.join(root, file)) : undefined;
    if (decision && !decision.included) { unknowns.push(`Import target excluded by project policy at ${relWithExt}:${line}: ${file}`); return; }
    add(`module:${file.replace(/\.py$/, "")}`, "module", path.basename(file, ".py"), line, file);
  };
  /** Files `from <base>/<module> import <names>` loads: the module itself plus every name that is a submodule. */
  const resolveFrom = async (base: string, module: string, names: string[]): Promise<string[]> => {
    const target = path.join(base, ...module.split(".").filter(Boolean));
    const found: string[] = [];
    const own = await pythonModuleFile(target);
    if (own) found.push(own);
    if (await isDirectory(target)) for (const name of names) { const file = await pythonModuleFile(path.join(target, name)); if (file) found.push(file); }
    return found.map(file => path.relative(root, file).replace(/\\/g, "/"));
  };
  /**
   * Where an absolute import can start: the file's parents up to the root and their `src/`. A
   * package is not an import root, so `import logging` beside an `app/logging.py` stays the standard
   * library, unless it is also where the project is run from (a repository or manifest folder).
   */
  const bases: string[] = [];
  for (let dir = path.dirname(path.resolve(filePath)); ; dir = path.dirname(dir)) {
    if (dir === path.resolve(root) || !(await isFile(path.join(dir, "__init__.py"))) || await isPythonProjectRoot(dir)) bases.push(dir);
    bases.push(path.join(dir, "src"));
    if (dir === path.resolve(root) || path.dirname(dir) === dir) break;
  }
  const resolveAbsolute = async (module: string, names: string[]): Promise<string[]> => {
    for (const base of bases) { const found = await resolveFrom(base, module, names); if (found.length) return found; }
    // Another package of this project, installed beside this one: a real package (it has an
    // `__init__.py`) that exactly one of them provides.
    const top = module.split(".")[0], providers: string[] = [];
    for (const item of packages?.packages ?? []) {
      if (!item.markers.some(marker => marker === "pyproject.toml" || marker === "setup.py" || marker === "setup.cfg")) continue;
      for (const base of [path.join(root, item.dir, "src"), path.join(root, item.dir)]) if (await isFile(path.join(base, top, "__init__.py"))) { providers.push(base); break; }
    }
    return providers.length === 1 ? resolveFrom(providers[0], module, names) : [];
  };

  const lines = content.split("\n");
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx].trim();
    const at = lineIdx + 1;

    const from = line.match(/^from\s+(\.*)([\w.]*)\s+import\s+(.*)$/);
    if (from && (from[1] || from[2])) {
      let imported = from[3];
      // Names in parentheses or after a backslash continue on the following lines.
      for (let next = lineIdx + 1; next < lines.length && next < lineIdx + 200 && ((imported.includes("(") && !imported.includes(")")) || /\\\s*$/.test(imported)); next++) imported = `${imported.replace(/\\\s*$/, "").replace(/#.*$/, "")} ${lines[next].replace(/#.*$/, "").trim()}`;
      const names = imported.replace(/#.*$/, "").replace(/[()]/g, " ").split(",").map(part => part.trim().split(/\s+/)[0]).filter(name => /^\w+$/.test(name));
      const [, dots, module] = from;
      if (dots) {
        let base = path.dirname(path.resolve(filePath));
        for (let level = 1; level < dots.length; level++) base = path.dirname(base);
        const found = await resolveFrom(base, module, names);
        if (found.length) for (const file of found) await addFile(file, at);
        else {
          const target = path.relative(root, path.join(base, ...module.split(".").filter(Boolean))).replace(/\\/g, "/");
          if (target && !target.startsWith("..")) add(`module:${target}`, "module", path.basename(target), at);
        }
      } else {
        const found = await resolveAbsolute(module, names);
        if (found.length) for (const file of found) await addFile(file, at);
        else add(`pkg:${module.split(".")[0]}`, "package", module.split(".")[0], at);
      }
      continue;
    }

    const plain = line.match(/^import\s+([\w., ]+)/);
    if (plain) {
      for (const part of plain[1].split(",")) {
        const module = part.trim().split(/\s+/)[0];
        if (!module) continue;
        const found = await resolveAbsolute(module, []);
        if (found.length) for (const file of found) await addFile(file, at);
        else add(`pkg:${module.split(".")[0]}`, "package", module.split(".")[0], at);
      }
    }
  }
  return { nodes, edges, unknowns };
}

/** The file a Python module path loads: `x.py`, or the package's `x/__init__.py`. */
async function pythonModuleFile(target: string): Promise<string | undefined> {
  for (const candidate of [`${target}.py`, path.join(target, "__init__.py")]) if (await isFile(candidate)) return candidate;
  return undefined;
}

const PYTHON_ROOT_MARKERS = [".git", "pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "pytest.ini", "tox.ini", "manage.py", "conftest.py"];

async function isPythonProjectRoot(dir: string): Promise<boolean> {
  for (const marker of PYTHON_ROOT_MARKERS) { try { await stat(path.join(dir, marker)); return true; } catch { /* next */ } }
  return false;
}

async function isDirectory(candidate: string): Promise<boolean> {
  try { return (await stat(candidate)).isDirectory(); } catch { return false; }
}

async function extractGoImports(filePath: string, root: string): Promise<ImportResult> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return { nodes: [], edges: [] };
  }
  const relWithExt = path.relative(root, filePath).replace(/\\/g, "/");
  const rel = relWithExt.replace(/\.go$/, "");
  const sourceId = `module:${rel}`;
  const sourceNode: GraphNode = {
    id: sourceId,
    kind: "module",
    label: path.basename(rel),
    path: relWithExt,
    confidence: "verified",
    metadata: {},
    evidence: [relWithExt],
  };
  const nodes: GraphNode[] = [sourceNode];
  const edges: GraphEdge[] = [];

  // Collect all quoted import paths from single and block imports
  const importPaths: { spec: string; line: number }[] = [];
  const lines = content.split("\n");
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inBlock) {
      // Single: import "pkg" or import alias "pkg"
      const single = line.match(/^\s*import\s+(?:\w+\s+)?"([^"]+)"/);
      if (single) { importPaths.push({ spec: single[1], line: i + 1 }); continue; }
      if (/^\s*import\s*\(/.test(line)) { inBlock = true; continue; }
    } else {
      if (/^\s*\)/.test(line)) { inBlock = false; continue; }
      const entry = line.match(/^\s*(?:\w+\s+)?"([^"]+)"/);
      if (entry) importPaths.push({ spec: entry[1], line: i + 1 });
    }
  }

  for (const { spec, line } of importPaths) {
    const firstSegment = spec.split("/")[0];
    // Skip stdlib: first segment has no dot (e.g. "fmt", "net", "os")
    if (!firstSegment.includes(".")) continue;
    // External package: use up to 3 path segments as the package id
    const pkgId = `pkg:${spec.split("/").slice(0, 3).join("/")}`;
    const pkgLabel = spec.split("/").slice(0, 3).join("/");
    nodes.push({ id: pkgId, kind: "package", label: pkgLabel, confidence: "verified", metadata: {}, evidence: [] });
    edges.push({ from: sourceId, to: pkgId, relation: "imports", confidence: "verified", metadata: {}, evidence: [`${path.relative(root, filePath).replace(/\\/g, "/")}:${line}`] });
  }
  return { nodes, edges };
}

async function extractRustImports(filePath: string, root: string): Promise<ImportResult> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return { nodes: [], edges: [] };
  }
  const relWithExt = path.relative(root, filePath).replace(/\\/g, "/");
  const rel = relWithExt.replace(/\.rs$/, "");
  const sourceId = `module:${rel}`;
  const sourceNode: GraphNode = {
    id: sourceId,
    kind: "module",
    label: path.basename(rel),
    path: relWithExt,
    confidence: "verified",
    metadata: {},
    evidence: [relWithExt],
  };
  const nodes: GraphNode[] = [sourceNode];
  const edges: GraphEdge[] = [];
  const RUST_INTERNAL = new Set(["crate", "super", "self"]);
  const RUST_STDLIB = new Set(["std", "core", "alloc", "proc_macro", "test"]);
  const lines = content.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // extern crate name;
    const extCrate = line.match(/^extern\s+crate\s+(\w+)\s*;/);
    if (extCrate) {
      const name = extCrate[1];
      if (!RUST_STDLIB.has(name)) {
        const id = `pkg:${name}`;
        nodes.push({ id, kind: "package", label: name, confidence: "verified", metadata: {}, evidence: [] });
        edges.push({ from: sourceId, to: id, relation: "imports", confidence: "verified", metadata: {}, evidence: [`${path.relative(root, filePath).replace(/\\/g, "/")}:${i + 1}`] });
      }
      continue;
    }
    // use path::to::thing or use path::to::{a, b}
    const useStmt = line.match(/^(?:pub\s+)?use\s+([\w]+)/);
    if (useStmt) {
      const root_ = useStmt[1];
      if (RUST_INTERNAL.has(root_)) {
        // Internal module — extract path after crate:: / super:: / self::
        const internalPath = line.match(/^(?:pub\s+)?use\s+(?:crate|super|self)::([\w:]+)/);
        if (internalPath) {
          const modPath = internalPath[1].split("::")[0];
          const dir = rel.split("/").slice(0, -1).join("/");
          const id = dir ? `module:${dir}/${modPath}` : `module:${modPath}`;
          nodes.push({ id, kind: "module", label: modPath, confidence: "verified", metadata: {}, evidence: [] });
          edges.push({ from: sourceId, to: id, relation: "imports", confidence: "verified", metadata: {}, evidence: [`${path.relative(root, filePath).replace(/\\/g, "/")}:${i + 1}`] });
        }
      } else if (!RUST_STDLIB.has(root_)) {
        const id = `pkg:${root_}`;
        nodes.push({ id, kind: "package", label: root_, confidence: "verified", metadata: {}, evidence: [] });
        edges.push({ from: sourceId, to: id, relation: "imports", confidence: "verified", metadata: {}, evidence: [`${path.relative(root, filePath).replace(/\\/g, "/")}:${i + 1}`] });
      }
    }
  }
  return { nodes, edges };
}

async function extractRubyImports(filePath: string, root: string): Promise<ImportResult> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return { nodes: [], edges: [] };
  }
  const relWithExt = path.relative(root, filePath).replace(/\\/g, "/");
  const rel = relWithExt.replace(/\.rb$/, "");
  const sourceId = `module:${rel}`;
  const sourceNode: GraphNode = {
    id: sourceId,
    kind: "module",
    label: path.basename(rel),
    path: relWithExt,
    confidence: "verified",
    metadata: {},
    evidence: [relWithExt],
  };
  const nodes: GraphNode[] = [sourceNode];
  const edges: GraphEdge[] = [];
  const lines = content.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // require_relative './path'
    const relReq = line.match(/^require_relative\s+['"]([^'"]+)['"]/);
    if (relReq) {
      const resolved = path.relative(root, path.resolve(path.dirname(filePath), relReq[1])).replace(/\\/g, "/");
      const id = `module:${resolved}`;
      nodes.push({ id, kind: "module", label: path.basename(resolved), path: resolved, confidence: "verified", metadata: {}, evidence: [] });
      edges.push({ from: sourceId, to: id, relation: "imports", confidence: "verified", metadata: {}, evidence: [`${path.relative(root, filePath).replace(/\\/g, "/")}:${i + 1}`] });
      continue;
    }
    // require 'name'
    const req = line.match(/^require\s+['"]([^'"]+)['"]/);
    if (req) {
      const name = req[1].split("/")[0];
      const id = `pkg:${name}`;
      nodes.push({ id, kind: "package", label: name, confidence: "verified", metadata: {}, evidence: [] });
      edges.push({ from: sourceId, to: id, relation: "imports", confidence: "verified", metadata: {}, evidence: [`${path.relative(root, filePath).replace(/\\/g, "/")}:${i + 1}`] });
    }
  }
  return { nodes, edges };
}

async function extractJavaImports(filePath: string, root: string): Promise<ImportResult> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return { nodes: [], edges: [] };
  }
  const ext = path.extname(filePath).toLowerCase();
  const relWithExt = path.relative(root, filePath).replace(/\\/g, "/");
  const rel = relWithExt.replace(ext === ".kt" ? /\.kt$/ : /\.java$/, "");
  const sourceId = `module:${rel}`;
  const sourceNode: GraphNode = {
    id: sourceId,
    kind: "module",
    label: path.basename(rel),
    path: relWithExt,
    confidence: "verified",
    metadata: {},
    evidence: [relWithExt],
  };
  const nodes: GraphNode[] = [sourceNode];
  const edges: GraphEdge[] = [];
  // Skip stdlib/platform prefixes
  const SKIP_PREFIXES = ["java.", "javax.", "kotlin.", "android.", "sun.", "com.sun.", "jdk."];
  const lines = content.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // import static com.example.Util.method; or import com.example.Class;
    const imp = line.match(/^import\s+(?:static\s+)?([\w.]+)\s*;/);
    if (imp) {
      const fqn = imp[1];
      if (SKIP_PREFIXES.some((p) => fqn.startsWith(p))) continue;
      // Use first 2 segments as package id (e.g. com.example)
      const parts = fqn.split(".");
      const pkgLabel = parts.slice(0, 2).join(".");
      const id = `pkg:${pkgLabel}`;
      nodes.push({ id, kind: "package", label: pkgLabel, confidence: "verified", metadata: {}, evidence: [] });
      edges.push({ from: sourceId, to: id, relation: "imports", confidence: "verified", metadata: {}, evidence: [`${path.relative(root, filePath).replace(/\\/g, "/")}:${i + 1}`] });
    }
  }
  return { nodes, edges };
}

import { parseWithTreeSitter } from "./tree-sitter.js";

export async function extractImports(filePath: string, root: string, policy?: ProjectFilePolicy, configs?: TsConfigInfo[], packages?: PackageImports): Promise<ImportResult> {
  const ext = path.extname(filePath).toLowerCase();
  
  let content: string;
  try {
    content = (await readApprovedSource(root, filePath, policy)).content;
  } catch {
    return { nodes: [], edges: [] };
  }

  if ([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"].includes(ext)) {
    return extractJSImports(filePath, root, policy, configs, packages);
  }
  if (ext === ".py") {
    return extractPythonImports(filePath, root, policy, packages);
  }
  if (ext === ".go") {
    return extractGoImports(filePath, root);
  }
  if (ext === ".rs") {
    return extractRustImports(filePath, root);
  }
  if (ext === ".rb") {
    return extractRubyImports(filePath, root);
  }
  if (ext === ".java" || ext === ".kt") {
    return extractJavaImports(filePath, root);
  }
  return { nodes: [], edges: [] };
}
