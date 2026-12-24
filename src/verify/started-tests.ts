/**
 * Tests that run a changed file by starting it as a program: `execFileSync(node, ["src/cli.js"])`.
 * No import shows that, and command-line tools are mostly tested this way. A test counts only when the
 * file is the program it starts. A path that is an argument, test data or a file in a temporary
 * project says nothing, and a wrong match would call a change tested that no test ran.
 *
 * Loaded only when a changed file has no test by imports: it brings the TypeScript parser along.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import type { DependencyGraph } from "../graph/schema.js";
import { isTestFile } from "./impact.js";

const JS_TEST = /\.[cm]?[jt]sx?$/;
const STARTS = /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|execa|execaSync|execaNode|execaCommand|execaCommandSync)\b|\bnew Worker\(|\$`|\bsubprocess\b|\brunpy\b/;
const STARTER = /^(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|execa|execaSync|execaNode|execaCommand|execaCommandSync)$/;
const TAKES_COMMAND_LINE = /^(?:exec|execSync|execaCommand|execaCommandSync|\$)$/;
const RUNNER = /^(?:.*\/)?(?:node|nodejs|bun|bunx|deno|tsx|ts-node|ts-node-esm|npx|pnpm|yarn|npm|exec|run|sh|bash|env)$/;
const OPTION_WITH_VALUE = /^(?:-r|--require|--import|--loader|--experimental-loader|--env-file|--conditions|-C)$/;
const MAX_TESTS_READ = 3_000;

/** A path as a test writes it: relative to the project once `anchored`, otherwise as in the source. */
interface Place { path: string; anchored: boolean }

const posix = path.posix;
const directoriesUp = (file: string) => { const out: string[] = []; for (let at = posix.dirname(file); ; at = posix.dirname(at)) { out.push(at === "." ? "" : at); if (at === "." || at === "/") return out; } };

/** The project files that `test` starts as a program. */
export function programsStarted(test: string, text: string): Place[] {
  if (test.endsWith(".py")) return pythonPrograms(text);
  const source = ts.createSourceFile(test, text, ts.ScriptTarget.Latest, true, /x$/.test(test) ? ts.ScriptKind.TSX : /ts$/.test(test) ? ts.ScriptKind.TS : ts.ScriptKind.JSX);
  const here = posix.dirname(test) === "." ? "" : posix.dirname(test);
  const constants = new Map<string, ts.Expression | null>(), processes = new Set<string>(), starters = new Map<string, string>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) constants.set(node.name.text, constants.has(node.name.text) || !node.initializer ? null : node.initializer);
    else if ((ts.isParameter(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) constants.set(node.name.text, null);
    else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /^(?:node:)?child_process$/.test(node.moduleSpecifier.text)) {
      const { name, namedBindings } = node.importClause ?? {};
      if (name) processes.add(name.text);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) processes.add(namedBindings.name.text);
      if (namedBindings && ts.isNamedImports(namedBindings)) for (const item of namedBindings.elements) starters.set(item.name.text, (item.propertyName ?? item.name).text);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  for (const [name, value] of constants) if (value && /^require\(["'](?:node:)?child_process["']\)$/.test(value.getText())) processes.add(name);

  /** The names in front of a call: `path.join` is ["path", "join"]. */
  const nameOf = (node: ts.Expression): string[] => ts.isIdentifier(node) ? [node.text] : ts.isPropertyAccessExpression(node) ? [...nameOf(node.expression), node.name.text] : ["?"];
  const place = (node: ts.Expression | undefined, depth = 0): Place | undefined => {
    if (!node || depth > 8) return undefined;
    const next = (inner: ts.Expression | undefined) => place(inner, depth + 1);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return next(node.expression);
    if (ts.isStringLiteralLike(node)) return { path: node.text, anchored: false };
    if (ts.isTemplateExpression(node)) {
      let result = node.head.text, anchored = false;
      for (const span of node.templateSpans) {
        const value = next(span.expression);
        if (!value) return undefined;
        if (value.anchored && !result) anchored = true;
        result += (value.anchored && !value.path ? "." : value.path) + span.literal.text;
      }
      return { path: anchored ? posix.normalize(result) : result, anchored };
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = next(node.left), right = next(node.right);
      return left && right ? { path: left.anchored ? posix.normalize(`${left.path || "."}${right.path}`) : left.path + right.path, anchored: left.anchored } : undefined;
    }
    const text = node.getText();
    if (text === "process.execPath") return { path: "node", anchored: false };
    if (text === "__dirname" || text === "import.meta.dirname") return { path: here, anchored: true };
    if (text === "__filename" || text === "import.meta.filename" || text === "import.meta.url") return { path: test, anchored: true };
    if (ts.isIdentifier(node)) return next(constants.get(node.text) ?? undefined);
    if (ts.isPropertyAccessExpression(node)) return /^(?:pathname|href)$/.test(node.name.text) ? next(node.expression) : undefined;
    const joined = (from: Place, rest: (Place | undefined)[]): Place | undefined => rest.some(item => !item || item.anchored) ? undefined : { path: posix.join(from.path || ".", ...rest.map(item => item!.path)), anchored: from.anchored };
    if (ts.isNewExpression(node) && nameOf(node.expression).join(".") === "URL") {
      const [target, base] = node.arguments ?? [], from = next(base), to = next(target);
      return from?.anchored && to && !to.anchored ? joined({ path: posix.dirname(from.path), anchored: true }, [to]) : undefined;
    }
    if (ts.isCallExpression(node)) {
      const name = nameOf(node.expression).at(-1)!, args = node.arguments;
      if (text === "process.cwd()") return { path: "", anchored: true };
      if (/^(?:fileURLToPath|String|normalize|realpathSync|pathToFileURL)$/.test(name) && args.length) return next(args[0]);
      if (name === "toString" && ts.isPropertyAccessExpression(node.expression)) return next(node.expression.expression);
      if (name === "dirname" && args.length) { const inner = next(args[0]); return inner && { path: posix.dirname(inner.path).replace(/^\.$/, ""), anchored: inner.anchored }; }
      if (nameOf(node.expression).join(".") === "require.resolve") { const inner = next(args[0]); return inner && /^\./.test(inner.path) ? { path: posix.join(here, inner.path), anchored: true } : undefined; }
      if (/^(?:join|resolve)$/.test(name) && args.length) {
        const [first, ...rest] = args.map(next);
        // `resolve("src/cli.js")` starts from the folder the tests run in.
        return first && joined(name === "resolve" && !first.anchored ? { path: first.path, anchored: false } : first, rest);
      }
    }
    return undefined;
  };
  const list = (node: ts.Expression | undefined): ts.Expression[] | undefined => {
    if (node && ts.isIdentifier(node)) node = constants.get(node.text) ?? undefined;
    return node && ts.isArrayLiteralExpression(node) ? [...node.elements] : undefined;
  };
  /** Whether relative paths start in the project: no other working folder, or one worked out from the test's own place. */
  const runsHere = (args: readonly ts.Expression[]): boolean => {
    for (let node of args.slice(1)) {
      if (ts.isIdentifier(node)) { const value = constants.get(node.text); if (value === null || value === undefined) return false; node = value; }
      if (!ts.isObjectLiteralExpression(node)) continue;
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) return false;
        if (property.name?.getText() !== "cwd") continue;
        return !!place(ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined)?.anchored;
      }
    }
    return true;
  };
  /** The first word that is neither a runner nor one of its options. */
  const program = (words: (Place | undefined)[]): Place | undefined => {
    for (let at = 0; at < words.length; at++) {
      const word = words[at];
      if (!word) return undefined;
      if (word.anchored) return word;
      if (/^(?:-e|-p|-c|--eval|--print)$/.test(word.path)) return undefined;
      if (OPTION_WITH_VALUE.test(word.path)) at++;
      else if (!word.path.startsWith("-") && !/^\w+=/.test(word.path) && !RUNNER.test(word.path)) return word;
    }
    return undefined;
  };
  const found: Place[] = [];
  const add = (item: Place | undefined, args: readonly ts.Expression[]) => { if (item && (item.anchored || runsHere(args))) found.push(item); };
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Worker") return add(place(node.arguments?.[0]), node.arguments ?? []);
    if (ts.isTaggedTemplateExpression(node) && nameOf(node.tag as ts.Expression).at(-1) === "$") {
      const line = place(node.template as ts.Expression);
      return line && add(program(line.path.trim().split(/\s+/).map(word => ({ path: word, anchored: false }))), []);
    }
    if (!ts.isCallExpression(node)) return;
    const names = nameOf(node.expression), own = names.at(-1)!;
    let starter = names.length === 1 ? starters.get(own) ?? (STARTER.test(own) && !constants.has(own) ? own : undefined) : names.length === 2 && processes.has(names[0]) ? own : undefined;
    // const run = promisify(execFile)
    const wrapped = names.length === 1 && !starter ? /\bpromisify\(\s*(?:\w+\.)?(\w+)\s*\)/.exec(constants.get(own)?.getText() ?? "")?.[1] : undefined;
    starter ??= wrapped && (starters.get(wrapped) ?? wrapped);
    if (!starter || !STARTER.test(starter)) return;
    const args = [...node.arguments];
    if (TAKES_COMMAND_LINE.test(starter)) {
      const line = place(args[0]);
      // With a computed folder in front ("`node ${cli}`") the words are found all the same.
      return line && add(program(line.path.trim().split(/\s*(?:&&|\|\||[;|])\s*/)[0].split(/\s+/).map(word => ({ path: word.replace(/^["']|["']$/g, ""), anchored: false }))), args);
    }
    const first = place(args[0]);
    if (starter === "fork" || starter === "execaNode") return add(first, args);
    return add(program([first, ...(list(args[1]) ?? []).map(item => ts.isSpreadElement(item) ? undefined : place(item))]), args);
  };
  visit(source);
  return found;
}

/** `[sys.executable, "tools/cli.py"]`, `[sys.executable, "-m", "shop.cli"]`, `"python -m shop.cli"`, `runpy.run_path("tools/cli.py")`. */
function pythonPrograms(text: string): Place[] {
  const found: Place[] = [], add = (value: string) => { found.push({ path: value, anchored: false }); };
  const moduleFile = (name: string) => { add(`${name.replace(/\./g, "/")}.py`); add(`${name.replace(/\./g, "/")}/__main__.py`); };
  const literal = (expression: string): string | undefined => /^\s*(?:Path\(\s*)?["']([^"']+)["']\s*\)?\s*$/.exec(expression)?.[1];
  for (const match of text.matchAll(/\[\s*(?:sys\.executable|["']python[\d.]*["'])\s*,\s*(?:["']-[uBI]["']\s*,\s*)*(?:["']-m["']\s*,\s*["']([\w.]+)["']|([^,\]]+))([^)]{0,300})/g)) {
    const elsewhere = /\bcwd\s*=/.test(match[3]);
    if (match[1]) { if (!elsewhere) moduleFile(match[1]); continue; }
    const written = match[2].trim(), name = /^(?:str\(\s*)?(\w+)\s*\)?$/.exec(written)?.[1];
    const value = name ? new RegExp(`^${name}\\s*=\\s*(.+)$`, "m").exec(text)?.[1] ?? "" : written;
    if (literal(value)) { if (!elsewhere) add(literal(value)!); continue; }
    // ROOT / "tools" / "cli.py", worked out from the test's own place
    const parts = [...value.matchAll(/["']([^"']+)["']/g)].map(item => item[1]);
    const from = /^(?:str\(\s*)?(\w+)\s*\//.exec(value)?.[1];
    if (parts.length && (/__file__/.test(value) || from && new RegExp(`^${from}\\s*=.*__file__`, "m").test(text))) add(posix.join(...parts));
  }
  for (const match of text.matchAll(/["']python[\d.]*\s+(?:-m\s+([\w.]+)|([\w./-]+\.py))/g)) if (match[1]) moduleFile(match[1]); else add(match[2]);
  for (const match of text.matchAll(/\brunpy\.run_(path|module)\(\s*["']([^"']+)["']/g)) if (match[1] === "module") moduleFile(match[2]); else add(match[2]);
  return found;
}

/** What a build makes of a TypeScript file: `src/cli.ts` runs as `dist/cli.js`. */
function builtForms(file: string): string[] {
  const compiled = file.replace(/\.([cm]?)tsx?$/, ".$1js");
  return compiled === file ? [] : [compiled, ...["dist", "build", "out", "lib"].flatMap(folder => [compiled.replace(/^((?:.*\/)?)src\//, `$1${folder}/`), compiled.replace(/^((?:.*\/)?)src\//, `$1${folder}/src/`)])];
}

/**
 * For each of `files`, the test files that start it as a program. A test that starts the built form
 * counts only when the build runs before the tests (`builds`): otherwise it runs yesterday's code.
 */
export async function testsStarting(root: string, files: string[], graph: DependencyGraph, builds: boolean): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>(files.map(file => [file, []]));
  const forms = files.map(file => ({ file, names: [file, ...builds ? builtForms(file) : []], stem: posix.basename(file).replace(/\.\w+$/, "") }));
  const tests = [...new Set(graph.nodes.flatMap(node => node.path && isTestFile(node.path) && (JS_TEST.test(node.path) || node.path.endsWith(".py")) ? [node.path] : []))].sort().slice(0, MAX_TESTS_READ);
  for (let at = 0; forms.length && at < tests.length; at += 64) {
    await Promise.all(tests.slice(at, at + 64).map(async test => {
      const text = await readFile(path.join(root, test), "utf8").catch(() => "");
      if (!STARTS.test(text)) return;
      // `python -m shop` names the folder of __main__.py.
      const asked = forms.filter(({ file, stem }) => file !== test && text.includes(stem === "__main__" ? posix.basename(posix.dirname(file)) : stem));
      if (!asked.length) return;
      const programs = programsStarted(test, text), up = directoriesUp(test);
      for (const { file, names } of asked) {
        const starts = programs.some(item => { const target = posix.normalize(item.path); return names.includes(target) || !item.anchored && up.some(folder => names.includes(posix.join(folder, target)) || names.includes(posix.join(folder, "src", target))); });
        if (starts) found.get(file)!.push(test);
      }
    }));
  }
  for (const list of found.values()) list.sort();
  return found;
}
