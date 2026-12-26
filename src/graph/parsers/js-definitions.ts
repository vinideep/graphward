/**
 * Function, class and method definitions of a JavaScript or TypeScript file, read with TypeScript's
 * parser (syntax only: no project, no types). Text patterns missed every arrow function without
 * braces, function expressions and parameters that contain parentheses, and with each missed
 * function the calls it makes.
 */
import type ts from "typescript";

export interface JsDefinition {
  name: string;
  kind: "function" | "class" | "method";
  line: number; // 1-based
  bodyStart: number; // the index before the body's first character
  bodyEnd: number; // the index just past the body
  exported: boolean;
  /** Inside another function, or not exported by a module: no other file can call it. */
  fileLocal: boolean;
}

type Compiler = typeof ts;

/** Calls that return the function they are given, so that the variable is that function. */
const FUNCTION_WRAPPERS = new Set(["memo", "forwardRef", "useCallback", "observer"]);

/** The function an expression stands for: itself, in parentheses or a type assertion, or wrapped as in `memo(...)`. */
export function functionValue(ts: Compiler, node: ts.Expression | undefined): ts.ArrowFunction | ts.FunctionExpression | undefined {
  if (!node) return undefined;
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return functionValue(ts, node.expression);
  if (ts.isCallExpression(node)) {
    const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
    if (ts.isIdentifier(callee) && FUNCTION_WRAPPERS.has(callee.text)) return functionValue(ts, node.arguments[0]);
  }
  return undefined;
}

/** `exports.name = …` and `module.exports.name = …`. */
function commonJsExport(ts: Compiler, node: ts.Node): string | undefined {
  if (!ts.isPropertyAccessExpression(node)) return undefined;
  const target = node.expression;
  const isExports = ts.isIdentifier(target) && target.text === "exports"
    || ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && target.expression.text === "module" && target.name.text === "exports";
  return isExports ? node.name.text : undefined;
}

export function findDefinitions(ts: Compiler, file: string, content: string): JsDefinition[] {
  const kind = /\.jsx$/i.test(file) ? ts.ScriptKind.JSX : /\.[cm]?js$/i.test(file) ? ts.ScriptKind.JSX : /\.tsx$/i.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, kind);
  const definitions: Array<JsDefinition & { depth: number }> = [];
  // A file without imports or exports is a script: its functions are global.
  let isModule = ts.isExternalModule(source);
  const exportedLater = new Set<string>();
  const add = (name: string, kind: JsDefinition["kind"], at: ts.Node, body: ts.Node, exported: boolean, depth: number) => definitions.push({
    name, kind, exported, depth, fileLocal: false, line: source.getLineAndCharacterOfPosition(at.getStart(source)).line + 1,
    // A block or class starts after its brace; an expression body has no delimiter of its own.
    bodyStart: ts.isBlock(body) ? body.getStart(source) : ts.isClassLike(body) ? content.indexOf("{", body.name?.end ?? body.getStart(source)) : body.getStart(source) - 1,
    bodyEnd: body.end,
  });
  const hasExport = (node: ts.Node) => ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some(item => item.kind === ts.SyntaxKind.ExportKeyword);

  const visit = (node: ts.Node, depth: number): void => {
    let inside = depth;
    if (ts.isExportDeclaration(node) && !node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const item of node.exportClause.elements) exportedLater.add((item.propertyName ?? item.name).text);
    } else if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) exportedLater.add(node.expression.text);
    else if (ts.isFunctionDeclaration(node) && node.name && node.body) add(node.name.text, "function", node.name, node.body, hasExport(node), depth);
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const exported = ts.isVariableStatement(node.parent.parent) && hasExport(node.parent.parent);
      const value = functionValue(ts, node.initializer);
      if (value) add(node.name.text, "function", node.name, value.body, exported, depth);
      else if (node.initializer && ts.isClassExpression(node.initializer)) addClass(node.initializer, node.name.text, node.name, exported, depth);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const name = commonJsExport(ts, node.left), value = functionValue(ts, node.right);
      const whole = ts.isPropertyAccessExpression(node.left) && node.left.getText(source) === "module.exports";
      if (name || whole) isModule = true;
      if (name && value) add(name, "function", (node.left as ts.PropertyAccessExpression).name, value.body, true, depth);
      else if (name && ts.isIdentifier(node.right)) exportedLater.add(node.right.text);
      // module.exports = { a, b: c }
      else if (whole) {
        if (ts.isIdentifier(node.right)) exportedLater.add(node.right.text);
        else if (value && ts.isFunctionExpression(value) && value.name) add(value.name.text, "function", value.name, value.body, true, depth);
        else if (ts.isObjectLiteralExpression(node.right)) for (const item of node.right.properties) {
          if (ts.isShorthandPropertyAssignment(item)) exportedLater.add(item.name.text);
          else if (ts.isPropertyAssignment(item) && ts.isIdentifier(item.initializer)) exportedLater.add(item.initializer.text);
        }
      }
    } else if (ts.isClassDeclaration(node) && node.name) addClass(node, node.name.text, node.name, hasExport(node), depth);
    if (ts.isFunctionLike(node)) inside += 1;
    ts.forEachChild(node, child => visit(child, inside));
  };
  const addClass = (node: ts.ClassLikeDeclaration, name: string, at: ts.Node, exported: boolean, depth: number): void => {
    add(name, "class", at, node, exported, depth);
    for (const member of node.members) {
      const body = ts.isPropertyDeclaration(member) ? functionValue(ts, member.initializer)?.body
        : ts.isMethodDeclaration(member) || ts.isConstructorDeclaration(member) || ts.isAccessor(member) ? member.body : undefined;
      if (!body) continue;
      const label = ts.isConstructorDeclaration(member) ? "constructor" : member.name!.getText(source);
      add(`${name}.${label}`, "method", ts.isConstructorDeclaration(member) ? member : member.name!, body, false, depth);
    }
  };
  visit(source, 0);
  for (const item of definitions) {
    if (!item.depth && item.kind !== "method" && exportedLater.has(item.name)) item.exported = true;
    // A method is reached through its object, wherever the class was declared.
    item.fileLocal = item.depth > 0 || isModule && !item.exported && item.kind !== "method";
  }
  // Of several definitions with one name, the outermost comes first.
  return definitions.sort((a, b) => a.depth - b.depth).map(({ depth: _depth, ...item }) => item);
}
