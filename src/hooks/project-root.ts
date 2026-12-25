/** Which project a hook belongs to. Node built-ins only: the CLI's fast path loads it for every hook. */
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * The GraphWard project a hook event belongs to. Hosts report the shell's current directory,
 * which moves when the agent `cd`s into a subfolder; treating that subfolder as the project
 * made every check (verification records, task contracts, readiness) miss and Stop block
 * after a passing `gw verify`. An installed project (install manifest) always wins over a folder
 * that only holds a leftover `.graphward/gw.config.json`, otherwise a child repository with an
 * abandoned config captures the session of the project that contains it. Order: the nearest
 * installed ancestor of cwd, the host's project directory, the nearest configured-only ancestor,
 * then cwd unchanged.
 */
export function resolveHookProjectRoot(cwd: string, hostProjectDir?: string): string {
  const isInstalled = (dir: string) => existsSync(path.join(dir, ".graphward", "install-manifest.json"));
  const isConfigured = (dir: string) => existsSync(path.join(dir, ".graphward", "gw.config.json"));
  // A cwd inside GraphWard's own state directory (an agent that ran `cd .graphward`) belongs to the
  // project that owns it: never treat `.graphward/` itself as a root, or telemetry and hook state
  // land in a nested `.graphward/.graphward/`.
  const resolved = path.resolve(cwd);
  const segments = resolved.split(path.sep);
  const stateIndex = segments.indexOf(".graphward");
  const start = stateIndex > 0 ? segments.slice(0, stateIndex).join(path.sep) || path.sep : resolved;
  let configured: string | undefined;
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (isInstalled(dir)) return dir;
    if (!configured && isConfigured(dir)) configured = dir;
    if (path.dirname(dir) === dir) break;
  }
  const host = hostProjectDir ? path.resolve(hostProjectDir) : undefined;
  if (host && isInstalled(host)) return host;
  if (configured) return configured;
  if (host && isConfigured(host)) return host;
  return start;
}
