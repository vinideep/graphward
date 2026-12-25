/**
 * Warm CCE search. Every `cce search` starts Python and loads the embedding model again (~1.2 s
 * per prompt). This keeps one worker per index generation alive between hook processes: CCE's own
 * interpreter runs a small script that loads CCE's retriever once and answers queries on a unix
 * socket (~15 ms per search), then exits after 10 idle minutes.
 *
 * Everything here is an optimisation. If the worker cannot start, cannot import CCE's modules (a
 * different CCE release), or does not answer in time, the caller runs the CLI search as before.
 * The worker searches its own copy of the index, so project artifacts are never written.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface WarmHit { path: string; startLine: number; endLine: number; score?: number }

const IDLE_SECONDS = 600;

const WORKER_SOURCE = String.raw`
import asyncio, json, os, shutil, sys
socket_path, storage, model, idle = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
from context_engine.storage.local_backend import LocalBackend
from context_engine.indexer.embedder import Embedder
from context_engine.retrieval.retriever import HybridRetriever
try:
    from context_engine.integration.mcp_server import _is_cce_config
except Exception:
    _is_cce_config = lambda path: False

async def main():
    retriever = HybridRetriever(backend=LocalBackend(base_path=storage), embedder=Embedder(model_name=model))
    await retriever.retrieve("warm up", top_k=1)
    loop = asyncio.get_running_loop()
    last = [loop.time()]
    lock = asyncio.Lock()

    async def handle(reader, writer):
        last[0] = loop.time()
        try:
            request = json.loads(await reader.readline())
            async with lock:
                results = await retriever.retrieve(request["query"], top_k=int(request.get("top_k", 40)))
            hits = []
            for r in results:
                if _is_cce_config(r.file_path):
                    continue
                confidence = r.metadata.get("confidence") if isinstance(r.metadata, dict) else None
                hits.append({"path": r.file_path, "startLine": r.start_line, "endLine": r.end_line,
                             "score": confidence if isinstance(confidence, (int, float)) else None})
            writer.write((json.dumps({"hits": hits}) + "\n").encode())
        except Exception as error:
            writer.write((json.dumps({"error": str(error)}) + "\n").encode())
        try:
            await writer.drain()
        finally:
            writer.close()
        last[0] = loop.time()

    if os.path.exists(socket_path):
        os.unlink(socket_path)
    server = await asyncio.start_unix_server(handle, path=socket_path)
    os.chmod(socket_path, 0o600)
    try:
        while loop.time() - last[0] < idle:
            await asyncio.sleep(5)
    finally:
        server.close()
        for target in (socket_path,):
            try: os.unlink(target)
            except OSError: pass
        shutil.rmtree(os.path.dirname(storage.rstrip("/")), ignore_errors=True)

asyncio.run(main())
`;

/** CCE's interpreter, read from the `cce` launcher script's exec line. */
async function cceInterpreter(executable: string): Promise<string | undefined> {
  try {
    const head = (await readFile(executable, "utf8")).slice(0, 2000);
    return /exec'?\s+'([^']*\/python[0-9.]*)'/.exec(head)?.[1];
  } catch {
    return undefined;
  }
}

export function workerSocket(identity: string): string {
  return path.join(os.tmpdir(), `gw-cce-${createHash("sha256").update(identity).digest("hex").slice(0, 16)}.sock`);
}

/** One request; undefined on any failure or after `timeoutMs`. */
export function queryWorker(socket: string, query: string, topK: number, timeoutMs: number): Promise<WarmHit[] | undefined> {
  return new Promise(resolve => {
    let settled = false;
    let data = "";
    const done = (value: WarmHit[] | undefined) => { if (!settled) { settled = true; clearTimeout(timer); connection.destroy(); resolve(value); } };
    const connection = net.createConnection(socket);
    const timer = setTimeout(() => done(undefined), timeoutMs);
    connection.on("connect", () => connection.write(`${JSON.stringify({ query, top_k: topK })}\n`));
    connection.on("data", chunk => {
      data += chunk.toString("utf8");
      if (!data.includes("\n")) return;
      try {
        const parsed = JSON.parse(data.slice(0, data.indexOf("\n"))) as { hits?: WarmHit[] };
        done(Array.isArray(parsed.hits) ? parsed.hits : undefined);
      } catch { done(undefined); }
    });
    connection.on("error", () => done(undefined));
    connection.on("close", () => done(undefined));
  });
}

/**
 * Starts a detached worker for this index generation unless one is already listening. Returns
 * at once; the worker is usable for the next search (model load takes about a second).
 */
export async function ensureWorker(options: { identity: string; executable: string; partitionPath: string; env: NodeJS.ProcessEnv }): Promise<void> {
  if (process.platform === "win32") return; // the worker listens on a Unix socket, which Python has no support for there
  // Off on request, and inside a test runner unless a test opts in (a worker outlives the test).
  if (process.env.GRAPHWARD_CCE_WORKER === "0" || (process.env.NODE_TEST_CONTEXT && process.env.GRAPHWARD_CCE_WORKER !== "1")) return;
  const socket = workerSocket(options.identity);
  if (await queryWorker(socket, "ping", 1, 300) !== undefined) return;
  const python = await cceInterpreter(options.executable);
  if (!python) return;
  // A start marker stops concurrent hooks from each copying the index and starting a worker.
  const marker = `${socket}.starting`;
  try {
    const started = Number(await readFile(marker, "utf8"));
    if (Date.now() - started < 30_000) return;
  } catch { /* no recent start */ }
  await writeFile(marker, String(Date.now())).catch(() => {});
  const home = await mkdtemp(path.join(os.tmpdir(), "gw-cce-worker-"));
  try {
    const storage = path.join(home, "storage");
    await cp(options.partitionPath, storage, { recursive: true });
    const script = path.join(home, "worker.py");
    await writeFile(script, WORKER_SOURCE);
    const child = spawn(python, [script, socket, storage, "BAAI/bge-small-en-v1.5", String(IDLE_SECONDS)], { detached: true, windowsHide: true, stdio: "ignore", env: options.env });
    child.on("error", () => {});
    child.unref();
  } catch {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}
