import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { accessRules, routeInventory, routeRules, type RouteEntry } from "./routes.js";

/**
 * Model-free audit rules (Phase 1 of docs/plans/2026-12-audit-and-model-routing.md). They run in
 * CI and cost no tokens. Most are peer comparisons: code that follows a pattern its siblings
 * share, except for one thing they all do (a permission check, a tenant filter, field picking, an
 * event name). In the 2026-12 audit benchmark plain Claude Code found such bugs too, but only by
 * reading every file in a session; these rules find them on every pull request for nothing.
 *
 * A deviation can be on purpose (a webhook route authenticated by signature has no permission
 * check), so peer findings carry an intent question instead of a verdict.
 */

export type Category = "logic" | "business" | "security";
export type Severity = "high" | "medium" | "low";

export interface RuleFinding {
  rule: string;
  category: Category;
  severity: Severity;
  file: string;
  line: number;
  symbol: string;
  title: string;
  detail: string;
  evidence: Array<{ path: string; line: number; note?: string }>;
  /** When the code may be deliberate: the question to ask the user before calling it a bug. */
  ask?: string;
  fingerprint: string;
}

interface Unit {
  file: string;
  dir: string;
  base: string;
  name: string;
  line: number;
  text: string;
  tokens: Set<string>;
  calls: Set<string>;
}

export interface ParsedFile {
  file: string;
  source: ts.SourceFile;
  text: string;
  imports: Set<string>;
  units: Unit[];
}

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const SKIP = /(?:^|\/)(?:node_modules|dist|build|coverage|\.graphward|\.git)\/|(?:\.test|\.spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:test|tests|__tests__)\//;
const ROUTE_KEY = /^(GET|POST|PUT|PATCH|DELETE)\s+\//;
const SENSITIVE_TOKEN = /permission|authori[sz]|authenticat|tenant|owner|canSee|canAccess|requireRole|verify/i;
const PEER_SHARE = 0.8;
const PEER_MIN = 5;

export function isAuditable(file: string): boolean {
  return SOURCE.test(file) && !SKIP.test(file);
}

const singular = (word: string) => word.replace(/ies$/, "y").replace(/s$/, "");
const lineOf = (source: ts.SourceFile, node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

/** Strings with the folder's own name replaced, so "invoices.updated" in src/invoices matches "orders.updated" in src/orders. */
function normalizeString(value: string, dir: string): string {
  if (!dir) return value;
  const plural = dir.toLowerCase();
  const one = singular(plural);
  return value.replace(new RegExp(`\\b${plural}\\b`, "gi"), "<R>").replace(new RegExp(`\\b${one}\\b`, "gi"), "<N>");
}

function unitName(node: ts.Node, source: ts.SourceFile): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) return node.name.getText(source).replace(/^["'`]|["'`]$/g, "");
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const parent = node.parent;
    if (parent && ts.isPropertyAssignment(parent)) return parent.name.getText(source).replace(/^["'`]|["'`]$/g, "");
    if (parent && ts.isVariableDeclaration(parent)) return parent.name.getText(source);
  }
  return undefined;
}

function tokensOf(body: ts.Node, source: ts.SourceFile, dir: string): { tokens: Set<string>; calls: Set<string> } {
  const tokens = new Set<string>();
  const calls = new Set<string>();
  const walk = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) calls.add(callee.text);
      else if (ts.isPropertyAccessExpression(callee)) calls.add(callee.name.text);
    }
    if (ts.isIdentifier(node)) tokens.add(node.text);
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) tokens.add(`"${normalizeString(node.text, dir)}"`);
    node.forEachChild(walk);
  };
  walk(body);
  return { tokens, calls };
}

/**
 * Parses reused while the text is unchanged. In the warm hook process every edit audits the same
 * ~60 neighbouring files; re-parsing them cost ~0.3 s an edit. Keyed by absolute path and checked
 * against the exact text, so a hit is always current. Rules only read a ParsedFile.
 */
const PARSE_CACHE = new Map<string, ParsedFile>();
const PARSE_CACHE_LIMIT = 2_000;

export async function parseFile(root: string, file: string): Promise<ParsedFile | undefined> {
  let text: string;
  const absolute = path.resolve(root, file);
  try { text = await readFile(absolute, "utf8"); } catch { return undefined; }
  const cached = PARSE_CACHE.get(absolute);
  if (cached && cached.text === text && cached.file === file) return cached;
  const parsed = parseText(file, text);
  PARSE_CACHE.delete(absolute);
  PARSE_CACHE.set(absolute, parsed);
  if (PARSE_CACHE.size > PARSE_CACHE_LIMIT) PARSE_CACHE.delete(PARSE_CACHE.keys().next().value as string);
  return parsed;
}

function parseText(file: string, text: string): ParsedFile {
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : /\.jsx$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const dir = path.basename(path.dirname(file));
  const base = path.basename(file);
  const imports = new Set<string>();
  const units: Unit[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && node.importClause) {
      if (node.importClause.name) imports.add(node.importClause.name.text);
      const bindings = node.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) imports.add(element.name.text);
    }
    const name = unitName(node, source);
    const body = (node as ts.FunctionLikeDeclaration).body;
    if (name && body) units.push({ file, dir, base, name, line: lineOf(source, node), text: node.getText(source), ...tokensOf(body, source, dir) });
    node.forEachChild(visit);
  };
  visit(source);
  return { file, source, text, imports, units };
}

const fingerprint = (rule: string, file: string, symbol: string, text: string) =>
  createHash("sha1").update(`${rule}\n${file}\n${symbol}\n${text.replace(/\s+/g, " ").trim()}`).digest("hex").slice(0, 16);

const quoted = (token: string) => token.startsWith('"') ? `the string ${token}` : `\`${token}\``;

/** Units that share a role: route handlers (by method and all together) and same-named functions in same-named files. */
function peerGroups(files: ParsedFile[]): Map<string, Unit[]> {
  const groups = new Map<string, Unit[]>();
  const add = (key: string, unit: Unit) => { if (!groups.has(key)) groups.set(key, []); groups.get(key)!.push(unit); };
  for (const file of files) {
    for (const unit of file.units) {
      const route = ROUTE_KEY.exec(unit.name);
      if (route) { add("route:*", unit); add(`route:${route[1]}`, unit); }
      else add(`fn:${unit.base}:${unit.name}`, unit);
    }
  }
  return groups;
}

function peerDeviations(files: ParsedFile[]): RuleFinding[] {
  const findings = new Map<string, RuleFinding>();
  for (const [key, units] of peerGroups(files)) {
    const dirs = new Set(units.map(unit => `${unit.file}`));
    if (units.length < PEER_MIN || dirs.size < 3) continue;
    const counts = new Map<string, number>();
    for (const unit of units) for (const token of unit.tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    const shared = [...counts].filter(([, count]) => count / units.length >= PEER_SHARE).map(([token]) => token);
    for (const unit of units) {
      const missing = shared.filter(token => !unit.tokens.has(token));
      if (!missing.length) continue;
      // The most telling missing token: a sensitive one first, then a function the others call,
      // then a string, then the most widely shared ("does not call record", not "does not use id").
      const isCall = (token: string) => units.some(other => other.calls.has(token));
      const rank = (token: string) => (SENSITIVE_TOKEN.test(token) ? 4 : 0) + (isCall(token) ? 2 : 0) + (token.startsWith('"') ? 1 : 0);
      missing.sort((a, b) => rank(b) - rank(a) || counts.get(b)! - counts.get(a)!);
      const token = missing[0];
      const example = units.find(other => other !== unit && other.tokens.has(token))!;
      const sensitive = SENSITIVE_TOKEN.test(token);
      const role = key.startsWith("route:") ? (key === "route:*" ? "route handlers" : `${key.slice(6)} route handlers`) : `\`${unit.name}\` functions in */${unit.base}`;
      const id = `${unit.file}:${unit.line}`;
      if (findings.has(id) && !sensitive) continue;
      const users = counts.get(token)!;
      findings.set(id, {
        rule: "peer-deviation",
        category: sensitive ? "security" : "business",
        severity: sensitive ? "high" : "medium",
        file: unit.file, line: unit.line, symbol: unit.name,
        title: `\`${unit.name}\` does not ${isCall(token) ? "call" : "use"} ${quoted(token)}, unlike ${users} of ${units.length} ${role}`,
        detail: `${units.length} ${role} share a pattern; ${users} of them use ${quoted(token)}${missing.length > 1 ? ` (also missing here: ${missing.slice(1, 4).map(quoted).join(", ")})` : ""}. This one does not.`,
        evidence: [{ path: unit.file, line: unit.line, note: "this one" }, { path: example.file, line: example.line, note: `uses ${token}` }],
        ask: `\`${unit.name}\` in ${unit.file} skips ${quoted(token)}, which ${users} of ${units.length} similar ${role} use. Is that on purpose, or does another system rely on it working this way?`,
        fingerprint: fingerprint("peer-deviation", unit.file, unit.name, unit.text),
      });
    }
  }
  return [...findings.values()];
}

/** Files with the same name in sibling folders (status.js ×3): an import all the others use is missing here. */
function siblingFileDeviations(files: ParsedFile[]): RuleFinding[] {
  const byBase = new Map<string, ParsedFile[]>();
  for (const file of files) {
    const base = path.basename(file.file);
    if (/^index\.|^(?:schema|repo|service|routes)\./.test(base)) continue; // covered by peer groups
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base)!.push(file);
  }
  const findings: RuleFinding[] = [];
  for (const [base, group] of byBase) {
    if (group.length < 3) continue;
    for (const file of group) {
      const others = group.filter(other => other !== file);
      const missing = [...others[0].imports].filter(name => others.every(other => other.imports.has(name)) && !file.imports.has(name));
      if (!missing.length) continue;
      const line = file.units[0]?.line ?? 1;
      findings.push({
        rule: "sibling-file-deviation", category: "business", severity: "medium",
        file: file.file, line, symbol: base,
        title: `${file.file} does not use \`${missing[0]}\`, unlike every other ${base} (${others.map(other => other.file).join(", ")})`,
        detail: `Every other ${base} imports ${missing.map(name => `\`${name}\``).join(", ")}; this one does its work without it.`,
        evidence: [{ path: file.file, line }, { path: others[0].file, line: 1, note: `imports ${missing[0]}` }],
        ask: `${file.file} does not go through \`${missing[0]}\` like the other ${base} files. Is that on purpose?`,
        fingerprint: fingerprint("sibling-file-deviation", file.file, base, file.text),
      });
    }
  }
  return findings;
}

/** A local constant that shadows a configured one with a different value (MAX_DISCOUNT = 50 vs MAX_DISCOUNT_PERCENT = 30). */
function constantDrift(files: ParsedFile[]): RuleFinding[] {
  const exported: Array<{ name: string; value: string; file: string; line: number }> = [];
  const local: Array<{ name: string; value: string; file: string; line: number; text: string }> = [];
  for (const file of files) {
    for (const statement of file.source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const isExported = statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer || !/^[A-Z][A-Z0-9_]+$/.test(declaration.name.text)) continue;
        if (!ts.isNumericLiteral(declaration.initializer) && !ts.isStringLiteral(declaration.initializer)) continue;
        const entry = { name: declaration.name.text, value: declaration.initializer.getText(file.source), file: file.file, line: lineOf(file.source, declaration), text: statement.getText(file.source) };
        (isExported ? exported : local).push(entry);
      }
    }
  }
  const words = (name: string) => name.toLowerCase().split("_").filter(Boolean);
  const findings: RuleFinding[] = [];
  for (const constant of local) {
    const mine = words(constant.name);
    if (mine.length < 2) continue;
    const match = exported.find(other => other.file !== constant.file && other.value !== constant.value && mine.every(word => words(other.name).includes(word)));
    if (!match) continue;
    findings.push({
      rule: "constant-drift", category: "business", severity: "medium",
      file: constant.file, line: constant.line, symbol: constant.name,
      title: `${constant.name} = ${constant.value} here, but ${match.name} = ${match.value} in ${match.file}`,
      detail: `A local constant redefines a shared setting with a different value, so this code follows a different rule from the rest.`,
      evidence: [{ path: constant.file, line: constant.line }, { path: match.file, line: match.line, note: `${match.name} = ${match.value}` }],
      ask: `${constant.file} uses ${constant.name} = ${constant.value}, while ${match.file} sets ${match.name} = ${match.value}. Should this code follow the shared value?`,
      fingerprint: fingerprint("constant-drift", constant.file, constant.name, constant.text),
    });
  }
  return findings;
}

/** Single-file patterns that are wrong whatever the intent. */
/** Folders of scripts developers run (builds, releases, migrations, seeds), not request handlers. */
const DEV_TOOLING = /(?:^|\/)(?:migrations?|scripts?|seeds?|seeders?|fixtures?|tools)\//i;
const SERVER_VALUE = /(?:^|\.)env\.|^process\.env|nonce/i;
const CONSTANT_NAME = /^[A-Z][A-Z0-9_]+$/;

function localPatterns(files: ParsedFile[], asyncNames: Set<string>): RuleFinding[] {
  const findings: RuleFinding[] = [];
  for (const file of files) {
    const { source } = file;
    const enclosing = (node: ts.Node): string => {
      for (let current: ts.Node | undefined = node; current; current = current.parent) {
        const name = unitName(current, source);
        if (name) return name;
      }
      return path.basename(file.file);
    };
    const add = (rule: string, category: Category, severity: Severity, node: ts.Node, title: string, detail: string) => {
      const line = lineOf(source, node);
      const symbol = enclosing(node);
      findings.push({ rule, category, severity, file: file.file, line, symbol, title, detail, evidence: [{ path: file.file, line, note: node.getText(source).slice(0, 100) }], fingerprint: fingerprint(rule, file.file, symbol, node.getText(source)) });
    };
    const devTooling = DEV_TOOLING.test(file.file);
    // Names a bare call can refer to: imports and this file's own function declarations.
    const visibleHere = new Set<string>();
    // A method call reaches a top-level async function only through `import * as ns`.
    const namespaces = new Set<string>();
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        if (clause?.name) visibleHere.add(clause.name.text);
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) clause.namedBindings.elements.forEach(element => visibleHere.add(element.name.text));
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) namespaces.add(clause.namedBindings.name.text);
      }
    }
    const declare = (node: ts.Node): void => { if (ts.isFunctionDeclaration(node) && node.name) visibleHere.add(node.name.text); ts.forEachChild(node, declare); };
    declare(source);
    const shadowed = (node: ts.Node, name: string) => {
      for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
        if (ts.isFunctionLike(current) && current.parameters.some(parameter => ts.isIdentifier(parameter.name) && parameter.name.text === name)) return true;
      }
      return false;
    };
    const visit = (node: ts.Node) => {
      // .sort((a, b) => a.x < b.x): a boolean is not a comparator.
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "sort") {
        const fn = node.arguments[0];
        if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
          const body = ts.isArrowFunction(fn) && !ts.isBlock(fn.body) ? fn.body : undefined;
          if (body && ts.isBinaryExpression(body) && [ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken].includes(body.operatorToken.kind)) {
            add("boolean-comparator", "logic", "medium", node, "sort comparator returns a boolean, so the order is not what it says", "A comparator must return a negative, zero or positive number; true/false sorts unpredictably.");
          }
        }
      }
      // An async function called as a statement: not awaited, not returned, errors lost.
      if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
        const callee = node.expression.expression;
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
        // A bare name must be the async function itself (imported or declared here), not a
        // parameter that shares its name, such as a Promise's `resolve`.
        // `router.post(...)` is not a call to some async `post` declared elsewhere.
        const bound = ts.isIdentifier(callee) ? visibleHere.has(name) && !shadowed(node, name)
          : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text);
        if (bound && asyncNames.has(name)) add("unawaited-async", "logic", "medium", node, `\`${name}\` is async but its result is not awaited`, "The caller continues before it finishes, and a failure becomes an unhandled rejection.");
      }
      if (ts.isBinaryExpression(node)) {
        const text = node.getText(source);
        // X_MINUTES * 1000: minutes multiplied as if they were seconds.
        if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken && /^1000$/.test(node.right.getText(source)) && /(?:MINUTES?|HOURS?|DAYS?|_MIN|_HRS?)$/i.test(node.left.getText(source))) {
          add("unit-mismatch", "logic", "high", node, `${node.left.getText(source)} is multiplied by 1000, as if it were seconds`, "Converting minutes, hours or days to milliseconds needs 60 000, 3 600 000 or 86 400 000.");
        }
        // page * size + 1 / start + size - 1: an off-by-one in paging.
        if (/\bpage\s*\*\s*\w*(?:size|limit)\w*\s*\+\s*1\b/i.test(text) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          add("pagination-off-by-one", "logic", "medium", node, "paging offset adds 1, so the first item of each page is skipped", `\`${text}\`: page 0 should start at index 0.`);
        }
        if (/\b\w*(?:start|offset)\w*\s*\+\s*\w*(?:size|limit)\w*\s*-\s*1\b/i.test(text) && node.operatorToken.kind === ts.SyntaxKind.MinusToken && node.parent && ts.isCallExpression(node.parent) && /\.slice$/.test(node.parent.expression.getText(source))) {
          add("pagination-off-by-one", "logic", "medium", node, "slice end subtracts 1, so each page is one item short", `\`${text}\`: slice's end is already exclusive.`);
        }
      }
      // A const named like a credential, set to a literal.
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /(?:token|secret|password|passwd|api_?key|private_?key)$/i.test(node.name.text) && node.initializer && ts.isStringLiteral(node.initializer) && node.initializer.text.length >= 8) {
        add("hardcoded-secret", "security", "high", node, `${node.name.text} is hard-coded in the source`, "Anyone with the code has the secret, and rotating it needs a release. Read it from the environment or a secret store.");
      }
      // exec/execSync with an interpolated template: shell injection. Build and migration scripts
      // run by developers take no request input, so they are left out.
      if (!devTooling && ts.isCallExpression(node) && /^(?:exec|execSync)$/.test(node.expression.getText(source).replace(/^.*\./, "")) && node.arguments[0] && ts.isTemplateExpression(node.arguments[0])) {
        add("shell-injection", "security", "high", node, "a shell command is built from interpolated values", "Values reach the shell unquoted: `;`, `$()` or backticks in them run commands. Use execFile/spawn with an argument array.");
      }
      // HTML built from a template whose interpolations are raw data (no escaping call).
      if (!devTooling && ts.isTemplateExpression(node) && /<[a-z][\w-]*[\s>]/i.test(node.head.text + node.templateSpans.map(span => span.literal.text).join(""))) {
        for (const span of node.templateSpans) {
          const expression = span.expression;
          // Server configuration and CSP nonces are not user data.
          if ((ts.isPropertyAccessExpression(expression) || ts.isIdentifier(expression)) && !SERVER_VALUE.test(expression.getText(source)) && !CONSTANT_NAME.test(expression.getText(source).replace(/^.*\./, ""))) {
            add("unescaped-html", "security", "high", expression, `\`${expression.getText(source)}\` is put into HTML without escaping`, "If the value can contain markup it runs in the reader's browser (XSS). Escape it like the other interpolations.");
          }
        }
      }
      // path.join(BASE, param) then read: a ../ in the name escapes BASE.
      if (ts.isCallExpression(node) && /^path\.(?:join|resolve)$/.test(node.expression.getText(source)) && node.arguments.length >= 2) {
        const last = node.arguments[node.arguments.length - 1];
        const fn = (() => { for (let current: ts.Node | undefined = node.parent; current; current = current.parent) if (ts.isFunctionLike(current)) return current; return undefined; })();
        const params = new Set<string>();
        fn?.parameters.forEach(parameter => {
          if (ts.isIdentifier(parameter.name)) params.add(parameter.name.text);
          else if (ts.isObjectBindingPattern(parameter.name)) parameter.name.elements.forEach(element => ts.isIdentifier(element.name) && params.add(element.name.text));
        });
        if (ts.isIdentifier(last) && params.has(last.text) && fn && /readFile|createReadStream|sendFile|unlink|writeFile/.test(fn.getText(source)) && !/normalize|startsWith|basename|relative/.test(fn.getText(source))) {
          add("path-traversal", "security", "high", node, `\`${last.text}\` from the caller is joined into a file path without a check`, "A value such as ../../etc/passwd reaches files outside the intended folder.");
        }
      }
      node.forEachChild(visit);
    };
    visit(source);
  }
  return findings;
}

/** Event names emitted that nothing listens for, when a listener exists for a near-identical name. */
function eventMismatches(files: ParsedFile[]): RuleFinding[] {
  const emitted: Array<{ name: string; file: string; line: number; node: string; symbol: string }> = [];
  const heard = new Map<string, { file: string; line: number }>();
  for (const file of files) {
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        const callee = node.expression.getText(file.source).replace(/^.*\./, "");
        const name = node.arguments[0].text;
        if (/^(?:emit|publish|dispatch|trigger)$/.test(callee)) {
          let symbol = path.basename(file.file);
          for (let current: ts.Node | undefined = node; current; current = current.parent) { const unit = unitName(current, file.source); if (unit) { symbol = unit; break; } }
          emitted.push({ name, file: file.file, line: lineOf(file.source, node), node: node.getText(file.source), symbol });
        }
        if (/^(?:on|once|subscribe|addListener|listen)$/.test(callee)) heard.set(name, { file: file.file, line: lineOf(file.source, node) });
      }
      node.forEachChild(visit);
    };
    visit(file.source);
  }
  const near = (a: string, b: string) => {
    if (Math.abs(a.length - b.length) > 2 || a === b) return false;
    const strip = (value: string) => value.toLowerCase().replace(/[^a-z]/g, "").replace(/s(?=[a-z]|$)/g, "");
    return strip(a) === strip(b);
  };
  const findings: RuleFinding[] = [];
  for (const event of emitted) {
    if (heard.has(event.name)) continue;
    const match = [...heard.keys()].find(name => near(name, event.name));
    if (!match) continue;
    const listener = heard.get(match)!;
    findings.push({
      rule: "event-name-mismatch", category: "business", severity: "high",
      file: event.file, line: event.line, symbol: event.symbol,
      title: `"${event.name}" is emitted but nothing listens for it; ${listener.file} listens for "${match}"`,
      detail: "The listener never runs for this event, so whatever it does (sync, notify, bill) silently stops for this case.",
      evidence: [{ path: event.file, line: event.line, note: event.node.slice(0, 80) }, { path: listener.file, line: listener.line, note: `listens for "${match}"` }],
      fingerprint: fingerprint("event-name-mismatch", event.file, event.symbol, event.node),
    });
  }
  return findings;
}

/** Run every rule over the given project-relative files (and, for peer comparison, their whole project). */
export async function runRules(root: string, files: string[], peers: string[] = files): Promise<RuleFinding[]> {
  const all = new Set([...files, ...peers].filter(isAuditable));
  const parsed = (await Promise.all([...all].map(file => parseFile(root, file)))).filter((file): file is ParsedFile => !!file);
  const asyncNames = new Set<string>();
  for (const file of parsed) {
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name && node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) asyncNames.add(node.name.text);
      node.forEachChild(visit);
    };
    visit(file.source);
  }
  const inScope = new Set(files);
  const findings = [
    ...peerDeviations(parsed),
    ...siblingFileDeviations(parsed),
    ...constantDrift(parsed),
    ...localPatterns(parsed.filter(file => inScope.has(file.file)), asyncNames),
    ...eventMismatches(parsed),
    ...routeRules(parsed),
    ...accessRules(parsed),
  ].filter(finding => inScope.has(finding.file));
  const unique = new Map(findings.map(finding => [`${finding.rule}:${finding.fingerprint}:${finding.line}`, finding]));
  const order: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
  return [...unique.values()].sort((a, b) => order[a.severity] - order[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
}

/** The route checklist for these files (routes defined in them). */
export async function inventoryFor(root: string, files: string[]): Promise<RouteEntry[]> {
  const parsed = (await Promise.all(files.filter(isAuditable).map(file => parseFile(root, file)))).filter((file): file is ParsedFile => !!file);
  return routeInventory(parsed);
}
export type { RouteEntry };
