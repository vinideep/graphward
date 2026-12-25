/**
 * What a JavaScript or TypeScript module offers and who calls it, read with TypeScript's own parser.
 * Everything the text leaves open (a wrapped function, overloads, a re-export that cannot be
 * resolved) is "unknown", and nothing is ever said about an unknown.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { Signature } from "./signature-guard.js";

export interface ModuleView {
  /** Functions whose parameters can be read, by local name. */
  functions: Map<string, Signature>;
  /** What importers can ask for, with the local name behind it (undefined: something else). */
  exports: Map<string, string | undefined>;
  /** Names passed on from another module: `export { a as b } from "./x"`, or imported and then exported. */
  passed: Map<string, { from: string; name: string }>;
  /** `export * from` specifiers. */
  stars: string[];
  /** Every name bound at the top level. */
  bound: Set<string>;
  /** CommonJS: the exports are an ordinary object. */
  commonJs: boolean;
  /** The exports are built in a way that cannot be read, so nothing can be said to be missing. */
  open: boolean;
  /** It imports or exports something. The top level of any other script is shared with the page. */
  module: boolean;
  /** Syntax errors: an edit may be half done, and what follows the gap reads as part of something else. */
  errors: number;
}

const KINDS: Record<string, ts.ScriptKind> = { ts: ts.ScriptKind.TS, mts: ts.ScriptKind.TS, cts: ts.ScriptKind.TS, tsx: ts.ScriptKind.TSX };
export const parseJs = (text: string, file: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, KINDS[file.slice(file.lastIndexOf(".") + 1).toLowerCase()] ?? ts.ScriptKind.JSX);

const lineOf = (node: ts.Node) => { const source = node.getSourceFile(); return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1; };
const bare = (node: ts.Expression): ts.Expression => {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression;
  return node;
};
const has = (node: ts.Node, kind: ts.SyntaxKind) => ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some(modifier => modifier.kind === kind);

function usesArguments(node: ts.Node): boolean {
  if (ts.isIdentifier(node)) return node.text === "arguments";
  return !!ts.forEachChild(node, child => usesArguments(child) || undefined);
}

const THROWS = (node: ts.Statement): boolean => ts.isThrowStatement(node) || (ts.isBlock(node) && node.statements.some(ts.isThrowStatement));
/** Plain JavaScript has no `?`: whether the body copes with the parameter missing (`a || {}`, `a ?? 1`, `if (a === undefined)`). */
function copesWithout(body: ts.Node, name: string): boolean {
  const is = (node: ts.Node) => { while (ts.isParenthesizedExpression(node)) node = node.expression; return ts.isIdentifier(node) && node.text === name; };
  /** Not when the condition it is part of ends in an exception: then the argument is needed after all. */
  const decides = (node: ts.Node): boolean => {
    let up = node;
    while (ts.isParenthesizedExpression(up.parent) || ts.isPrefixUnaryExpression(up.parent) || (ts.isBinaryExpression(up.parent) && /^(?:&&|\|\|)$/.test(up.parent.operatorToken.getText()))) up = up.parent;
    return !(ts.isIfStatement(up.parent) && up.parent.expression === up && THROWS(up.parent.thenStatement));
  };
  const visit = (node: ts.Node): boolean => {
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.getText();
      if (/^(?:\|\||\?\?|&&|\|\|=|\?\?=)$/.test(operator) && is(node.left) && decides(node.left)) return true;
      if (/^[!=]==?$/.test(operator)) for (const [side, other] of [[node.left, node.right], [node.right, node.left]]) {
        if (is(side) && /^(?:undefined|null|void 0)$/.test(other.getText()) && decides(node)) return true;
        if (ts.isTypeOfExpression(side) && is(side.expression) && decides(node)) return true;
      }
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isCallExpression(node)) && node.questionDotToken && is(node.expression)) return true;
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken && is(node.operand) && decides(node)) return true;
    if ((ts.isIfStatement(node) && is(node.expression) && !THROWS(node.thenStatement)) || (ts.isConditionalExpression(node) && is(node.condition))) return true;
    return !!ts.forEachChild(node, child => visit(child) || undefined);
  };
  return visit(body);
}

function signatureOf(node: ts.FunctionLikeDeclaration, name: string, exported: boolean): Signature | undefined {
  if (!node.body || usesArguments(node.body)) return undefined;
  const parameters = node.parameters.filter(parameter => !(ts.isIdentifier(parameter.name) && parameter.name.text === "this"));
  const plain = /\.[cm]?jsx?$/i.test(node.getSourceFile().fileName);
  let required = 0, declared = 0;
  parameters.forEach((parameter, index) => {
    const optional = parameter.questionToken || parameter.initializer || parameter.dotDotDotToken
      || ts.getJSDocParameterTags(parameter).some(({ isBracketed, typeExpression }) => isBracketed || typeExpression?.type.kind === ts.SyntaxKind.JSDocOptionalType
        || (plain && typeExpression && ts.isUnionTypeNode(typeExpression.type) && typeExpression.type.types.some(type => type.kind === ts.SyntaxKind.UndefinedKeyword)));
    if (optional) return;
    declared = index + 1;
    if (!(plain && ts.isIdentifier(parameter.name) && copesWithout(node.body!, parameter.name.text))) required = index + 1;
  });
  return { name, required, declared, total: parameters.some(parameter => parameter.dotDotDotToken) ? Infinity : parameters.length, line: lineOf(node), exported };
}

function namesIn(name: ts.BindingName): string[] {
  return ts.isIdentifier(name) ? [name.text] : name.elements.flatMap(element => ts.isBindingElement(element) ? namesIn(element.name) : []);
}
const requiredModule = (node: ts.Expression | undefined): string | undefined => {
  if (!node) return undefined;
  let call = bare(node);
  if (ts.isAwaitExpression(call)) call = bare(call.expression);
  if (!ts.isCallExpression(call) || !call.arguments.length || !ts.isStringLiteralLike(call.arguments[0])) return undefined;
  return call.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(call.expression) && call.expression.text === "require") ? call.arguments[0].text : undefined;
};

export function readModule(source: ts.SourceFile): ModuleView {
  const view: ModuleView = { functions: new Map(), exports: new Map(), passed: new Map(), stars: [], bound: new Set(), commonJs: false, open: false, module: false, errors: (source as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length ?? 0 };
  const ambiguous = new Set<string>();
  const imported = new Map<string, { from: string; name: string }>();
  const define = (name: string, node: ts.Expression | ts.FunctionDeclaration | undefined, exported: boolean) => {
    if (view.bound.has(name)) ambiguous.add(name); // overloads, or declared twice
    view.bound.add(name);
    const value = node && !ts.isFunctionDeclaration(node) ? bare(node) : node;
    const signature = value && (ts.isFunctionDeclaration(value) || ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? signatureOf(value, name, exported) : undefined;
    if (signature) view.functions.set(name, signature); else ambiguous.add(name);
  };
  const offer = (name: string, value: ts.Expression) => {
    const plain = bare(value);
    if (ts.isIdentifier(plain)) { view.exports.set(name, plain.text); return; }
    const local = `exports.${name}`;
    const signature = ts.isArrowFunction(plain) || ts.isFunctionExpression(plain) ? signatureOf(plain, name, true) : undefined;
    if (signature && !view.functions.has(local)) view.functions.set(local, signature); else view.functions.delete(local);
    view.exports.set(name, signature ? local : undefined);
  };
  for (const statement of source.statements) {
    const exported = has(statement, ts.SyntaxKind.ExportKeyword), isDefault = has(statement, ts.SyntaxKind.DefaultKeyword);
    const publish = (name: string) => { if (exported) view.exports.set(isDefault ? "default" : name, name); };
    if (ts.isFunctionDeclaration(statement)) {
      const name = statement.name?.text ?? "default";
      define(name, statement, exported);
      publish(name);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const from = requiredModule(declaration.initializer);
        if (from) view.module = true;
        if (ts.isIdentifier(declaration.name)) {
          define(declaration.name.text, declaration.type ? undefined : declaration.initializer, exported);
          publish(declaration.name.text);
        } else for (const name of namesIn(declaration.name)) { define(name, undefined, exported); publish(name); }
        if (from && ts.isObjectBindingPattern(declaration.name)) for (const element of declaration.name.elements) {
          if (ts.isIdentifier(element.name)) imported.set(element.name.text, { from, name: element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : element.name.text });
        }
      }
    } else if (ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      const name = statement.name?.text ?? "default";
      if (!ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement)) ambiguous.add(name);
      view.bound.add(name);
      publish(name);
    } else if (ts.isImportEqualsDeclaration(statement)) {
      view.bound.add(statement.name.text);
      publish(statement.name.text);
      view.module = true;
    } else if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      view.module = true;
      const from = statement.moduleSpecifier.text, clause = statement.importClause;
      if (clause?.name) { view.bound.add(clause.name.text); imported.set(clause.name.text, { from, name: "default" }); }
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) view.bound.add(clause.namedBindings.name.text);
      else if (clause?.namedBindings) for (const element of (clause.namedBindings as ts.NamedImports).elements) { view.bound.add(element.name.text); imported.set(element.name.text, { from, name: (element.propertyName ?? element.name).text }); }
    } else if (ts.isExportAssignment(statement)) {
      offer("default", statement.expression);
    } else if (ts.isExportDeclaration(statement)) {
      const from = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
      if (!statement.exportClause) { if (from) view.stars.push(from); }
      else if (ts.isNamespaceExport(statement.exportClause)) view.exports.set(statement.exportClause.name.text, undefined);
      else for (const element of statement.exportClause.elements) {
        const name = (element.propertyName ?? element.name).text;
        view.exports.set(element.name.text, from ? undefined : name);
        if (from) view.passed.set(element.name.text, { from, name });
      }
    } else if (ts.isExpressionStatement(statement)) commonJs(statement.expression);
    else ts.forEachChild(statement, function nested(node): void { // `if`, `try`: declared under a condition
      if (ts.isFunctionDeclaration(node) && node.name) { view.bound.add(node.name.text); ambiguous.add(node.name.text); return; }
      if (ts.isFunctionLike(node)) return;
      if (ts.isVariableDeclaration(node)) for (const name of namesIn(node.name)) { view.bound.add(name); ambiguous.add(name); }
      if (ts.isExpressionStatement(node) && /\bexports\b/.test(node.expression.getText(source))) { view.commonJs = true; view.open = true; }
      ts.forEachChild(node, nested);
    });
  }
  function commonJs(expression: ts.Expression): void {
    if (!ts.isBinaryExpression(expression) || expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
      if (/^(?:Object\.(?:assign|define\w+)|__export\w*|tslib)\b[^;]*\bexports\b/.test(expression.getText(source).slice(0, 300))) { view.commonJs = true; view.open = true; }
      return;
    }
    const target = expression.left.getText(source).replace(/\s+/g, "");
    const whole = target === "module.exports" || target === "exports";
    const member = /^(?:module\.)?exports\.([\w$]+)$/.exec(target)?.[1];
    if (whole || member) view.commonJs = true;
    let value = expression.right;
    while (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.EqualsToken) { commonJs(value); value = value.right; } // module.exports = exports = …
    if (member) { if (member !== "__esModule") offer(member, value); return; }
    if (!whole) return;
    const object = bare(value);
    if (!ts.isObjectLiteralExpression(object)) {
      offer("default", value);
      if (!ts.isIdentifier(object) && !ts.isFunctionLike(object)) view.open = true;
      return;
    }
    for (const property of object.properties) {
      const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : undefined;
      if (!name) view.open = true;
      else if (ts.isShorthandPropertyAssignment(property)) view.exports.set(name, name);
      else if (ts.isPropertyAssignment(property)) offer(name, property.initializer);
      else view.exports.set(name, undefined);
    }
  }
  for (const name of ambiguous) view.functions.delete(name);
  if (view.commonJs || view.exports.size || view.passed.size || view.stars.length) view.module = true;
  for (const [name, local] of view.exports) if (local !== undefined && imported.has(local)) view.passed.set(name, imported.get(local)!);
  return view;
}

export interface PathAlias { prefix: string; suffix: string; /** Without `*`: only this very specifier. */ exact: boolean; targets: string[] }
/**
 * How the tsconfig.json or jsconfig.json in `directory` (relative to `root`) maps imports:
 * `compilerOptions.paths`, then `baseUrl`, each also from a configuration it extends. Targets are
 * relative to `root`.
 */
export function pathAliases(root: string, directory: string, exists: (file: string) => boolean): PathAlias[] | undefined {
  for (const start of ["tsconfig.json", "tsconfig.app.json", "tsconfig.base.json", "jsconfig.json"]) {
    let file = path.posix.join(directory, start), base: string | undefined, paths: { entries: Array<[string, unknown]>; directory: string } | undefined;
    for (let depth = 0; depth < 5 && exists(file) && (base === undefined || !paths); depth++) {
      let text: string;
      try { text = readFileSync(path.join(root, file), "utf8"); } catch { break; }
      const config = ts.parseConfigFileTextToJson(file, text).config as { extends?: unknown; compilerOptions?: { baseUrl?: unknown; paths?: Record<string, unknown> } } | undefined;
      const options = config?.compilerOptions, here = path.posix.dirname(file);
      if (base === undefined && typeof options?.baseUrl === "string") base = path.posix.join(here, options.baseUrl);
      if (!paths && options?.paths && typeof options.paths === "object") paths = { entries: Object.entries(options.paths), directory: here };
      const parent = [config?.extends].flat().find((item): item is string => typeof item === "string" && item.startsWith("."));
      if (!parent) break;
      file = path.posix.join(here, parent.endsWith(".json") ? parent : `${parent}.json`);
    }
    if (base === undefined && !paths) continue;
    const mapped = (paths?.entries ?? []).map(([pattern, targets]) => {
      const [prefix, suffix = ""] = pattern.split("*");
      return { prefix, suffix, exact: !pattern.includes("*"), targets: (Array.isArray(targets) ? targets : []).filter((target): target is string => typeof target === "string").map(target => path.posix.join(base ?? paths!.directory, target)) };
    }).sort((a, b) => Number(b.exact) - Number(a.exact) || b.prefix.length - a.prefix.length);
    return base === undefined ? mapped : [...mapped, { prefix: "", suffix: "", exact: false, targets: [path.posix.join(base, "*")] }];
  }
  return undefined;
}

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

export interface CallSite { line: number; /** undefined with a spread argument: the count is not in the text. */ args?: number }
/** A module `file` imports, and the exports of it that are of interest: export name → id to report it under. */
export type Wanted = (specifier: string) => { names: Map<string, string>; commonJs: boolean } | undefined;

/**
 * Calls in `source` of the functions `wanted` describes, by id, and where they are imported. `own`
 * are functions of the file itself, by local name.
 */
export function findCalls(source: ts.SourceFile, wanted: Wanted, own?: Map<string, string>): { calls: Map<string, CallSite[]>; imports: Map<string, number> } {
  const calls = new Map<string, CallSite[]>(), imports = new Map<string, number>();
  const names = new Map<string, string>(own ?? []); // local name → id
  const objects = new Map<string, Map<string, string>>(); // local name → member → id
  const bindings = new Set<ts.Node>();
  const importing = (id: string, node: ts.Node) => { if (!imports.has(id)) imports.set(id, lineOf(node)); };
  const element = (found: Map<string, string>, name: string, local: string, node: ts.Node) => { const id = found.get(name); if (id !== undefined) { names.set(local, id); importing(id, node); } };

  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const found = wanted(node.moduleSpecifier.text), clause = node.importClause;
      if (found && clause) {
        if (clause.name) { element(found.names, "default", clause.name.text, clause.name); if (found.commonJs) objects.set(clause.name.text, found.names); }
        if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) objects.set(clause.namedBindings.name.text, found.names);
        else if (clause.namedBindings) for (const item of (clause.namedBindings as ts.NamedImports).elements) element(found.names, (item.propertyName ?? item.name).text, item.name.text, item);
      }
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      const found = wanted(node.moduleSpecifier.text);
      if (found) for (const item of node.exportClause.elements) { const id = found.names.get((item.propertyName ?? item.name).text); if (id !== undefined) importing(id, item); }
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      const specifier = requiredModule(node.initializer), found = specifier === undefined ? undefined : wanted(specifier);
      if (found) {
        bindings.add(node);
        if (ts.isIdentifier(node.name)) { objects.set(node.name.text, found.names); if (found.commonJs && found.names.has("default")) names.set(node.name.text, found.names.get("default")!); }
        else if (ts.isObjectBindingPattern(node.name)) for (const item of node.name.elements) {
          const name = item.propertyName ?? item.name;
          if (ts.isIdentifier(item.name) && ts.isIdentifier(name)) element(found.names, name.text, item.name.text, item);
        }
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  // Where a name is bound again (a parameter, a local variable): inside, it is something else.
  const shadows = new Map<string, Set<ts.Node>>();
  const blockOf = (node: ts.Node, functionOnly: boolean): ts.Node => {
    let scope = node.parent;
    while (scope.parent && !(ts.isFunctionLike(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope) || ts.isClassStaticBlockDeclaration(scope)
      || (!functionOnly && (ts.isBlock(scope) || ts.isCaseBlock(scope) || ts.isCatchClause(scope) || ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope))))) scope = scope.parent;
    return scope;
  };
  const shadow = (name: string, scope: ts.Node) => { if (names.has(name) || objects.has(name)) shadows.set(name, (shadows.get(name) ?? new Set()).add(scope)); };
  const declare = (node: ts.Node): void => {
    if (ts.isParameter(node)) for (const name of namesIn(node.name)) shadow(name, node.parent);
    else if (ts.isVariableDeclaration(node) && !bindings.has(node)) {
      const scoped = ts.isVariableDeclarationList(node.parent) && !!(node.parent.flags & ts.NodeFlags.BlockScoped);
      const scope = blockOf(node, ts.isVariableDeclarationList(node.parent) && !scoped);
      if (!(own && ts.isSourceFile(scope))) for (const name of namesIn(node.name)) shadow(name, scope);
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) {
      const scope = blockOf(node, false);
      if (!(own && ts.isSourceFile(scope))) shadow(node.name.text, scope);
    } else if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name) shadow(node.name.text, node);
    ts.forEachChild(node, declare);
  };
  declare(source);
  const visible = (node: ts.Node, name: string) => {
    const scopes = shadows.get(name);
    if (scopes) for (let up: ts.Node | undefined = node; up; up = up.parent) if (scopes.has(up)) return false;
    return true;
  };

  const lines = source.text.split("\n");
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = bare(node.expression);
      let id: string | undefined;
      if (ts.isIdentifier(callee)) { if (names.has(callee.text) && visible(callee, callee.text)) id = names.get(callee.text); }
      else if (ts.isPropertyAccessExpression(callee)) {
        const object = bare(callee.expression);
        if (ts.isIdentifier(object)) { if (objects.has(object.text) && visible(object, object.text)) id = objects.get(object.text)!.get(callee.name.text); }
        else { const specifier = requiredModule(object); if (specifier !== undefined) id = wanted(specifier)?.names.get(callee.name.text); }
      }
      if (id !== undefined) {
        const line = lineOf(callee);
        // A test that calls it wrongly on purpose says so.
        if (!/@ts-(?:expect-error|ignore)\b/.test(lines[line - 2] ?? "")) {
          if (!calls.has(id)) calls.set(id, []);
          calls.get(id)!.push({ line, args: node.arguments.some(ts.isSpreadElement) ? undefined : node.arguments.length });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { calls, imports };
}
