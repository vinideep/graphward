/**
 * GraphWard as a Claude Code plugin. The npm package is the plugin: scripts/build-plugin.mjs writes
 * `.claude-plugin/plugin.json` and `plugin/skills/` next to `dist/`.
 *
 * A plugin installed for the user runs in every project they open, and beside a project's own
 * GraphWard files. So it does nothing until the project is set up, and nothing where the project's
 * own hooks or MCP server work; otherwise notes and test runs would come twice.
 * Node built-ins only: the CLI's fast path loads this for every hook.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHookProjectRoot } from "../hooks/project-root.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** True when Claude Code started this process for this plugin, not for another one or a project's settings. */
export function runsAsPlugin(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.CLAUDE_PLUGIN_ROOT) return false;
  try { return realpathSync(env.CLAUDE_PLUGIN_ROOT) === realpathSync(packageRoot); } catch { return false; }
}

/** The project's file starts a GraphWard program that exists on this machine (a clone names another one's). */
function starts(file: string, program: RegExp): boolean {
  try {
    const values: string[] = [];
    JSON.stringify(JSON.parse(readFileSync(file, "utf8")), (_key, value) => { if (typeof value === "string") values.push(value); return value; });
    return values.some(value => { const found = program.exec(value); return !!found && existsSync(found[1]); });
  } catch { return false; }
}

const HOOK_PROGRAM = /["']([^"']+[\\/]dist[\\/]cli[\\/]index\.js)["'] hook /;
const MCP_PROGRAM = /^(.+[\\/]dist[\\/]mcp[\\/]cli\.js)$/;

/** Whether the plugin has work to do in this project. */
export function pluginServes(part: "hooks" | "mcp", root: string): boolean {
  if (!existsSync(path.join(root, ".graphward", "install-manifest.json"))) return false;
  if (part === "mcp") return !starts(path.join(root, ".mcp.json"), MCP_PROGRAM);
  return !["settings.json", "settings.local.json"].some(name => starts(path.join(root, ".claude", name), HOOK_PROGRAM));
}

/** The project of a hook call, from the payload Claude Code sent. */
export function pluginHookIsIdle(stdin: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!runsAsPlugin(env)) return false;
  let cwd: unknown;
  try { cwd = JSON.parse(stdin).cwd; } catch { /* the hook itself reports a bad payload */ }
  return !pluginServes("hooks", resolveHookProjectRoot(typeof cwd === "string" ? cwd : process.cwd(), env.CLAUDE_PROJECT_DIR));
}
