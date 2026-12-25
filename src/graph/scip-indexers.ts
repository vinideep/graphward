/**
 * Runs the SCIP indexers installed on this machine, so their call edges reach the graph without
 * anyone running them by hand. TKT-037 taught graph builds to read `index.scip` but left running
 * an indexer to the user, and no index ever appeared. TypeScript and JavaScript projects with a
 * tsconfig already get compiler-resolved calls; the languages here get calls by name only
 * (Python's `obj.method()` resolves only when the method name is unique; Java, Go and Rust get
 * none), which a SCIP indexer resolves with the language's own types.
 *
 * Each indexer writes `.graphward/scip/<tool>.scip`, which graph builds already read. It runs only
 * when the project has files in its languages and its index is older than the newest of them, and
 * only from explicit builds (`gw map`, initialize, setup): never inside a hook. A missing tool, a
 * failure or a timeout leaves the graph as it was.
 */
import { constants, existsSync } from "node:fs";
import { access, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../process/replace-file.js";
import { runProcess } from "../process/index.js";
import { hostEnv } from "../process/host-env.js";
import { quoteFileArguments } from "../runtime/invocation.js";

interface Indexer {
  tool: string;
  languages: RegExp;
  /** Arguments for writing the index to `output` from the project root. */
  args: (output: string) => string[];
}

const INDEXERS: Indexer[] = [
  { tool: "scip-python", languages: /\.py$/i, args: output => ["index", ".", "--output", output] },
  { tool: "scip-java", languages: /\.(?:java|kt|scala)$/i, args: output => ["index", "--output", output] },
  { tool: "scip-go", languages: /\.go$/i, args: output => ["--output", output] },
  { tool: "rust-analyzer", languages: /\.rs$/i, args: output => ["scip", ".", "--output", output] },
];

export interface ScipIndexerRun { tool: string; output: string; ok: boolean; skipped?: "current" | "not-installed"; detail?: string; elapsedMs: number }

/** The executable named `tool` on PATH (or in the project's node_modules/.bin), if any. */
async function findExecutable(tool: string, root: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const dirs = [path.join(root, "node_modules", ".bin"), ...(env.PATH ?? "").split(path.delimiter).filter(Boolean)];
  const names = process.platform === "win32" ? [`${tool}.cmd`, `${tool}.exe`, tool] : [tool];
  for (const dir of dirs) for (const name of names) {
    const candidate = path.join(dir, name);
    try { await access(candidate, constants.X_OK); if ((await stat(candidate)).isFile()) return candidate; } catch { /* not here */ }
  }
  return undefined;
}

/**
 * Runs each installed indexer whose languages the project has (`files`: project-relative source
 * paths) and whose index is missing or older than those files. `timeoutMs` bounds each indexer.
 */
export async function runScipIndexers(root: string, files: string[], options: { timeoutMs?: number } = {}): Promise<ScipIndexerRun[]> {
  const env = hostEnv();
  const runs: ScipIndexerRun[] = [];
  for (const indexer of INDEXERS) {
    const own = files.filter(file => indexer.languages.test(file));
    if (!own.length) continue;
    const started = Date.now();
    const output = path.join(root, ".graphward", "scip", `${indexer.tool}.scip`);
    const executable = await findExecutable(indexer.tool, root, env);
    if (!executable) { runs.push({ tool: indexer.tool, output, ok: false, skipped: "not-installed", elapsedMs: 0 }); continue; }
    let newest = 0;
    for (const file of own) { try { newest = Math.max(newest, (await stat(path.join(root, file))).mtimeMs); } catch { /* deleted */ } }
    try { if ((await stat(output)).mtimeMs >= newest) { runs.push({ tool: indexer.tool, output, ok: true, skipped: "current", elapsedMs: 0 }); continue; } } catch { /* no index yet */ }
    await mkdir(path.dirname(output), { recursive: true });
    // Written beside the target and renamed, so a half-written index is never read.
    const partial = `${output}.partial`;
    await rm(partial, { force: true });
    // npm installs these tools as .cmd files, which only cmd.exe can start.
    const start = /\.cmd$/i.test(executable)
      ? { command: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${quoteFileArguments([executable, ...indexer.args(partial)], "win32")}"`], windowsVerbatimArguments: true }
      : { command: executable, args: indexer.args(partial) };
    const result = await runProcess({ ...start, cwd: root, env, timeoutMs: options.timeoutMs ?? 180_000, maxBuffer: 16 * 1024 * 1024 })
      .catch(error => ({ exitCode: 1, stdout: "", stderr: String(error), timedOut: false }));
    // Some versions ignore --output and write index.scip in the working directory.
    const fallback = path.join(root, "index.scip");
    const wroteFallback = async () => { try { return (await stat(fallback)).mtimeMs >= started; } catch { return false; } };
    const written = existsSync(partial) ? partial : (await wroteFallback()) ? fallback : undefined;
    if (result.exitCode === 0 && written) {
      await replaceFile(written, output);
      runs.push({ tool: indexer.tool, output, ok: true, elapsedMs: Date.now() - started });
    } else {
      await rm(partial, { force: true });
      const detail = result.timedOut ? "timed out" : `exit ${result.exitCode}: ${String(result.stderr ?? "").trim().split("\n").slice(-1)[0] ?? ""}`;
      runs.push({ tool: indexer.tool, output, ok: false, detail, elapsedMs: Date.now() - started });
    }
  }
  return runs;
}
