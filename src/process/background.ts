import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostEnv } from "./host-env.js";

/**
 * Where a detached background process runs. Windows keeps a process's working directory locked, so
 * a job started inside the project would stop the user from moving or deleting it. Jobs get the
 * project as an argument instead.
 */
export function backgroundCwd(): string {
  const home = os.homedir();
  return home && existsSync(home) ? home : os.tmpdir();
}

/** The environment for such a job: a provider home given relative to the project stays there. */
export function backgroundEnv(root: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...hostEnv(), ...extra };
  for (const name of ["GW_PROVIDER_HOME", "EI_PROVIDER_HOME"]) if (env[name]) env[name] = path.resolve(root, env[name]!);
  return env;
}
