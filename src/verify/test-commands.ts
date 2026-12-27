/**
 * How a required check command can be narrowed to chosen test files. Only runners that accept
 * test paths as operands are recognised; anything else keeps running in full.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { quoteFileArguments } from "../runtime/invocation.js";

export interface NarrowableCommand {
  /** Project-relative directory the command runs in ("" = project root). */
  dir: string;
  accepts(file: string): boolean;
  /** The command running only `files` (project-relative). */
  narrow(files: string[]): string;
}

const JS_FILE = /\.[cm]?[jt]sx?$/;
const PYTEST_VALUE_OPTIONS = new Set(["-p", "-n", "-k", "-m", "-c", "-o", "-W", "--maxfail", "--timeout", "--durations", "--tb", "--color", "--log-level", "--cov", "--cov-report", "--cov-config", "--rootdir", "--import-mode"]);

/** A `{files}` template for a package.json script that is one plain test runner. */
export function scriptTemplate(script: string): string | undefined {
  if (/[;&|`$<>]/.test(script)) return undefined; // composite scripts need an explicit template
  if (/^node(?:\s+--[\w=-]+)*\s+--test(?:\s|$)/.test(script)) {
    // Keep the runner and its flags; drop the script's own file/directory/glob operands.
    const words = script.trim().split(/\s+/);
    const flags = words.slice(1).filter(word => word.startsWith("--"));
    return ["node", ...flags, "{files}"].join(" ");
  }
  if (/^vitest(?:\s+run)?(?:\s|$)/.test(script)) return "npx vitest run {files}";
  if (/^jest(?:\s|$)/.test(script)) return "npx jest --runTestsByPath {files}";
  return undefined;
}

/** Splits `cd DIR && rest`; undefined for a directory that leaves the project or needs expansion. */
function splitDirectory(command: string): { dir: string; prefix: string; rest: string } | undefined {
  const match = command.trim().match(/^cd\s+(?:"([\w@.+/ -]+)"|'([\w@.+/ -]+)'|([\w@.+/-]+))\s*&&\s*(.+)$/s);
  if (!match) return { dir: "", prefix: "", rest: command.trim() };
  const raw = match[1] ?? match[2] ?? match[3];
  const dir = path.posix.normalize(raw).replace(/\/$/, "").replace(/^\.$/, "");
  if (path.posix.isAbsolute(dir) || dir.split("/").includes("..")) return undefined;
  return { dir, prefix: command.trim().slice(0, command.trim().length - match[4].length), rest: match[4].trim() };
}

/** True when every argument after `pytest` is an option, so appended paths are the only selection. */
function pytestTakesPaths(rest: string): boolean {
  if (/[;&|`<>()]|\$\(/.test(rest)) return false;
  const match = rest.match(/(?:^|[\s/\\"'])pytest["']?(?=\s|$)(.*)$/s);
  if (!match) return false;
  // Only environment assignments and an interpreter (`python -m`) or runner may precede pytest.
  const head = rest.slice(0, rest.length - match[1].length).trim();
  const words = head.split(/\s+/);
  while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) words.shift();
  const invocation = words.join(" ");
  if (!/^(?:["']?[^\s"']*pytest["']?|["']?[^\s"']*python[\d.]*["']?\s+-m\s+pytest|(?:uv|poetry|pipenv|pdm|hatch)\s+run\s+(?:python\s+-m\s+)?pytest)$/.test(invocation)) return false;
  const args = match[1].trim().split(/\s+/).filter(Boolean);
  for (let index = 0; index < args.length; index++) {
    if (/["']/.test(args[index])) return false; // quoted values are not tokenised here
    if (!args[index].startsWith("-") || args[index] === "--") return false;
    if (PYTEST_VALUE_OPTIONS.has(args[index])) index++;
  }
  return true;
}

/** How `command` can run a subset of its tests, or undefined when it must run whole. */
export async function narrowableCommand(root: string, command: string): Promise<NarrowableCommand | undefined> {
  const split = splitDirectory(command);
  if (!split) return undefined;
  const { dir, prefix, rest } = split;
  const inside = (file: string) => !dir || file.startsWith(`${dir}/`);
  const quoted = (files: string[]) => quoteFileArguments(files.map(file => dir ? file.slice(dir.length + 1) : file));
  if (pytestTakesPaths(rest)) return { dir, accepts: file => inside(file) && file.endsWith(".py"), narrow: files => `${prefix}${rest} ${quoted(files)}` };
  const script = rest.match(/^(?:npm|pnpm|yarn)\s+(?:run\s+)?([\w:.-]+)$/)?.[1];
  if (!script) return undefined;
  try {
    const scripts = (JSON.parse(await readFile(path.join(root, dir, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
    const template = scriptTemplate((scripts[script] ?? "").trim());
    if (!template) return undefined;
    const before = scripts[`pre${script}`] ? `npm run pre${script} && ` : ""; // npm runs it before the script
    return { dir, accepts: file => inside(file) && JS_FILE.test(file), narrow: files => `${prefix}${before}${template.replace("{files}", () => quoted(files))}` };
  } catch { return undefined; }
}
