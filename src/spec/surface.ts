/**
 * What a request is about: a command, a service (HTTP), a screen, or a library. The questions a
 * request leaves open depend on it: exit codes and `--json` mean nothing for a web page.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

export type Surface = "command" | "service" | "screen" | "library";

/** Words that can only be about a command-line tool. */
const COMMAND = /\b(?:(?:management|artisan|console) commands?|(?:npm|pnpm|yarn|package) scripts?|rake tasks?|subcommands?|cli|command[- ]line|stdout|stderr|exit (?:codes?|status(?:es)?))\b|`[a-z][\w-]*(?: [\w-]+){1,3}` (?:command|prints|exits)\b|(?:^|[\s`(])--[a-z][\w-]+[`)]* (?:flag|option|switch|argument)\b|\b(?:flag|option|switch|argument) `?--[a-z]/i;
/** `--json`. In a web project it can be a CSS variable. */
const OPTION = /(?:^|[\s`(])--[a-z][\w-]+/i;
/** Also said of voice commands, Command+K, "flag this order", or any words in backticks: the project decides. */
const MAYBE_COMMAND = /(?<!\b(?:voice|slash|chat|bot|menu|keyboard|editor|sql) )\bcommands?\b(?!\s*(?:\+|-\w\b|palette|pattern|bus|handler|queue|key))|\bterminal\b|\b(?:an?|the|this|that|new|optional|extra|boolean|no|with)(?: (?!feature|red|country|national)[\w`-]+)? flags?\b|`[a-z][\w-]*(?: [a-z][\w-]*){1,3}`/i;

/** "Add a command to clean old orders" asks for one in a web project too. */
const ADDS_COMMAND = /\b(?:add|create|write|implement|build|provide|introduce|need|want)\s+(?:an?|another|one)\s+(?:new\s+)?(?!(?:voice|slash|chat|bot|menu|keyboard|editor|sql)\s)(?:`[^`]+`\s+|[\w-]+\s+)?command\s+(?:to|that|which|for)\b/i;
/** "Add an API that returns…", "add an API route for…". Reading from an API, or showing its status, asks for something else. */
const ADDS_API = /\b(?:add|create|build|expose|provide|write|implement|introduce|need|want)\s+(?:(?:an?|another|some|the)\s+)?(?:new\s+)?(?:[\w-]+\s+)?apis?(?:\s+(?:routes?|handlers?|methods?))?\b(?=\s*(?:$|[.,:;(]|(?:to(?! (?:the|our|my|an?|this|that|each|every|all)\b)|that|which|for|so|where|with|returning|and)\b))/i;

const SERVICE = /\b(?:endpoints?|graphql|webhooks?|status codes?|rest(?:ful)? (?:api|interface|service))\b/i;
const SERVICE_EXACT = /\bREST(?:ful)?\b|\b(?:GET|POST|PUT|PATCH|DELETE)\s+`?\//;
const MAYBE_SERVICE = /\b(?:http|(?<!public )api|routes?)\b/i;
const SCREEN = /\b(?:buttons?|pages?(?! (?:of|size|numbers?|per|breaks?|counts?|ranges?|faults?)\b)|screens?|forms?(?! (?:of|data|feeds?|factors?|letters?)\b)|modals?|dialogs?|sidebar|navbar|tooltips?|spinners?|themes?|dark mode|layouts?|icons?|toasts?|dropdowns?|checkbox(?:es)?|widgets?|dashboards?|banners?|animations?|ui|ux)\b/i;

const SCREEN_FILE = /\.(?:tsx|jsx|vue|svelte|astro|html|css|scss|swift|dart|storyboard|xib)$|(?:Activity|Fragment|Screen|Dialog|Composable)\.(?:kt|java)$|(?:^|\/)res\/(?:layout|menu|navigation)[\w-]*\/[^/]+\.xml$/;
const COMMAND_CODE = /\bprocess\.argv\b|\bsys\.argv\b|\bargparse\b|\b(?:import|from) (?:click|typer)\b|["'](?:commander|yargs|cac)["']|\bclap::|spf13\/cobra|\bflag\.Parse\(/;
const SERVICE_CODE = /@(?:app|router|api|bp|blueprint)\.(?:get|post|put|patch|delete|route)\b|\bAPIRouter\b|@(?:RestController|Controller|GetMapping|PostMapping)\b|\b(?:app|router|server|fastify)\.(?:get|post|put|patch|delete)\(\s*["'`]\/|\bNextRequest\b|\burlpatterns\b/;

const UI_PACKAGE = /^(?:react|react-dom|react-native|vue|svelte|next|nuxt|expo|astro|solid-js|preact|@angular\/core)$/;
const SERVICE_PACKAGE = /^(?:express|fastify|koa|hono|@nestjs\/core|@hapi\/hapi)$/;

async function text(file: string): Promise<string> { return readFile(file, "utf8").catch(() => ""); }

/** What the manifest closest to `file` says the project is, looking up to the project folder (which may hold several projects). */
async function projectKind(root: string, file: string): Promise<{ command: boolean; screen: boolean; service: boolean }> {
  const none = { command: false, screen: false, service: false };
  for (let directory = path.posix.dirname(file); ; directory = path.posix.dirname(directory)) {
    const read = (name: string) => text(path.join(root, directory, name));
    const npm = await read("package.json");
    if (npm) {
      try {
        const { bin, dependencies, devDependencies } = JSON.parse(npm) as { bin?: unknown; dependencies?: object; devDependencies?: object };
        const names = Object.keys({ ...dependencies, ...devDependencies });
        return { command: !!bin, screen: names.some(name => UI_PACKAGE.test(name)), service: names.some(name => SERVICE_PACKAGE.test(name)) };
      } catch { return none; }
    }
    const python = await read("pyproject.toml") || await read("requirements.txt");
    if (python) return {
      command: /^\s*\[(?:project\.scripts|tool\.poetry\.scripts)\]/m.test(python) || /^\s*["']?(?:click|typer)\b/im.test(python),
      screen: false, service: /\b(?:fastapi|flask|django|starlette|aiohttp|sanic)\b/i.test(python),
    };
    const gradle = await read("build.gradle.kts") || await read("build.gradle");
    // The top build file of an Android project only names the plugin; its app module is a screen too.
    if (/\bcom\.android\.|\bandroid[.-](?:application|library)\b|^\s*android\s*\{/m.test(gradle)) return { ...none, screen: true };
    if (directory === "." || directory === "/" || directory === "") return none;
  }
}

/** The request's own words decide; then the files it is about; then their project. */
export async function requestSurface(root: string, request: string, files: string[] = []): Promise<Surface> {
  if (COMMAND.test(request)) return "command";
  const near = files.filter(file => !/(?:^|\/)(?:tests?|__tests__|androidTest)\/|\.(?:test|spec)\.|(?:^|\/)test_/.test(file)).slice(0, 5);
  const project = await projectKind(root, near[0] ?? "package.json");
  const code = await Promise.all(near.map(file => text(path.join(root, file))));
  const isScreen = (index: number) => index < near.length && (SCREEN_FILE.test(near[index]) || /@Composable\b/.test(code[index]));
  const screens = project.screen || near.some((_, index) => isScreen(index));
  const service = project.service || code.some(source => SERVICE_CODE.test(source));
  // "Page" and "form" are also words in a command-line tool that has no screens.
  const commandOnly = !screens && !service && (project.command || code.some(source => COMMAND_CODE.test(source)));

  if (OPTION.test(request) && !screens) return "command";
  // "An endpoint for the dashboard", "a page that lists webhooks": what is named first is asked for.
  const named = [SERVICE, SERVICE_EXACT, ADDS_API].map(pattern => request.search(pattern)).filter(index => index >= 0), shown = commandOnly ? -1 : request.search(SCREEN);
  const command = project.command || service || !screens ? request.search(ADDS_COMMAND) : -1;
  if (command >= 0 && [...named, shown].every(index => index < 0 || command < index)) return "command";
  if (named.length && (shown < 0 || Math.min(...named) < shown)) return "service";
  if (shown >= 0) return "screen";
  if (commandOnly) return "command";
  if (isScreen(0)) return "screen";
  if (MAYBE_COMMAND.test(request) && (project.command || !screens && !service)) return "command";
  if (MAYBE_SERVICE.test(request) || code.some(source => SERVICE_CODE.test(source))) return "service";
  if (code.some(source => COMMAND_CODE.test(source)) || project.command) return "command";
  return project.screen ? "screen" : project.service ? "service" : "library";
}
