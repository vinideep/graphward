/**
 * What a request is about: a command, a service (HTTP), a screen, or a library. The questions a
 * request leaves open depend on it: exit codes and `--json` mean nothing for a web page.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

export type Surface = "command" | "service" | "screen" | "library";

const COMMAND = /\b(?:subcommand|cli|command[- ]line|terminal|stdout|stderr|exit (?:codes?|status)|commands?\b(?! palette)|(?<!feature )flags?)\b|(?:^|[\s`])--[a-z][\w-]+|`[a-z][\w-]*(?: [a-z][\w-]*){1,3}`/i;
const SCREEN = /\b(?:button|page|screen|form|modal|dialog|sidebar|navbar|tooltip|spinner|theme|dark mode|layout|icon|toast|dropdown|checkbox|widget|dashboard|banner|animation|ui|ux)\b/i;
const SERVICE = /\b(?:endpoint|rest|graphql|webhook|http|api|route|status codes?)\b|\b(?:GET|POST|PUT|PATCH|DELETE) \//i;

const SCREEN_FILE = /\.(?:tsx|jsx|vue|svelte|astro|html|css|scss|swift|dart|storyboard|xib)$/i;
const COMMAND_CODE = /\bprocess\.argv\b|\bsys\.argv\b|\bargparse\b|\b(?:import|from) (?:click|typer)\b|["'](?:commander|yargs|cac)["']|\bclap::|spf13\/cobra|\bflag\.Parse\(/;
const SERVICE_CODE = /@(?:app|router|api|bp|blueprint)\.(?:get|post|put|patch|delete|route)\b|\bAPIRouter\b|@(?:RestController|Controller|GetMapping|PostMapping)\b|\b(?:app|router|server|fastify)\.(?:get|post|put|patch|delete)\(\s*["'`]\/|\bNextRequest\b|\burlpatterns\b/;

async function text(file: string): Promise<string> { return readFile(file, "utf8").catch(() => ""); }

/** The manifest closest to `file`, looking up to the project folder (which may hold several projects). */
async function nearestManifest(root: string, file: string): Promise<{ npm?: { bin?: unknown; dependencies?: object; devDependencies?: object }; python?: string } | undefined> {
  for (let directory = path.posix.dirname(file); ; directory = path.posix.dirname(directory)) {
    const npm = await text(path.join(root, directory, "package.json"));
    if (npm) { try { return { npm: JSON.parse(npm) }; } catch { return undefined; } }
    const python = await text(path.join(root, directory, "pyproject.toml")) || await text(path.join(root, directory, "requirements.txt"));
    if (python) return { python };
    if (directory === "." || directory === "/" || directory === "") return undefined;
  }
}

const UI_PACKAGE = /^(?:react|react-dom|react-native|vue|svelte|next|nuxt|expo|astro|solid-js|preact|@angular\/core)$/;
const packages = (npm: { dependencies?: object; devDependencies?: object }) => Object.keys({ ...npm.dependencies, ...npm.devDependencies });

/** The request's own words decide; then the files it is about; then their project. */
export async function requestSurface(root: string, request: string, files: string[] = []): Promise<Surface> {
  if (COMMAND.test(request)) return "command";
  const near = files.filter(file => !/(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.|(?:^|\/)test_/.test(file)).slice(0, 5);
  const manifest = await nearestManifest(root, near[0] ?? "package.json");
  // "Page" and "form" are also words in a command-line tool that has no screens.
  const commandOnly = !!manifest?.npm?.bin && !packages(manifest.npm).some(name => UI_PACKAGE.test(name)) && !near.some(file => SCREEN_FILE.test(file));
  if (SCREEN.test(request) && !commandOnly) return "screen";
  if (SERVICE.test(request)) return "service";
  if (near.length && SCREEN_FILE.test(near[0])) return "screen";
  const code = (await Promise.all(near.map(file => text(path.join(root, file))))).join("\n");
  if (SERVICE_CODE.test(code)) return "service";
  if (COMMAND_CODE.test(code)) return "command";
  if (manifest?.npm) {
    if (manifest.npm.bin) return "command";
    const names = packages(manifest.npm);
    if (names.some(name => UI_PACKAGE.test(name))) return "screen";
    if (names.some(name => /^(?:express|fastify|koa|hono|@nestjs\/core|@hapi\/hapi)$/.test(name))) return "service";
  } else if (manifest?.python) {
    if (/^\s*\[(?:project\.scripts|tool\.poetry\.scripts)\]/m.test(manifest.python)) return "command";
    if (/\b(?:fastapi|flask|django|starlette|aiohttp|sanic)\b/i.test(manifest.python)) return "service";
  }
  return "library";
}
