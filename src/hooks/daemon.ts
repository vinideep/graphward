/**
 * The warm hook process: one per user, build, Node binary and GraphWard flag set (the socket name
 * encodes them, see daemon-client.ts). It answers hook requests with the same runHook the cold path
 * uses, keeping modules, the TypeScript compiler and parsed graphs loaded between hooks.
 *
 * Requests run concurrently and never touch process.env or the working directory: everything a
 * hook needs from its caller (stdin, cwd, the host's project directory) comes with the request.
 * It exits after IDLE_MS without a request, and on any uncaught error (clients then run cold).
 */
import { withHostEnv } from "../process/host-env.js";
import { chmodSync, unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DaemonRequest, DaemonResponse } from "./daemon-client.js";

const IDLE_MS = 15 * 60_000;
/** Largest request accepted (a hook payload with a big tool response). */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;

export async function answer(request: DaemonRequest): Promise<DaemonResponse> {
  const { runHook, normalizeInput, isHookEvent, isHookHost, resolveHookProjectRoot } = await import("./index.js");
  if (!isHookEvent(request.event)) return { exitCode: 0 };
  const event = request.event;
  const host = request.host !== undefined && isHookHost(request.host) ? request.host : "claude-code";
  const payload = normalizeInput(host, request.stdin);
  const root = request.root !== undefined ? path.resolve(request.cwd, request.root) : resolveHookProjectRoot(payload.cwd ?? request.cwd, request.projectDir);
  const result = await withHostEnv(request.env, () => runHook(event, root, payload, host));
  return { stdout: result.stdout, exitCode: result.exitCode };
}

export async function serve(socket: string): Promise<net.Server> {
  // Load the hooks before the first request, so even that one is warm.
  await import("./index.js");
  let idle: NodeJS.Timeout;
  const server = net.createServer(connection => {
    resetIdle();
    let data = "";
    connection.setEncoding("utf8");
    connection.on("error", () => {});
    connection.on("data", chunk => {
      data += chunk;
      if (data.length > MAX_REQUEST_BYTES) { connection.destroy(); return; }
      const end = data.indexOf("\n");
      if (end < 0) return;
      let request: DaemonRequest;
      try { request = JSON.parse(data.slice(0, end)) as DaemonRequest; } catch { connection.destroy(); return; }
      data = "";
      answer(request)
        .then(response => connection.end(`${JSON.stringify(response)}\n`))
        .catch(() => connection.destroy()) // the client runs the hook cold
        .finally(resetIdle);
    });
  });
  const close = () => { server.close(); try { unlinkSync(socket); } catch { /* gone */ } };
  function resetIdle() {
    clearTimeout(idle);
    idle = setTimeout(close, IDLE_MS);
    idle.unref?.();
  }
  await listen(server, socket);
  try { chmodSync(socket, 0o600); } catch { /* best effort; the client also checks the owner */ }
  resetIdle();
  server.on("close", () => clearTimeout(idle));
  return server;
}

/** Listens on `socket`, taking over a stale file from a daemon that died, but never a live daemon's. */
async function listen(server: net.Server, socket: string): Promise<void> {
  const attempt = () => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => { server.off("error", reject); resolve(); });
  });
  try { await attempt(); return; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
  }
  const live = await new Promise<boolean>(resolve => {
    const probe = net.createConnection(socket);
    probe.on("connect", () => { probe.destroy(); resolve(true); });
    probe.on("error", () => resolve(false));
  });
  if (live) throw Object.assign(new Error("another daemon serves this socket"), { code: "EADDRINUSE" });
  try { unlinkSync(socket); } catch { /* raced with another starter */ }
  await attempt();
}

function isEntrypoint(): boolean {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isEntrypoint()) {
  const socket = process.argv[2];
  if (!socket) process.exit(2);
  // An error the hooks did not catch leaves this process in an unknown state: stop serving, and
  // the next client runs cold and starts a fresh daemon.
  const fail = () => { try { unlinkSync(socket); } catch { /* gone */ } process.exit(1); };
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  serve(socket).catch(() => process.exit(0)); // another daemon won the race, or no socket: nothing to do
}
