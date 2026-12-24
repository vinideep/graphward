import { existsSync } from "node:fs";
import os from "node:os";

/**
 * Where a detached background process runs. Windows keeps a process's working directory locked, so
 * a job started inside the project would stop the user from moving or deleting it. Jobs get the
 * project as an argument instead.
 */
export function backgroundCwd(): string {
  const home = os.homedir();
  return home && existsSync(home) ? home : os.tmpdir();
}
