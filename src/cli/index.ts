#!/usr/bin/env node
/**
 * Thin CLI entry. Host hooks run on every prompt and tool call, so `hook` takes a fast path that
 * loads only the hooks module; every other command loads the full CLI (app.ts) on demand. Loading
 * all commands eagerly cost ~140 ms per hook invocation.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export { createPromptOverwrite } from "./prompt-overwrite.js";

/** Parses exactly `hook <event> [--host <host>|--host=<host>] [root]`; anything else uses the full CLI. */
export function parseHookArgs(args: string[]): { event: string; host?: string; root?: string } | undefined {
  if (args[0] !== "hook" || !args[1] || args[1].startsWith("-")) return undefined;
  const parsed: { event: string; host?: string; root?: string } = { event: args[1] };
  for (let index = 2; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--host" && args[index + 1] && !args[index + 1].startsWith("-")) parsed.host = args[++index];
    else if (arg.startsWith("--host=")) parsed.host = arg.slice("--host=".length);
    else if (!arg.startsWith("-") && parsed.root === undefined) parsed.root = arg;
    else return undefined;
  }
  return parsed;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function runHookFast(args: { event: string; host?: string; root?: string }): Promise<void> {
  const stdin = await readStdin();
  if (process.env.CLAUDE_PLUGIN_ROOT && (await import("../plugin/index.js")).pluginHookIsIdle(stdin)) return;
  // The warm hook process answers most hooks without loading GraphWard here (daemon-client.ts).
  const { askDaemon, startDaemon } = await import("../hooks/daemon-client.js");
  const warm = await askDaemon({ v: 1, event: args.event, host: args.host, root: args.root, stdin, cwd: process.cwd(), projectDir: process.env.CLAUDE_PROJECT_DIR, env: process.env });
  if (warm.response) {
    if (warm.response.stdout) process.stdout.write(`${warm.response.stdout}\n`);
    process.exitCode = warm.response.exitCode;
    return;
  }
  if (warm.missing) startDaemon();
  const { runHook, normalizeInput, isHookEvent, isHookHost, resolveHookProjectRoot } = await import("../hooks/index.js");
  // Unknown event: fail safe (allow) rather than break the host session.
  if (!isHookEvent(args.event)) { process.exitCode = 0; return; }
  const host = args.host !== undefined && isHookHost(args.host) ? args.host : "claude-code";
  const payload = normalizeInput(host, stdin);
  // The host passes the project directory as cwd; honour it unless a root was named explicitly.
  const root = args.root !== undefined ? path.resolve(args.root) : resolveHookProjectRoot(payload.cwd ?? process.cwd(), process.env.CLAUDE_PROJECT_DIR);
  const result = await runHook(args.event, root, payload, host);
  if (result.stdout) process.stdout.write(`${result.stdout}\n`);
  process.exitCode = result.exitCode;
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  const hook = parseHookArgs(process.argv.slice(2));
  (hook ? runHookFast(hook) : import("./app.js").then(({ main }) => main())).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
}
