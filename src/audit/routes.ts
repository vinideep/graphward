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
const ROUTE_KEY = /^(GET|POST|PUT|PATCH|DELETE)\s+\//i;
const ROUTER_FACTORY = /^(?:express|express\.Router|Router|new\s+Router|new\s+Hono|Hono)\b/;
const AUTH_MIDDLEWARE = /auth|session|jwt|passport|requireUser|isAuthenticated|ensureLoggedIn|loggedIn|protect|verifyToken/i;
const AUTH_CALL = /^(?:validate|verify|require|check|ensure|assert)\w*(?:session|auth|user|token|login)\w*$|^authenticate\w*$|^get(?:Session|CurrentUser|AuthUser|AuthenticatedUser)$/i;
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
    const module: RouterModule = { file: parsed.file, parsed, moduleAuth: [], moduleAdmin: false, mounts: 0, routes: [] };
    // Route maps: `{ "GET /orders/:id": (user, params) => ... }`.
    const maps = (node: ts.Node) => {
      if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.name) && ROUTE_KEY.test(node.name.text) && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
        const [method, routePath] = node.name.text.split(/\s+/, 2);
        module.routes.push({ file: parsed.file, line: lineOf(source, node), method: method.toUpperCase(), path: routePath, name: `${method.toUpperCase()} ${routePath}`, middleware: [], handler: node.initializer, text: node.getText(source) });
      }
      node.forEachChild(maps);
    };
    maps(source);
    if (!routers.size) { if (module.routes.length) modules.push(module); continue; }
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


/** A resource ID taken from the request: `fileId`, `id`, `group_id`. */
const ID_NAME = /^(?:id|[a-z][\w]*?(?:Id|_id|ID))$/;
/** Comparing a record with the caller: `file.owner === userId`, `canAccess(user, file)`. */
const OWNER_CHECK = /\bowner(?:_?id|Id)?\b\s*[!=]==?|[!=]==?\s*[\w.]*\bowner(?:_?id|Id)?\b|\b(?:can|has)(?:Access|Edit|Read|Write|Manage)\w*\(|\bauthori[sz]e\w*\(|\bcheck(?:Access|Owner|Permission)\w*\(|\bisOwner\b/i;
const SHARED_ACCESS = /user_access|\bshared\b|collaborat|\bmember(?:ship)?s?\b|grantee|\bsharedWith\b/i;
const DESTROY = /delete|remove|destroy|reset|wipe|purge|revoke|(?:create|rotate|re)-?key/i;
const USER_FLAG = /\b(enabled|disabled|is_?active|is_?disabled|active|locked|banned|suspended|deleted_?at|blocked)\b/i;
const LOGIN_FN = /login|sign_?in|authenticat|finali[sz]e|callback|grant/i;
const SESSION_FN = /^(?:validate|verify|get|find|load|check|lookup|read)\w*Session\w*$|^session\w*(?:Valid|Check)\w*$/i;

export interface RouteEntry {
  /** `src/app-sync.ts POST /reset-user-file` */
  key: string;
  file: string;
  line: number;
  route: string;
  /** Where the login check is: for the whole router, on this route, or nowhere. */
  login: "router" | "route" | "none";
  role: boolean;
  /** Record IDs the route takes from the request. */
  ids: string[];
  ownerCheck: boolean;
  action: "read" | "change" | "destroy";
  /** Hash of the route's code: a review counts until the code changes. */
  hash: string;
}

const routeIds = (route: Route, source: ts.SourceFile): string[] => {
  if (!route.handler) return [];
  const names = [...requestNames(route.handler, source)];
  // Route-map handlers get them as parameters: `(user, { id }) =>`.
  for (const parameter of route.handler.parameters) if (ts.isObjectBindingPattern(parameter.name)) parameter.name.elements.forEach(element => ts.isIdentifier(element.name) && names.push(element.name.text));
  const direct = [...route.handler.getText(source).matchAll(/\b(?:req|request)\.(?:params|query|body|headers)(?:\.(\w+)|\[['"]([\w-]+)['"]\])/g)].map(match => match[1] ?? match[2]);
  return [...new Set([...names, ...direct])].filter(name => ID_NAME.test(name) || /-id$/i.test(name));
};
/** Taking a member out of a group or collection changes who has access; it destroys no record. */
const MEMBERSHIP = /remove[_-]?(?:users?|groups?|members?|memberships?)\b|leave\b/i;
const routeAction = (route: Route): RouteEntry["action"] => MEMBERSHIP.test(route.path) ? "change" : DESTROY.test(route.path) || (route.method === "DELETE") ? "destroy" : route.method === "GET" ? "read" : "change";

/** Every route in the project, with what guards it: the audit's checklist. */
export function routeInventory(files: ParsedFile[]): RouteEntry[] {
  return routerModules(files).flatMap(module => module.routes.map(route => {
    const { source } = module.parsed;
    const login = module.moduleAuth.length ? "router" : routeAuthed(route, source) ? "route" : "none";
    const body = route.handler?.getText(source) ?? "";
    return {
      key: `${module.file} ${route.name}`, file: module.file, line: route.line, route: route.name, login,
      role: module.moduleAdmin || routeAdmin(route), ids: routeIds(route, source), ownerCheck: OWNER_CHECK.test(body),
      action: routeAction(route), hash: hash("route", module.file, route.name, route.text),
    } satisfies RouteEntry;
  }));
}

/**
 * Who may act on which record:
 * - missing-ownership-check: routes that act on a record ID from the request with no check that
 *   the record belongs to the caller, in a project that does check ownership elsewhere;
 * - shared-access-destroys: a destructive route whose check lets shared users through;
 * - session-ignores-user-flag: login rejects disabled (locked, banned...) users but the session
 *   check does not, so their existing sessions keep working.
 */
export function accessRules(files: ParsedFile[]): RuleFinding[] {
  const findings: RuleFinding[] = [];
  const modules = routerModules(files);
  const entries = new Map(routeInventory(files).map(entry => [entry.key, entry]));
  const projectChecksOwners = [...entries.values()].some(entry => entry.ownerCheck);
  for (const module of modules) {
    const { source } = module.parsed;
    const unchecked = new Map<Route, string[]>();
    const checked: Route[] = [];
    for (const route of module.routes) {
      const entry = entries.get(`${module.file} ${route.name}`)!;
      if (entry.ownerCheck && entry.ids.length) checked.push(route);
      // A destructive route that lets shared users through.
      const body = route.handler?.getText(source) ?? "";
      if (route.handler && routeAction(route) === "destroy" && SHARED_ACCESS.test(body)) {
        findings.push({
          rule: "shared-access-destroys", category: "security", severity: "high", file: module.file, line: route.line, symbol: route.name,
          title: `\`${route.name}\` lets users with shared access ${route.path.replace(/^\//, "").split(/[-/]/)[0] || "change"} it, not only the owner`,
          detail: "The check accepts shared or member access for a destructive action. Shared users usually may use a record, not delete, reset or re-key it.",
          evidence: [{ path: module.file, line: route.line, note: route.name }],
          ask: `\`${route.name}\` in ${module.file} accepts shared access for a destructive action. Who may do this: the owner only, or shared users too?`,
          fingerprint: hash("shared-access-destroys", module.file, route.name, route.text),
        });
      }
      if (!entry.ids.length || entry.ownerCheck || entry.role || entry.login === "none" || !route.handler) continue;
      // The ID must be used (passed to a call), not only validated or echoed.
      const used = entry.ids.filter(id => callsIn(route.handler!, source).some(({ name, call }) => !/^(?:res|console)\.|^typeof$/.test(name) && call.arguments.some(argument => new RegExp(`\\b${id}\\b`).test(argument.getText(source)))));
      if (used.length) unchecked.set(route, used);
    }
    if (!projectChecksOwners) continue;
    if (!unchecked.size) continue;
    // One finding per router: the routes, and the IDs each takes.
    const routes = [...unchecked.keys()];
    const ids = [...new Set([...unchecked.values()].flat())];
    const idText = ids.map(id => `\`${id}\``).join(" / ");
    const names = routes.map(route => `\`${route.name}\``);
    const listed = names.slice(0, 5).join(", ") + (names.length > 5 ? ` and ${names.length - 5} more` : "");
    const example = checked.find(route => route.handler && ids.some(id => new RegExp(`\\b${id}\\b`).test(route.handler!.getText(source)))) ?? checked[0];
    const plural = routes.length === 1 ? "route" : "routes";
    findings.push({
      rule: "missing-ownership-check", category: "security", severity: "high", file: module.file, line: routes[0].line, symbol: `${module.file} ownership`,
      title: `${routes.length} ${plural} in ${module.file} act on a ${idText} from the request without checking it belongs to the caller`,
      detail: `${listed} check that the caller is signed in, not that the record is theirs, so any user who knows or guesses another user's ${idText} can use it${example ? `; \`${example.name}\` does check the owner` : ""}.`,
      evidence: [{ path: module.file, line: routes[0].line, note: names.slice(0, 5).join(", ") }, ...(example ? [{ path: module.file, line: example.line, note: `${example.name} checks the owner` }] : [])],
      ask: `${listed} in ${module.file} act on any ${idText} a signed-in user sends, without checking the record is theirs${example ? ` (\`${example.name}\` checks the owner)` : ""}. Who may use them on someone else's record: nobody (owner only), users it is shared with, or anyone signed in?`,
      fingerprint: hash("missing-ownership-check", module.file, "ownership", routes.map(route => route.text).join("\n")),
    });
  }

  // Login checks a user flag that the session check never looks at.
  const functions: Array<{ name: string; file: string; line: number; body: string; calls: string[] }> = [];
  for (const parsed of files) {
    const { source } = parsed;
    const visit = (node: ts.Node) => {
      const named = ts.isFunctionDeclaration(node) && node.name ? { name: node.name.text, fn: node as ts.FunctionLikeDeclaration }
        : ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) ? { name: node.name.text, fn: node.initializer as ts.FunctionLikeDeclaration }
        : ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) ? { name: node.name.text, fn: node as ts.FunctionLikeDeclaration } : undefined;
      if (named?.fn.body) functions.push({ name: named.name, file: parsed.file, line: lineOf(source, node), body: named.fn.body.getText(source), calls: callsIn(named.fn.body, source).map(({ name }) => lastName(name)) });
      node.forEachChild(visit);
    };
    visit(source);
  }
  const byName = new Map<string, typeof functions>();
  for (const fn of functions) byName.set(fn.name, [...(byName.get(fn.name) ?? []), fn]);
  // Flags checked as a condition at login: `enabled = 1` in SQL, `user.disabled`, `!user.active`.
  const loginFlags = new Map<string, { name: string; file: string; line: number }>();
  for (const fn of functions.filter(fn => LOGIN_FN.test(fn.name))) {
    for (const match of fn.body.matchAll(new RegExp(USER_FLAG.source, "gi"))) {
      const flag = match[1].toLowerCase();
      // A condition on a user: `FROM users WHERE ... enabled = 1`, `if (!user.active)`.
      const around = fn.body.slice(Math.max(0, match.index! - 80), match.index! + flag.length + 40);
      if (/\buser/i.test(around) && /=\s*[01]\b|[!=]==?|\bWHERE\b|\bAND\b|!\s*[\w.]*$|\bif\s*\(/i.test(around) && !loginFlags.has(flag)) loginFlags.set(flag, fn);
    }
  }
  const sessionFns = functions.filter(fn => SESSION_FN.test(fn.name));
  if (loginFlags.size && sessionFns.length) {
    // What a session check reads: its own body and the functions it calls (one hop).
    const reach = (fn: typeof functions[number]) => [fn.body, ...fn.calls.flatMap(name => (byName.get(name) ?? []).map(callee => callee.body))].join("\n");
    // The plainest name: validateSession over validateSessionMiddleware.
    const checker = [...sessionFns].sort((a, b) => Number(/^validate/i.test(b.name)) - Number(/^validate/i.test(a.name)) || a.name.length - b.name.length)[0];
    const seen = sessionFns.map(reach).join("\n");
    for (const [flag, login] of loginFlags) {
      if (new RegExp(`\\b${flag}\\b`, "i").test(seen)) continue;
      findings.push({
        rule: "session-ignores-user-flag", category: "security", severity: "high", file: checker.file, line: checker.line, symbol: checker.name,
        title: `Sessions stay valid for disabled users: \`${login.name}\` checks \`${flag}\`, but \`${checker.name}\` never does`,
        detail: `Turning \`${flag}\` off stops new logins only; a user who already has a session keeps using it until it expires.`,
        evidence: [{ path: checker.file, line: checker.line, note: `${checker.name} does not read ${flag}` }, { path: login.file, line: login.line, note: `${login.name} checks ${flag}` }],
        ask: `Login (\`${login.name}\`) rejects users by \`${flag}\`, but \`${checker.name}\` does not, so a disabled user's existing sessions keep working. Should disabling a user end their sessions too?`,
        fingerprint: hash("session-ignores-user-flag", checker.file, checker.name, `${flag}\n${checker.body}`),
      });
      break;
    }
  }
  return findings;
}
