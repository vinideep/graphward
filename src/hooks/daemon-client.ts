/**
 * Thin client for the warm hook process. Every host hook starts a Node process; loading GraphWard's
 * hook modules on each one cost ~40 ms before any work, and per-edit work reloaded the TypeScript
 * compiler (~0.3 s) and re-parsed the graph. A per-user daemon keeps them loaded; this client only
 * forwards stdin over a Unix socket and prints the answer.
 *
 * It imports Node built-ins only, so trying the daemon costs about nothing. Anything unexpected
 * (no daemon, a timeout, a bad answer) returns undefined and the caller runs the hook cold, as
 * before; it also starts a daemon then, so the next hook is warm.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface DaemonRequest {
  v: 1;
  event: string;
  host?: string;
  root?: string;
  stdin: string;
  /** The client's working directory, for root resolution when the payload has no cwd. */
  cwd: string;
  /** CLAUDE_PROJECT_DIR as the host set it for this hook. */
  projectDir?: string;
  /**
   * The client's environment, for the processes this hook starts (src/process/host-env.ts). The
   * socket is the user's own (0600, owner-checked), so it never leaves their account.
   */
  env?: Record<string, string | undefined>;
}

export interface DaemonResponse { stdout?: string; exitCode: number }

/** Events the daemon serves. Stop is left cold: it may run tests for minutes, and ends the turn anyway. */
const WARM_EVENTS = new Set(["session-start", "user-prompt-submit", "pre-tool-use", "post-tool-use", "subagent-start"]);

/** How long a warm answer may take before the hook runs cold instead (the context pack caps itself at 15 s). */
const ANSWER_TIMEOUT_MS = 20_000;

const distRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Environment the hooks read: a client whose flags differ gets its own daemon. */
function envFingerprint(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).filter(name => /^(?:GRAPHWARD_|GW_)/.test(name) && env[name] !== undefined).sort().map(name => `${name}=${env[name]}`).join("\n");
}

function generation(): string | undefined {
  try { return JSON.parse(readFileSync(path.join(distRoot, "runtime-identity.json"), "utf8")).generation; } catch { return undefined; }
}

/** Per-user socket path for this build, install location, Node binary and flag set; undefined where the daemon is not used. */
export function daemonSocketPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.platform === "win32" || typeof process.getuid !== "function") return undefined;
  if (env.GRAPHWARD_NO_HOOK_DAEMON === "1" || env.NODE_TEST_CONTEXT) return undefined;
  const build = generation();
  if (!build) return undefined;
  // The install location too: two copies of one build (a benchmark's frozen copy and the checkout
  // it came from) each load their own lazily imported modules, so they never share a daemon.
  const key = createHash("sha256").update([build, distRoot, process.execPath, process.version, envFingerprint(env)].join("\0")).digest("hex").slice(0, 16);
  // XDG_RUNTIME_DIR is private to the user on Linux; macOS's TMPDIR is too.
  const dir = env.XDG_RUNTIME_DIR || os.tmpdir();
  const socket = path.join(dir, `gwh-${process.getuid()}-${key}.sock`);
  // Unix socket paths are limited to 104 bytes on macOS (108 on Linux): too long means run cold.
  return Buffer.byteLength(socket) <= 103 ? socket : undefined;
}

/** A socket another user owns (or not a socket at all) is never trusted with hook output. */
function ownedSocket(socket: string): boolean {
  try {
    const info = lstatSync(socket);
    return info.isSocket() && info.uid === process.getuid?.();
  } catch { return false; }
}

/**
 * The daemon's answer to one hook, or undefined to run it cold. `missing` reports that no daemon
 * listens, so the caller can start one.
 */
export async function askDaemon(request: DaemonRequest, env: NodeJS.ProcessEnv = process.env): Promise<{ response?: DaemonResponse; missing: boolean }> {
  if (!WARM_EVENTS.has(request.event)) return { missing: false };
  const socket = daemonSocketPath(env);
  if (!socket) return { missing: false };
  if (!ownedSocket(socket)) return { missing: true };
  return new Promise(resolve => {
    let settled = false;
    let data = "";
    const done = (value: { response?: DaemonResponse; missing: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection.destroy();
      resolve(value);
    };
    const connection = net.createConnection(socket);
    const timer = setTimeout(() => done({ missing: false }), ANSWER_TIMEOUT_MS);
    connection.setEncoding("utf8");
    connection.on("connect", () => connection.write(`${JSON.stringify(request)}\n`));
    connection.on("data", chunk => {
      data += chunk;
      const end = data.indexOf("\n");
      if (end < 0) return;
      try {
        const parsed = JSON.parse(data.slice(0, end)) as DaemonResponse;
        done(typeof parsed.exitCode === "number" ? { response: parsed, missing: false } : { missing: false });
      } catch { done({ missing: false }); }
    });
    connection.on("error", (error: NodeJS.ErrnoException) => done({ missing: error.code === "ECONNREFUSED" || error.code === "ENOENT" }));
    connection.on("close", () => done({ missing: false }));
  });
}

/** Starts a detached daemon for this socket; it outlives this hook and serves the next ones. */
export function startDaemon(env: NodeJS.ProcessEnv = process.env): void {
  const socket = daemonSocketPath(env);
  if (!socket) return;
  try {
    // The host's per-hook project directory is sent with each request, never inherited.
    const { CLAUDE_PROJECT_DIR: _projectDir, ...rest } = env;
    const child = spawn(process.execPath, [path.join(distRoot, "hooks/daemon.js"), socket], { detached: true, windowsHide: true, stdio: "ignore", env: rest, cwd: os.homedir() });
    child.on("error", () => {});
    child.unref();
  } catch { /* best effort: hooks keep running cold */ }
}
