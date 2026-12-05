import { createHash } from "node:crypto";
import ts from "typescript";
import type { ParsedFile, RuleFinding } from "./rules.js";

/**
 * Rules for HTTP route modules (Express-style `router.get("/path", ...middleware, handler)`),
 * written after a real-project benchmark (Actual Budget's sync server, 9 published advisories) in
 * which the peer rules found nothing: real routers apply auth once per router with
 * `app.use(sessionMiddleware)`, and only half of them do, so no 80% peer pattern exists.
 *
 * - unauthenticated-router: a router with no login check while other routers have one.
 * - admin-check-sibling: a route without the admin check other routes in its router make.
 * - sensitive-action-without-role: changing a password, secret or role with only a login check.
 * - request-to-path: a request value reaching a file path (directly or through a helper) unchecked.
 * - config-in-response: a config or secrets object sent back to the caller.
 * - prefix-without-boundary: `x.startsWith(dir)` or `startsWith(`/${a}/${b}`)` that a longer
 *   sibling name also passes.
 *
 * Several of these can be deliberate (a public router, a sign-up route), so they carry a question.
 */

const METHOD = /^(?:get|post|put|patch|delete|all)$/;
const ROUTER_FACTORY = /^(?:express|express\.Router|Router|new\s+Router|new\s+Hono|Hono)\b/;
const AUTH_MIDDLEWARE = /auth|session|jwt|passport|requireUser|isAuthenticated|ensureLoggedIn|loggedIn|protect|verifyToken/i;
const AUTH_CALL = /^(?:validate|verify|require|check|ensure|assert|get)\w*(?:session|auth|user|token|login)\w*$|^authenticate\w*$/i;
const ADMIN_CHECK = /\bis(?:Admin|Owner|SuperUser)\b|\brequire(?:Admin|Owner|Role)\b|\b(?:has|check)Role\b|\bhasPermission\b|\brequirePermission\b|\brole\s*[!=]==?\s*['"`]?\w*admin|['"`]admin['"`]\s*[!=]==?\s*[\w.]*role/i;
const SENSITIVE_ACTION = /^(?:change|reset|set|update|delete|remove|transfer|rotate)\w*(?:password|secret|role|owner|admin|credential)\w*$/i;
const CONFIGISH = /config|secret|credential|private_?key|client_?secret/i;
const REQUEST_VALUE = /^(?:req|request)\.(?:headers|params|query|body|cookies)\b|^(?:req|request)\.(?:get|header)\(/;
const PATH_SINK = /^(?:path\.)?(?:join|resolve)$|^(?:fs|fsp|fs\.promises|promises)\.\w+$|^(?:readFile|writeFile|readFileSync|writeFileSync|createReadStream|createWriteStream|unlink|unlinkSync|rm|rmSync|mkdir|appendFile|copyFile|rename|stat|access|open)$|\.(?:sendFile|download)$/;
const CHECKED = (name: string) => new RegExp(`\\.test\\(\\s*${name}\\b|\\b${name}\\.(?:includes|match|search)\\(|\\b(?:isValid|validate|sanitize|assert|check)\\w*\\(\\s*${name}\\b|\\bbasename\\(\\s*${name}\\b|\\bis(?:UUID|Uuid|Safe)\\w*\\(\\s*${name}\\b`);

interface Route {
  file: string;
  line: number;
  method: string;
  path: string;
  name: string;
  middleware: string[];
  handler?: ts.FunctionLikeDeclaration;
  text: string;
}

interface RouterModule {
  file: string;
  parsed: ParsedFile;
  moduleAuth: string[];
  moduleAdmin: boolean;
  /** Sub-routers mounted with `use("/path", other)`. */
  mounts: number;
  routes: Route[];
}

const hash = (rule: string, file: string, symbol: string, text: string) =>
  createHash("sha1").update(`${rule}\n${file}\n${symbol}\n${text.replace(/\s+/g, " ").trim()}`).digest("hex").slice(0, 16);
const lineOf = (source: ts.SourceFile, node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
const calleeName = (call: ts.CallExpression, source: ts.SourceFile) => call.expression.getText(source).replace(/\s+/g, "");
const lastName = (text: string) => text.replace(/^.*\./, "");

function routerModules(files: ParsedFile[]): RouterModule[] {
  const modules: RouterModule[] = [];
  for (const parsed of files) {
    const { source } = parsed;
    const routers = new Set<string>();
    const findRouters = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isCallExpression(node.initializer) || ts.isNewExpression(node.initializer)) && ROUTER_FACTORY.test(node.initializer.getText(source))) routers.add(node.name.text);
      node.forEachChild(findRouters);
    };
    findRouters(source);
    if (!routers.size) continue;
    const module: RouterModule = { file: parsed.file, parsed, moduleAuth: [], moduleAdmin: false, mounts: 0, routes: [] };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && routers.has(node.expression.expression.text)) {
        const method = node.expression.name.text;
        if (method === "use") {
          if (node.arguments.length >= 2 && ts.isStringLiteralLike(node.arguments[0])) module.mounts += 1;
          for (const argument of node.arguments) {
            const text = argument.getText(source);
            if (ts.isStringLiteralLike(argument)) continue;
            if (AUTH_MIDDLEWARE.test(text)) module.moduleAuth.push(text);
            if (ADMIN_CHECK.test(text)) module.moduleAdmin = true;
          }
        } else if (METHOD.test(method) && node.arguments.length >= 2 && ts.isStringLiteralLike(node.arguments[0])) {
          const last = node.arguments[node.arguments.length - 1];
          const handler = ts.isArrowFunction(last) || ts.isFunctionExpression(last) ? last : undefined;
          const middleware = node.arguments.slice(1, -1).map(argument => argument.getText(source));
          const routePath = node.arguments[0].text;
          module.routes.push({ file: parsed.file, line: lineOf(source, node), method: method.toUpperCase(), path: routePath, name: `${method.toUpperCase()} ${routePath}`, middleware, handler, text: node.getText(source) });
        }
      }
      node.forEachChild(visit);
    };
    visit(source);
    if (module.routes.length) modules.push(module);
  }
  return modules;
}

/** Calls made in a handler body, by name. */
function callsIn(node: ts.Node, source: ts.SourceFile): Array<{ name: string; call: ts.CallExpression }> {
  const calls: Array<{ name: string; call: ts.CallExpression }> = [];
  const visit = (child: ts.Node) => {
    if (ts.isCallExpression(child)) calls.push({ name: calleeName(child, source), call: child });
    child.forEachChild(visit);
  };
  visit(node);
  return calls;
}

const routeAuthed = (route: Route, source: ts.SourceFile) =>
  route.middleware.some(text => AUTH_MIDDLEWARE.test(text)) || (route.handler ? callsIn(route.handler, source).some(({ name }) => AUTH_CALL.test(lastName(name))) : false);
const routeAdmin = (route: Route) => route.middleware.some(text => ADMIN_CHECK.test(text)) || (route.handler ? ADMIN_CHECK.test(route.handler.getText()) : false);

/** Project functions that build a file path from one of their parameters: name → parameter indexes. */
function pathHelpers(files: ParsedFile[]): Map<string, number[]> {
  const helpers = new Map<string, number[]>();
  for (const { source } of files) {
    const visit = (node: ts.Node) => {
      const fn = ts.isFunctionDeclaration(node) && node.name ? { name: node.name.text, fn: node as ts.FunctionLikeDeclaration }
        : ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) ? { name: node.name.text, fn: node.initializer as ts.FunctionLikeDeclaration } : undefined;
      if (fn?.fn.body) {
        const params = fn.fn.parameters.map(parameter => ts.isIdentifier(parameter.name) ? parameter.name.text : "");
        const used = new Set<number>();
        for (const { name, call } of callsIn(fn.fn.body, source)) {
          if (!/^(?:path\.)?(?:join|resolve)$/.test(name)) continue;
          call.arguments.forEach(argument => params.forEach((param, index) => { if (param && new RegExp(`\\b${param}\\b`).test(argument.getText(source))) used.add(index); }));
        }
        if (used.size) helpers.set(fn.name, [...used]);
      }
      node.forEachChild(visit);
    };
    visit(source);
  }
  return helpers;
}

/** Local names in a handler holding a request value: `const id = req.headers["x-id"]`, `const { id } = req.params`. */
function requestNames(handler: ts.FunctionLikeDeclaration, source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = node.initializer.getText(source).replace(/\s+/g, "");
      const fromRequest = REQUEST_VALUE.test(init) || [...names].some(name => new RegExp(`^(?:decodeURIComponent\\(|String\\()?${name}\\b`).test(init));
      if (fromRequest) {
        if (ts.isIdentifier(node.name)) names.add(node.name.text);
        else if (ts.isObjectBindingPattern(node.name)) node.name.elements.forEach(element => ts.isIdentifier(element.name) && names.add(element.name.text));
      }
    }
    node.forEachChild(visit);
  };
  if (handler.body) visit(handler.body);
  return names;
}

export function routeRules(files: ParsedFile[]): RuleFinding[] {
  const findings: RuleFinding[] = [];
  const add = (finding: Omit<RuleFinding, "fingerprint" | "category"> & { category?: RuleFinding["category"]; text: string }) => {
    const { text, ...rest } = finding;
    findings.push({ category: "security", ...rest, fingerprint: hash(rest.rule, rest.file, rest.symbol, text) });
  };
  const modules = routerModules(files);
  const helpers = pathHelpers(files);
  const authed = modules.filter(module => module.moduleAuth.length || module.routes.some(route => routeAuthed(route, module.parsed.source)));
  const usual = [...new Set(authed.flatMap(module => module.moduleAuth))];

  for (const module of modules) {
    const { source } = module.parsed;
    // 1. A router with no login check anywhere, when other routers have one.
    // The root app that mounts the routers usually serves only health and info routes of its own.
    if (authed.length >= 2 && !authed.includes(module) && module.mounts < 2) {
      const names = module.routes.map(route => `\`${route.name}\``);
      const listed = names.slice(0, 4).join(", ") + (names.length > 4 ? ` and ${names.length - 4} more` : "");
      add({
        rule: "unauthenticated-router", severity: "high", file: module.file, line: module.routes[0].line, symbol: module.file,
        title: `${module.routes.length} route${module.routes.length === 1 ? "" : "s"} in ${module.file} have no login check, unlike ${authed.length} other routers`,
        detail: `${listed} run for anyone who can reach the server. ${authed.length} other routers check the session${usual.length ? ` (\`${usual[0]}\`)` : ""}.`,
        evidence: [{ path: module.file, line: module.routes[0].line, note: names.slice(0, 4).join(", ") }, ...authed.slice(0, 2).map(other => ({ path: other.file, line: other.routes[0].line, note: other.moduleAuth[0] ? `uses ${other.moduleAuth[0]}` : "checks the session in its handlers" }))],
        ask: `Routes in ${module.file} (${listed}) have no login check, while ${authed.length} other routers check the session. Are they public on purpose, or does something in front of them check it?`,
        text: names.join(","),
      });
    }
    // 2. A route without the admin check its router siblings make.
    // Only where admin checks are the rule in the router (at least half its routes), not the exception.
    const admin = module.routes.filter(route => routeAdmin(route));
    if (!module.moduleAdmin && admin.length && admin.length * 2 >= module.routes.length) {
      for (const route of module.routes) {
        if (admin.includes(route) || !route.handler) continue;
        add({
          rule: "admin-check-sibling", severity: "medium", file: module.file, line: route.line, symbol: route.name,
          title: `\`${route.name}\` has no admin check, unlike \`${admin[0].name}\` in the same router`,
          detail: `Any signed-in user can call it; ${admin.length} other route${admin.length === 1 ? "" : "s"} in ${module.file} check for an admin first.`,
          evidence: [{ path: module.file, line: route.line, note: route.name }, { path: module.file, line: admin[0].line, note: `${admin[0].name} checks for an admin` }],
          ask: `\`${route.name}\` in ${module.file} has no admin check, while \`${admin[0].name}\` in the same router has one. Should any signed-in user be able to call it?`,
          text: route.text,
        });
      }
    }
    for (const route of module.routes) {
      if (!route.handler) continue;
      const calls = callsIn(route.handler, source);
      // 3. Changing a password, secret or role with only a login check.
      const sensitive = calls.find(({ name }) => SENSITIVE_ACTION.test(lastName(name)));
      if (sensitive && !module.moduleAdmin && !routeAdmin(route)) {
        add({
          rule: "sensitive-action-without-role", severity: "high", file: module.file, line: lineOf(source, sensitive.call), symbol: route.name,
          title: `\`${route.name}\` calls \`${sensitive.name}\` with no admin or owner check`,
          detail: "Any caller who gets past the login check (any user, in a multi-user setup) can do it.",
          evidence: [{ path: module.file, line: lineOf(source, sensitive.call), note: sensitive.call.getText(source).slice(0, 100) }],
          ask: `\`${route.name}\` in ${module.file} lets any signed-in user call \`${sensitive.name}\`. Should it be limited to an admin or the owner?`,
          text: sensitive.call.getText(source),
        });
      }
      // 4. A request value reaching a file path unchecked.
      const tainted = requestNames(route.handler, source);
      const body = route.handler.getText(source);
      const reported = new Set<number>();
      for (const { name, call } of calls) {
        const helper = helpers.get(lastName(name));
        if (!PATH_SINK.test(name) && !helper) continue;
        // join/resolve take path parts; fs calls and sendFile take the path first (then the data).
        const args = helper ? helper.map(index => call.arguments[index]).filter(Boolean) : /^(?:path\.)?(?:join|resolve)$/.test(name) ? [...call.arguments] : call.arguments.slice(0, 1);
        for (const argument of args) {
          // fs.writeFile(helper(id)): the helper call is reported instead.
          if (!helper && ts.isCallExpression(argument) && helpers.has(lastName(calleeName(argument, source)))) continue;
          const text = argument.getText(source);
          const value = REQUEST_VALUE.test(text.replace(/\s+/g, "")) ? text : [...tainted].find(candidate => new RegExp(`\\b${candidate}\\b`).test(text));
          if (!value) continue;
          const before = body.slice(0, call.getStart(source) - route.handler.getStart(source));
          if (tainted.has(value) && CHECKED(value).test(before)) continue;
          if (reported.has(lineOf(source, call))) break;
          reported.add(lineOf(source, call));
          add({
            rule: "request-to-path", severity: "high", file: module.file, line: lineOf(source, call), symbol: route.name,
            title: `\`${value}\` from the request reaches \`${name}\` (a file path) unchecked`,
            detail: `In \`${route.name}\`, a value like \`../../etc/x\` would be used as part of a file path${helper ? ` (\`${name}\` joins it into a path)` : ""}. Check it against a strict pattern (an ID format) first.`,
            evidence: [{ path: module.file, line: lineOf(source, call), note: call.getText(source).slice(0, 100) }],
            text: call.getText(source),
          });
          break;
        }
      }
      // 5. A config or secrets object sent back.
      for (const { name, call } of calls) {
        if (!/^res\.(?:send|json)$|\.(?:send|json)$/.test(name) || !/^res\b/.test(name)) continue;
        const sent: string[] = [];
        const collect = (node: ts.Node) => {
          // The value itself, not a property name, a method's receiver (`config.get("mode")`) or a flag (`isConfigured`).
          const receiver = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node;
          const key = (ts.isPropertyAssignment(node.parent) || ts.isPropertyAccessExpression(node.parent)) && node.parent.name === node;
          if (ts.isIdentifier(node) && CONFIGISH.test(node.text) && !receiver && !key && !/^(?:is|has|can|should)[A-Z]/.test(node.text)) sent.push(node.text);
          node.forEachChild(collect);
        };
        call.arguments.forEach(collect);
        if (!sent.length) continue;
        add({
          rule: "config-in-response", severity: "medium", file: module.file, line: lineOf(source, call), symbol: route.name,
          title: `\`${route.name}\` sends \`${sent[0]}\` back to the caller`,
          detail: "A configuration or secrets object often holds credentials (a client secret, an API key) that should never leave the server.",
          evidence: [{ path: module.file, line: lineOf(source, call), note: call.getText(source).slice(0, 100) }],
          ask: `\`${route.name}\` in ${module.file} returns \`${sent[0]}\`. Can it contain secrets such as a client secret or API key, and who can call this route?`,
          text: call.getText(source),
        });
      }
    }
  }

  // 6. Prefix checks with no boundary, anywhere.
  for (const parsed of files) {
    const { source } = parsed;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "startsWith" && node.arguments[0]) {
        const receiver = node.expression.expression.getText(source);
        const argument = node.arguments[0];
        const argText = argument.getText(source);
        const containment = /path|file|dir|target|full/i.test(receiver) && ((ts.isCallExpression(argument) && /^(?:path\.)?(?:resolve|join|normalize)$/.test(calleeName(argument, source))) || (ts.isIdentifier(argument) && /dir|root|base|folder/i.test(argument.text)));
        const openTemplate = /path|url|href|pathname|route/i.test(receiver) && ts.isTemplateExpression(argument) && argument.templateSpans.length > 0 && argument.templateSpans[argument.templateSpans.length - 1].literal.text === "";
        if (containment || openTemplate) {
          add({
            rule: "prefix-without-boundary", severity: "medium", file: parsed.file, line: lineOf(source, node), symbol: receiver,
            title: `\`${receiver}.startsWith(${argText.length > 50 ? `${argText.slice(0, 47)}...` : argText})\` has no boundary after the prefix`,
            detail: containment
              ? "A sibling directory whose name starts the same way (`/data/files-other`) passes the check. Compare against the directory plus a path separator."
              : "A longer name with the same start (`/repos/owner/name-other`) passes the check. Require a `/` (or the end of the string) after the prefix.",
            evidence: [{ path: parsed.file, line: lineOf(source, node), note: node.getText(source).slice(0, 100) }],
            text: node.getText(source),
          });
        }
      }
      node.forEachChild(visit);
    };
    visit(source);
  }
  return findings;
}

