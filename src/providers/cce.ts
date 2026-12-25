import { replaceFile } from "../process/replace-file.js";
import { ensureWorker, queryWorker, workerSocket } from "./cce-worker.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile, cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { constants, existsSync } from "node:fs";
import path from "node:path";
import { collectProjectFiles, ProjectFilePolicy } from "../project-files/index.js";
import { runProcess, type ProcessRunner } from "../process/index.js";
import { hostEnv } from "../process/host-env.js";
import { backgroundCwd, backgroundEnv } from "../process/background.js";
import { PROVIDER_COMPATIBILITY } from "./compatibility.js";
import { defaultProviderHome, providerStatus } from "./manager.js";
import { computeProviderSourceSnapshot, PROVIDER_DIR, pruneProviderWorkspace, syncProviderWorkspace, toCanonicalPath } from "./workspace.js";
import type { ProviderStatus } from "./types.js";
import { loadGwConfig } from "../config/index.js";

export const CCE_DIR = `${PROVIDER_DIR}/cce`;
export const CCE_RUN_PATH = `${CCE_DIR}/run.json`;
const CCE_PROJECT = `${CCE_DIR}/project`;
const CCE_INITIALIZED = `${CCE_DIR}/initialized.json`;
const SEARCHABLE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".rb", ".java", ".kt", ".sql", ".graphql", ".proto", ".json", ".yaml", ".yml", ".toml"]);

export interface CceRunManifest {
  schemaVersion: 1;
  projectRoot?: string;
  provider: "cce";
  providerVersion: string;
  generatedAt: string;
  workspaceHash: string;
  sourceHashes: Record<string, string>;
  indexedPath: string;
  storagePath: string;
  /** Project-relative forms (written since relocation support), so a copied index can be rebased. */
  indexedPathRelative?: string;
  storagePathRelative?: string;
  /** Name of the CCE storage partition, derived from the absolute provider-project path at index time. */
  storagePartition?: string;
}

/** CCE partitions storage by a slug of the absolute provider-project path. */
function partitionSlug(location: string): string {
  return `${path.basename(location).replace(/[^a-zA-Z0-9_-]/g, "-") || "project"}-${sha256(location).slice(0, 6)}`;
}

export interface ResolvedCceIndex { indexedPath: string; storagePath: string; partition: string; originalWorkspace: string; relocated: boolean; from?: string }
/**
 * Where a CCE index lives for *this* project. An index copied from another checkout (a CI cache,
 * a fresh clone, a sandbox) carries absolute paths of where it was built; rebase them onto the
 * current root. Undefined when the rebased paths leave GraphWard's provider directory. Freshness
 * is not decided here: search checks every hit against its indexed file bytes.
 */
export function resolveCceIndex(root: string, manifest: CceRunManifest): ResolvedCceIndex | undefined {
  const canonicalRoot = toCanonicalPath(root);
  const original = manifest.projectRoot ? toCanonicalPath(manifest.projectRoot) : undefined;
  const relocated = !!original && original !== canonicalRoot;
  // Legacy manifests store absolute paths only. Every index path lives under the project's
  // `.graphward/providers/`, so read the project-relative part from that segment: it is immune to
  // symlinked prefixes (/var vs /private/var) and to the original root no longer existing.
  const marker = `${path.sep}${PROVIDER_DIR.split("/").join(path.sep)}${path.sep}`;
  const relative = (explicit: string | undefined, absolute: string) => {
    if (explicit) return explicit;
    const normalized = path.resolve(absolute);
    const at = normalized.lastIndexOf(marker);
    return at >= 0 ? normalized.slice(at + 1) : original ? path.relative(original, normalized) : undefined;
  };
  const indexedRel = relative(manifest.indexedPathRelative, manifest.indexedPath);
  const storageRel = relative(manifest.storagePathRelative, manifest.storagePath);
  if (!indexedRel || !storageRel) return undefined;
  const providerRoot = path.join(canonicalRoot, PROVIDER_DIR);
  const indexedPath = path.resolve(canonicalRoot, indexedRel);
  const storagePath = path.resolve(canonicalRoot, storageRel);
  const within = (candidate: string) => { const rel = path.relative(providerRoot, candidate); return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel); };
  if (!within(indexedPath) || !within(storagePath)) return undefined;
  return { indexedPath, storagePath, partition: manifest.storagePartition ?? partitionSlug(path.dirname(manifest.storagePath)), originalWorkspace: manifest.indexedPath, relocated, ...(relocated ? { from: original } : {}) };
}

export interface CceIndexResult {
  ok: boolean;
  degraded: boolean;
  status: ProviderStatus;
  workspaceHash?: string;
  manifestPath?: string;
  message: string;
  /** Why the index was not built, for the user; `retry` is false when trying again cannot help. */
  reason?: string;
  retry?: boolean;
  /** Another process is building it. */
  background?: boolean;
}

export interface RetrievedCodeChunk {
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  contentHash: string;
  score: number;
  provider: "cce" | "native";
  current: true;
}

export interface CodeRetrievalResult {
  chunks: RetrievedCodeChunk[];
  provider: "cce" | "native";
  providerHealth: ProviderStatus["health"];
  fallbackUsed: boolean;
  staleRejected: number;
  scopeRejected: number;
  message: string;
  invocation?: { command: string; args: string[]; indexGeneration?: string; binaryHash: string; invoked: boolean; exitCode: number; timedOut?: boolean; cached?: boolean };
}

function sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function writeAtomic(location: string, value: unknown): Promise<void> {
  const temporary = `${location}.tmp-${randomUUID()}`;
  await mkdir(path.dirname(location), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await replaceFile(temporary, location);
}

async function writeTextAtomic(location: string, value: string): Promise<void> {
  const temporary = `${location}.tmp-${randomUUID()}`;
  await mkdir(path.dirname(location), { recursive: true });
  await writeFile(temporary, value, "utf8");
  await replaceFile(temporary, location);
}

async function readJson<T>(location: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(location, "utf8")) as T; } catch { return undefined; }
}

async function sourceHashes(manifestPath: string): Promise<Record<string, string>> {
  const manifest = await readJson<{ files?: Array<{ path: string; hash: string }> }>(manifestPath);
  return Object.fromEntries((manifest?.files ?? []).map((file) => [file.path.replace(/\\/g, "/"), file.hash]));
}

/**
 * Initialize and index CCE in a GraphWard-owned disposable project. `cce init` is
 * intentionally never run in the user's repository because upstream may add
 * hooks, MCP configuration, or agent instructions.
 */
/** Everything the embedder opens besides the model itself; an interrupted download can miss any of them. */
const MODEL_FILES = ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json"];
/** Output of an index that failed because the model could not be fetched. */
const NETWORK_ERROR = /ConnectionError|ConnectTimeout|ReadTimeout|LocalEntryNotFound|ProxyError|SSLError|CERTIFICATE_VERIFY|Max retries exceeded|getaddrinfo|Name or service not known|nodename nor servname|Temporary failure in name resolution|Network is unreachable|offline mode|Cannot reach|HfHubHTTPError/i;

/** Whether a finished download of the embedding model is in the cache. */
async function embeddingModelReady(modelCache: string): Promise<boolean> {
  try {
    for (const model of await readdir(modelCache)) {
      if (!model.startsWith("models--")) continue;
      const snapshots = path.join(modelCache, model, "snapshots");
      for (const revision of await readdir(snapshots).catch(() => [] as string[])) {
        const files = await readdir(path.join(snapshots, revision)).catch(() => [] as string[]);
        // existsSync follows the link: a snapshot entry whose blob is missing is not there.
        const present = (file: string) => existsSync(path.join(snapshots, revision, file));
        if (files.some(file => file.endsWith(".onnx") && present(file)) && MODEL_FILES.every(present)) return true;
      }
    }
  } catch { /* no cache yet */ }
  return false;
}

export async function runCceIndex(
  root: string,
  options: { runner?: ProcessRunner; providerHome?: string; onProgress?: (message: string) => void; force?: boolean } = {},
): Promise<CceIndexResult> {
  const runner = options.runner ?? runProcess;
  const status = await providerStatus("cce", { runner, providerHome: options.providerHome });
  if (status.health !== "healthy" || !status.executable) {
    return { ok: false, degraded: true, status, message: `${status.message} GraphWard native scoped retrieval remains active.` };
  }
  const canonicalRoot = toCanonicalPath(root);
  // Two indexers share one workspace, and the first to finish empties it under the other.
  const job = await activeCceBackgroundJob(canonicalRoot);
  if (job && job.pid !== process.pid) return { ok: false, degraded: false, background: true, status, message: `CCE index is being built in the background (pid ${job.pid}); native scoped retrieval is active until it completes.` };
  if (!options.force) {
    // Re-indexing an unchanged source universe cost ~4 s per sync for an identical index.
    const { cceState } = await import("./project-status.js");
    const { workspaceHash } = await computeProviderSourceSnapshot(canonicalRoot);
    if ((await cceState(canonicalRoot, workspaceHash)).health === "current") {
      return { ok: true, degraded: false, status, workspaceHash, manifestPath: CCE_RUN_PATH, message: "CCE index already matches the current source; indexing skipped." };
    }
  }
  options.onProgress?.("Syncing provider workspace for CCE...");
  const project = toCanonicalPath(path.join(canonicalRoot, CCE_PROJECT));
  const workspace = await syncProviderWorkspace(canonicalRoot, `${CCE_PROJECT}/workspace`);
  await mkdir(project, { recursive: true });
  const storagePath = toCanonicalPath(path.join(project, "storage"));
  const modelCache = path.join(options.providerHome ?? defaultProviderHome(), "cce", "models");
  await mkdir(modelCache, { recursive: true });
  await writeTextAtomic(path.join(project, ".context-engine.yaml"), [
    "storage:",
    `  path: ${JSON.stringify(storagePath)}`,
    "embedding:",
    '  model: "BAAI/bge-small-en-v1.5"',
    "indexer:",
    "  watch: false",
    "  redact_secrets: true",
    "memory:",
    "  redact_pii: true",
    "",
  ].join("\n"));
  const modelReady = await embeddingModelReady(modelCache);
  const offline = (await loadGwConfig(root)).providers.offline;
  if (!modelReady && offline) return { ok: false, degraded: true, status, retry: false, reason: "The search model (about 65 MB) is not on this machine, and providers.offline is on, so it was not downloaded. To get it, set providers.offline to false in .graphward/gw.config.json and run graphward update once.", message: "The search model is not on this machine and providers.offline is on; GraphWard native scoped retrieval remains active." };
  if (!modelReady) options.onProgress?.("Code Context Engine: downloading the search model (about 65 MB, one time)...");
  const cceEnv = {
    ...hostEnv(),
    NO_COLOR: "1",
    PYTHONUNBUFFERED: "1",
    CCE_EMBED_BACKEND: "fastembed",
    CCE_FASTEMBED_CACHE_PATH: modelCache,
    HF_HUB_DISABLE_TELEMETRY: "1",
    // The model is fetched once. With it here, indexing never touches the network; without it, forcing
    // offline mode made the first index on every new machine fail.
    ...(modelReady || offline ? { HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" } : {}),
  };
  // Do not call `cce init`: upstream initialization installs its own hooks,
  // instructions, and MCP registration. GraphWard needs only the local index, so it
  // invokes the indexer directly against a nested GraphWard-owned mirror.
  options.onProgress?.("Building Code Context Engine local vector index (this may take a moment)...");
  const startTime = Date.now();
  let lastProgress = Date.now();
  const ticker = setInterval(() => {
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    if (Date.now() - lastProgress >= 15_000) {
      options.onProgress?.(`CCE indexing in progress (${elapsed}s elapsed)...`);
      lastProgress = Date.now();
    }
  }, 10_000);

  let lineBuffer = "";
  const onChunk = (chunk: string) => {
    lastProgress = Date.now();
    lineBuffer += chunk;
    const parts = lineBuffer.split(/[\r\n]+/);
    lineBuffer = parts.pop() ?? "";
    for (const line of parts) {
      const trimmed = line.trim();
      if (trimmed) {
        options.onProgress?.(`  [cce] ${trimmed}`);
      }
    }
  };

  // A detached background index blocks nobody, so it may take longer on a large or busy machine.
  const minutes = process.env.GRAPHWARD_BACKGROUND_INDEX === "1" ? 60 : 15;
  let index;
  try {
    index = await runner({
      command: status.executable,
      args: ["index", "--full", "--path", toCanonicalPath(workspace.path)],
      cwd: project,
      env: cceEnv,
      timeoutMs: minutes * 60_000,
      maxBuffer: 20 * 1024 * 1024,
      onChunk,
    });
  } finally {
    clearInterval(ticker);
    // The mirror is read only while indexing; search reads the project's own files. Left in place,
    // its copies of *.test.* and *.ts files are run twice by vitest/jest and type-checked by a
    // `**/*.ts` tsconfig. The manifest stays, so the next sync recopies only what it needs.
    await pruneProviderWorkspace(workspace.path).catch(() => undefined);
  }
  if (index.exitCode !== 0) {
    const output = (index.stderr || index.error || "unknown error").trim();
    const last = (output.split("\n").map(line => line.trim()).filter(Boolean).pop() ?? "unknown error").slice(0, 200);
    const noModel = !modelReady && !(await embeddingModelReady(modelCache));
    const reason = index.timedOut ? `Indexing was stopped after ${minutes} minutes: this project is large for it, or the computer was busy or asleep.`
      : noModel && NETWORK_ERROR.test(output) ? "The search model (about 65 MB) could not be downloaded from huggingface.co; check the network or proxy."
      : noModel && /embedding model|load model/i.test(output) ? `The search model (about 65 MB, from huggingface.co) could not be loaded; it may not have been downloaded. ${last}`
      : `Indexing failed: ${last}`;
    return { ok: false, degraded: true, reason, status: { ...status, health: "error", message: `CCE indexing failed: ${(index.stderr || index.error || "unknown error").trim().slice(-1000)}` }, workspaceHash: workspace.workspaceHash, message: "CCE index was not refreshed; GraphWard native scoped retrieval remains active." };
  }
  if ((await computeProviderSourceSnapshot(root)).workspaceHash !== workspace.workspaceHash) {
    return { ok: false, degraded: true, status: { ...status, health: "error" }, message: "Source changed during CCE indexing; no current receipt was activated." };
  }
  await writeAtomic(path.join(root, CCE_INITIALIZED), { providerVersion: PROVIDER_COMPATIBILITY.cce.version, initializedAt: new Date().toISOString(), mode: "index-only" });
  const manifest: CceRunManifest = {
    schemaVersion: 1,
    projectRoot: canonicalRoot,
    provider: "cce",
    providerVersion: PROVIDER_COMPATIBILITY.cce.version,
    generatedAt: new Date().toISOString(),
    workspaceHash: workspace.workspaceHash,
    sourceHashes: await sourceHashes(workspace.manifestPath),
    indexedPath: toCanonicalPath(workspace.path),
    storagePath,
    indexedPathRelative: path.relative(canonicalRoot, toCanonicalPath(workspace.path)).replace(/\\/g, "/"),
    storagePathRelative: path.relative(canonicalRoot, storagePath).replace(/\\/g, "/"),
    storagePartition: partitionSlug(project),
  };
  await writeAtomic(path.join(root, CCE_RUN_PATH), manifest);
  return { ok: true, degraded: false, status, workspaceHash: workspace.workspaceHash, manifestPath: CCE_RUN_PATH, message: "CCE local retrieval index is current for GraphWard's approved source universe." };
}

/**
 * Background CCE indexing. A full index of a mid-size repository takes minutes, longer than
 * an interactive preparation deadline. Killing it at the deadline discarded all progress, so
 * every later preparation restarted and timed out again: CCE never became current. Instead,
 * preparation starts one detached, single-flight job and continues with native retrieval;
 * the next preparation finds a current index.
 */
export const CCE_BACKGROUND_PATH = `${CCE_DIR}/background.json`;
export const CCE_BACKGROUND_LOG = `${CCE_DIR}/background.log`;
const CCE_BACKGROUND_STALE_MS = 30 * 60_000;
export interface CceBackgroundJob { pid: number; startedAt: string; logPath: string }

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The running background job, or undefined when none is alive (stale markers are ignored). */
export async function activeCceBackgroundJob(root: string): Promise<CceBackgroundJob | undefined> {
  try {
    const job = JSON.parse(await readFile(path.join(root, CCE_BACKGROUND_PATH), "utf8")) as CceBackgroundJob;
    if (!Number.isInteger(job.pid) || job.pid <= 0 || !Number.isFinite(Date.parse(job.startedAt))) return undefined;
    if (Date.now() - Date.parse(job.startedAt) > CCE_BACKGROUND_STALE_MS || !processAlive(job.pid)) return undefined;
    return job;
  } catch { return undefined; }
}

export async function startBackgroundCceIndex(root: string, invocation: { command: string; args: string[] }): Promise<{ started: boolean; job?: CceBackgroundJob; message: string }> {
  const canonicalRoot = toCanonicalPath(root);
  const running = await activeCceBackgroundJob(canonicalRoot);
  if (running) return { started: false, job: running, message: `CCE background indexing is already running (pid ${running.pid}, since ${running.startedAt}); native scoped retrieval is active until it completes.` };
  const { spawn } = await import("node:child_process");
  const { openSync, closeSync } = await import("node:fs");
  await mkdir(path.join(canonicalRoot, CCE_DIR), { recursive: true });
  const logPath = path.join(canonicalRoot, CCE_BACKGROUND_LOG);
  const fd = openSync(logPath, "w");
  try {
    const child = spawn(invocation.command, [...invocation.args, "providers", "index", "cce", canonicalRoot], { cwd: backgroundCwd(), detached: true, windowsHide: true, stdio: ["ignore", fd, fd], env: backgroundEnv(canonicalRoot, { GRAPHWARD_BACKGROUND_INDEX: "1" }) });
    if (!child.pid) return { started: false, message: "CCE background indexing could not be started; native scoped retrieval remains active." };
    const job: CceBackgroundJob = { pid: child.pid, startedAt: new Date().toISOString(), logPath: CCE_BACKGROUND_LOG };
    await writeAtomic(path.join(canonicalRoot, CCE_BACKGROUND_PATH), job);
    child.unref();
    return { started: true, job, message: `CCE index is being built in the background (pid ${child.pid}); native scoped retrieval is active until it completes. Progress: ${CCE_BACKGROUND_LOG}.` };
  } finally { closeSync(fd); }
}

/** Remove the marker when the finishing process owns it. */
export async function clearCceBackgroundJob(root: string, pid = process.pid): Promise<void> {
  try {
    const location = path.join(toCanonicalPath(root), CCE_BACKGROUND_PATH);
    const job = JSON.parse(await readFile(location, "utf8")) as CceBackgroundJob;
    if (job.pid === pid) await rm(location, { force: true });
  } catch { /* no marker */ }
}

function normalizeCandidatePath(root: string, workspace: string, cceProject: string, raw: string, originalWorkspace?: string): string | undefined {
  let value = raw.trim().replace(/^`|`$/g, "").replace(/\\/g, "/");
  if (!path.isAbsolute(value)) {
    value = value.replace(/^\.\//, "");
    if (value.startsWith("../workspace/")) return value.slice("../workspace/".length);
    if (value.startsWith("workspace/")) return value.slice("workspace/".length);
    // CCE reports ordinary hits relative to the indexed directory, even though
    // its process cwd is the isolated GraphWard provider project.
    if (!value.startsWith("../")) return value;
  }
  let absolute: string;
  if (path.isAbsolute(value)) absolute = path.resolve(value);
  else absolute = path.resolve(cceProject, value);
  // A relocated index reports paths under the workspace where it was built, which no longer
  // exists here: map them before canonicalisation resolves real paths.
  if (originalWorkspace) {
    const fromOriginal = path.relative(path.resolve(originalWorkspace), absolute);
    if (fromOriginal && !fromOriginal.startsWith("..") && !path.isAbsolute(fromOriginal)) return fromOriginal.replace(/\\/g, "/");
  }
  absolute = toCanonicalPath(absolute);
  const normalizedWorkspace = toCanonicalPath(workspace);
  const normalizedRoot = toCanonicalPath(root);
  if (absolute === normalizedWorkspace || absolute.startsWith(`${normalizedWorkspace}${path.sep}`) || absolute.startsWith(`${normalizedWorkspace}/`)) {
    return path.relative(normalizedWorkspace, absolute).replace(/\\/g, "/");
  }
  if (absolute === normalizedRoot || absolute.startsWith(`${normalizedRoot}${path.sep}`) || absolute.startsWith(`${normalizedRoot}/`)) {
    const relative = path.relative(normalizedRoot, absolute).replace(/\\/g, "/");
    const workspacePrefix = `${PROVIDER_DIR}/workspace/`;
    return relative.startsWith(workspacePrefix) ? relative.slice(workspacePrefix.length) : relative;
  }
  // CCE may print paths relative to the indexed directory rather than cwd.
  return undefined;
}

/**
 * Raw CCE search output, cached outside the project (retrieval must not change project files).
 * Keyed by project, index generation, binary and query; a small LRU, safe to delete at any time.
 */
const SEARCH_CACHE_LIMIT = 48;
const searchCachePath = () => path.join(os.tmpdir(), "graphward-cce-search-cache.json");
type SearchCache = { schemaVersion: 1; entries: Array<{ key: string; stdout: string; at: number }> };

async function readCachedSearch(key: string): Promise<string | undefined> {
  const cache = await readJson<SearchCache>(searchCachePath());
  return cache?.schemaVersion === 1 ? cache.entries.find(entry => entry.key === key)?.stdout : undefined;
}

async function writeCachedSearch(key: string, stdout: string): Promise<void> {
  try {
    const existing = await readJson<SearchCache>(searchCachePath());
    const entries = (existing?.schemaVersion === 1 ? existing.entries : []).filter(entry => entry.key !== key);
    entries.unshift({ key, stdout, at: Date.now() });
    await writeTextAtomic(searchCachePath(), JSON.stringify({ schemaVersion: 1, entries: entries.slice(0, SEARCH_CACHE_LIMIT) } satisfies SearchCache));
  } catch { /* the cache is an optimisation only */ }
}

export interface ParsedCceHit { path: string; startLine: number; endLine: number; score?: number }

export function parseCceSearchOutput(output: string): ParsedCceHit[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" && Array.isArray((parsed as { results?: unknown }).results) ? (parsed as { results: unknown[] }).results : [];
    return items.flatMap((value) => {
      if (!value || typeof value !== "object") return [];
      const item = value as Record<string, unknown>;
      const file = typeof item.path === "string" ? item.path : typeof item.file === "string" ? item.file : undefined;
      const start = typeof item.startLine === "number" ? item.startLine : typeof item.start_line === "number" ? item.start_line : 1;
      const end = typeof item.endLine === "number" ? item.endLine : typeof item.end_line === "number" ? item.end_line : start;
      return file ? [{ path: file, startLine: Math.max(1, start), endLine: Math.max(start, end), score: typeof item.score === "number" ? item.score : undefined }] : [];
    });
  } catch { /* human-readable CLI output */ }
  const hits: ParsedCceHit[] = [];
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*\d+[.)]\s+(.+?):(\d+)(?:-(\d+))?(?:\s|$)/);
    if (!match) continue;
    const startLine = Number.parseInt(match[2], 10);
    const endLine = match[3] ? Number.parseInt(match[3], 10) : startLine;
    hits.push({ path: match[1], startLine, endLine });
  }
  return hits;
}

function inApprovedScope(relative: string, approvedPaths: string[]): boolean {
  if (approvedPaths.length === 0) return true;
  const normalized = relative.replace(/\\/g, "/");
  return approvedPaths.some((candidate) => {
    const scope = candidate.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
    return scope === "." || scope === "" || normalized === scope || normalized.startsWith(`${scope}/`);
  });
}

async function verifiedChunk(root: string, relative: string, startLine: number, endLine: number, provider: "cce" | "native", score: number): Promise<RetrievedCodeChunk | undefined> {
  try {
    const content = await readFile(path.join(root, relative), "utf8");
    const lines = content.split("\n");
    const start = Math.max(1, Math.min(startLine, lines.length));
    const end = Math.max(start, Math.min(endLine, lines.length, start + 199));
    const span = lines.slice(start - 1, end).join("\n");
    return { path: relative, startLine: start, endLine: end, content: span, contentHash: sha256(span), score, provider, current: true };
  } catch { return undefined; }
}

/** Words that describe the request rather than the code, so they must not drive ranking. */
const QUERY_STOPWORDS = new Set(("the and for that this with from which what where when how does into only its are was were has have had fix bug bugs find cause please make sure function functions file files code project report reports should must not all any one run running whose there then than also still use used using new add change changes decide decides whether current gets get set sets let like want need would could can will about after before every each some such them they their there here our your you why who whom being been more most other others same very just via per speed faster slow slower quick quickly improve better big bigger large larger huge small lot lots implemented implement").split(" "));
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".rb", ".php", ".cs", ".kt", ".swift", ".scala", ".c", ".h", ".cc", ".cpp", ".hpp", ".vue", ".svelte", ".sql", ".sh"]);

/** Lines longer than this are damped (prose in strings, generated text); weight falls as sqrt(LONG_LINE / length). */
const LONG_LINE = 160;
/** Weight of a query term that occurs on a line only inside a string literal. */
const STRING_ONLY_WEIGHT = 0.3;

/** Query words as match keys: stopwords removed; long words cut to a 5-letter stem ("verification" ~ "verify"). */
function queryTerms(query: string): string[] {
  const words = query.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  return [...new Set(words.filter(word => word.length > 2 && !QUERY_STOPWORDS.has(word)).map(word => word.length > 5 ? word.slice(0, 5) : word))];
}
/** Literal phrases worth an exact-match bonus: quoted text and adjacent content-word pairs. */
function queryPhrases(query: string): string[] {
  const quoted = [...query.matchAll(/["'`“”]([^"'`“”]{4,80})["'`“”]/g)].map(match => match[1].toLowerCase().trim());
  const words = (query.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter(word => word.length > 2 && !QUERY_STOPWORDS.has(word));
  const pairs = words.slice(1).map((word, index) => `${words[index]} ${word}`);
  return [...new Set([...quoted, ...pairs])];
}

/**
 * Lexical fallback when CCE cannot answer. Earlier versions summed raw term hits per line, so a
 * path containing "fix" or a JSON schema repeating common words outranked the implementation.
 * Scores are now IDF-weighted (a term in most files is worth almost nothing), use distinct-term
 * co-occurrence within a small window, reward declarations and exact phrases, and prefer source
 * code over tests and data files.
 */
export async function nativeScopedSearch(root: string, query: string, approvedPaths: string[], topK: number): Promise<RetrievedCodeChunk[]> {
  const policy = await ProjectFilePolicy.load(root);
  const terms = queryTerms(query);
  const phrases = queryPhrases(query);
  if (!terms.length) return [];
  const candidates = await collectProjectFiles(policy, { accept: (relative) => SEARCHABLE_EXTENSIONS.has(path.extname(relative).toLowerCase()) && inApprovedScope(relative, approvedPaths) });
  const files: Array<{ relative: string; lines: string[] }> = [];
  const documentFrequency = new Map<string, number>(terms.map(term => [term, 0]));
  for (const absolute of candidates) {
    let content: string;
    try { content = await readFile(absolute, "utf8"); } catch { continue; }
    const lower = content.toLowerCase();
    for (const term of terms) if (lower.includes(term)) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    files.push({ relative: path.relative(root, absolute).replace(/\\/g, "/"), lines: lower.split("\n") });
  }
  const total = Math.max(1, files.length);
  const idf = new Map(terms.map(term => [term, Math.log((total + 1) / ((documentFrequency.get(term) ?? 0) + 0.5))]));
  const window = { before: 3, after: 5 };
  const scored: Array<{ path: string; start: number; end: number; score: number }> = [];
  for (const { relative, lines } of files) {
    const lowerPath = relative.toLowerCase();
    // A term that names a directory or the file itself ("freshness" → src/freshness/) marks the module
    // the request is about, however common the word is in the rest of the code: without this, "Speed up
    // the freshness report" ranked a regex mentioning "faster" above src/freshness (TKT-036).
    const segments = lowerPath.replace(/\.[a-z0-9]+$/, "").split(/[/._-]/).filter(Boolean);
    const pathScore = terms.reduce((score, term) => score
      + (segments.some(segment => segment.startsWith(term) && segment.length - term.length <= 6) ? Math.max(1, idf.get(term) ?? 0)
        : lowerPath.includes(term) ? 0.5 * (idf.get(term) ?? 0) : 0), 0);
    const extension = path.extname(relative).toLowerCase();
    const kindWeight = !CODE_EXTENSIONS.has(extension) ? 0.6 : /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\./.test(relative) ? 0.8 : 1;
    const present = lines.map(line => terms.filter(term => line.includes(term)));
    // How much each matched term counts on a line. A term that appears only inside a string
    // literal, or on a very long line, is usually prose (instructions, messages, a test fixture
    // that quotes a similar request) rather than the code that implements it, so it counts less.
    const weights = lines.map((line, index) => {
      if (!present[index].length) return undefined;
      const code = line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, " ");
      const length = line.trim().length;
      const damping = length > LONG_LINE ? Math.sqrt(LONG_LINE / length) : 1;
      return new Map(present[index].map(term => [term, (code.includes(term) ? 1 : STRING_ONLY_WEIGHT) * damping]));
    });
    for (let index = 0; index < lines.length; index += 1) {
      const own = weights[index];
      if (!own) continue;
      const seen = new Map<string, number>();
      for (let near = Math.max(0, index - window.before); near <= Math.min(lines.length - 1, index + window.after); near += 1) {
        for (const [term, weight] of weights[near] ?? []) seen.set(term, Math.max(seen.get(term) ?? 0, weight));
      }
      let score = [...seen].reduce((sum, [term, weight]) => sum + weight * (idf.get(term) ?? 0), 0);
      if (/^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|def|fn|func)\b/.test(lines[index])) score += 0.5 * [...own].reduce((sum, [term, weight]) => sum + weight * (idf.get(term) ?? 0), 0);
      // One exact-phrase bonus per line: a line that restates the request word for word used to
      // collect a bonus for every adjacent word pair and outrank the implementation.
      if (phrases.some(phrase => lines[index].includes(phrase))) score += Math.max(...[...idf.values()], 1) * Math.max(...own.values());
      score = (score + pathScore) * kindWeight;
      scored.push({ path: relative, start: Math.max(1, index + 1 - window.before), end: Math.min(lines.length, index + 1 + window.after), score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.start - b.start);
  const selected: typeof scored = [];
  const perFile = new Map<string, number>();
  for (const item of scored) {
    if ((perFile.get(item.path) ?? 0) >= 2) continue;
    if (selected.some((prior) => prior.path === item.path && Math.abs(prior.start - item.start) < 8)) continue;
    selected.push(item);
    perFile.set(item.path, (perFile.get(item.path) ?? 0) + 1);
    if (selected.length >= topK) break;
  }
  const chunks = await Promise.all(selected.map((item) => verifiedChunk(root, item.path, item.start, item.end, "native", Number(item.score.toFixed(3)))));
  return chunks.filter((chunk): chunk is RetrievedCodeChunk => Boolean(chunk));
}

/** `nativeOnly`: skip CCE whatever the policy (the model-free retrieval benchmark ranks natively). */
type SearchOptions = { topK?: number; runner?: ProcessRunner; providerHome?: string; signal?: AbortSignal; cache?: boolean; nativeOnly?: boolean };

export async function searchCodeContext(root: string, query: string, approvedPaths: string[], options: SearchOptions = {}): Promise<CodeRetrievalResult> {
  // Work started in parallel finishes before returning, on every path, so callers never see
  // GraphWard still reading or caching after the result arrives.
  const pending: Promise<unknown>[] = [];
  try { return await searchCodeContextWith(root, query, approvedPaths, options, pending); }
  finally { await Promise.allSettled(pending); }
}

async function searchCodeContextWith(root: string, query: string, approvedPaths: string[], options: SearchOptions, pending: Promise<unknown>[]): Promise<CodeRetrievalResult> {
  const topK = Math.max(1, Math.min(options.topK ?? 5, 50));
  const runner = options.runner ?? runProcess;
  const config = await loadGwConfig(root);
  if (config.providers.policy === "native" || options.nativeOnly) {
    return { chunks: await nativeScopedSearch(root, query, approvedPaths, topK), provider: "native", providerHealth: "disabled", fallbackUsed: false, staleRejected: 0, scopeRejected: 0, message: "Native lexical retrieval selected explicitly; no provider invoked." };
  }
  // Independent reads run together; the native ranking used for fusion starts now as well, so it
  // overlaps the CCE process instead of following it.
  const nativeFusion = nativeScopedSearch(root, query, approvedPaths, topK * 2);
  pending.push(nativeFusion); nativeFusion.catch(() => undefined);
  const [status, manifest] = await Promise.all([
    providerStatus("cce", { runner, providerHome: options.providerHome }),
    readJson<CceRunManifest>(path.join(root, CCE_RUN_PATH)),
  ]);
  const snapshotPending = manifest ? computeProviderSourceSnapshot(root) : Promise.resolve(undefined);
  pending.push(snapshotPending); snapshotPending.catch(() => undefined);
  // The index is usable when it belongs to this project and provider version. Requiring the whole
  // workspace hash to match discarded it after any edit, so a working tree with changes (the
  // normal case) never reached CCE. Each hit's file is still checked against its indexed bytes
  // below, and files changed since indexing are covered by native search instead.
  const resolved = manifest?.provider === "cce" && manifest.providerVersion === PROVIDER_COMPATIBILITY.cce.version && !!manifest.sourceHashes ? resolveCceIndex(root, manifest) : undefined;
  const currentIndex = !!resolved;
  if (status.health !== "healthy" || !status.executable || !currentIndex || !manifest) {
    if (config.providers.requireProviders) throw new Error("Required CCE context is unavailable or stale. Call prepare_task_context; native fallback is prohibited.");
    const chunks = (await nativeFusion).slice(0, topK);
    return { chunks, provider: "native", providerHealth: status.health, fallbackUsed: true, staleRejected: 0, scopeRejected: 0, message: manifest ? "CCE index is stale, incompatible, or unavailable; native scoped retrieval used." : "CCE index is unavailable; native scoped retrieval used." };
  }
  const canonicalRoot = toCanonicalPath(root);
  const workspace = toCanonicalPath(path.join(canonicalRoot, CCE_PROJECT, "workspace"));
  const cceProject = toCanonicalPath(path.join(canonicalRoot, CCE_PROJECT));
  // One overfetch size for the common topK values, so a narrow and an expanded search of the same
  // query share a cached CCE result.
  const overfetch = Math.min(200, Math.max(topK * 4, 40));
  const modelCache = path.join(options.providerHome ?? defaultProviderHome(), "cce", "models");
  const binaryHash = await readFile(status.executable).then(sha256, () => "unreadable");
  // The same query against the same index and binary returns the same hits, so repeat searches
  // (the prompt hook, then the context pack) reuse them. Every hit is still checked below against
  // the current file bytes. Test runners opt in explicitly.
  const useCache = options.cache ?? !options.runner;
  const cacheKey = sha256(JSON.stringify([root, manifest.generatedAt, manifest.workspaceHash, binaryHash, resolved!.partition, query, overfetch]));
  const cached = useCache ? await readCachedSearch(cacheKey) : undefined;
  let result: { command: string; args: string[]; exitCode: number; stdout: string; stderr: string; error?: string; timedOut?: boolean };
  let providerInvoked = false;
  const cceEnv = { ...hostEnv(), CI: "1", NO_COLOR: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", CCE_EMBED_BACKEND: "fastembed", CCE_FASTEMBED_CACHE_PATH: modelCache };
  // A warm worker (cce-worker.ts) answers in ~15 ms instead of a ~1.2 s CLI start. Test runners
  // (an injected runner) always use the CLI path.
  const warmIdentity = JSON.stringify([resolved!.storagePath, resolved!.partition, manifest.generatedAt, binaryHash]);
  const warm = cached === undefined && !options.runner ? await queryWorker(workerSocket(warmIdentity), query, overfetch, 3_000) : undefined;
  if (cached === undefined && !options.runner && warm === undefined) {
    const starting = ensureWorker({ identity: warmIdentity, executable: status.executable, partitionPath: path.join(resolved!.storagePath, resolved!.partition), env: cceEnv }).catch(() => undefined);
    pending.push(starting);
  }
  if (cached !== undefined) {
    result = { command: status.executable, args: ["search", query, "--top-k", String(overfetch)], exitCode: 0, stdout: cached, stderr: "", timedOut: false };
  } else if (warm !== undefined) {
    providerInvoked = true;
    result = { command: status.executable, args: ["search", query, "--top-k", String(overfetch)], exitCode: 0, stdout: JSON.stringify({ results: warm }), stderr: "", timedOut: false };
    if (useCache) await writeCachedSearch(cacheKey, result.stdout);
  } else {
  // Pinned CCE search updates stats and opens writable caches. Query a disposable
  // copy so retrieval leaves all project artifacts unchanged.
  const queryProject = toCanonicalPath(await mkdtemp(path.join(os.tmpdir(), "gw-cce-query-")));
  try {
    const queryStorage = path.join(queryProject, "storage");
    await cp(resolved!.storagePath, queryStorage, { recursive: true, mode: constants.COPYFILE_FICLONE });
    // Query the partition the index was built under, which differs after relocation.
    const oldPartition = path.join(queryStorage, resolved!.partition);
    try { await rename(oldPartition, path.join(queryStorage, partitionSlug(queryProject))); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await writeFile(path.join(queryProject, ".context-engine.yaml"), `storage:\n  path: ${JSON.stringify(queryStorage)}\nembedding:\n  model: "BAAI/bge-small-en-v1.5"\n`);
    providerInvoked = true;
    result = await runner({ command: status.executable, args: ["search", query, "--top-k", String(overfetch)], cwd: queryProject, env: cceEnv, timeoutMs: 2 * 60_000, maxBuffer: 20 * 1024 * 1024, signal: options.signal });
  } catch (error) {
    result = { command: status.executable, args: ["search", query, "--top-k", String(overfetch)], exitCode: 1, stdout: "", stderr: "", error: String(error), timedOut: false };
  } finally { await rm(queryProject, { recursive: true, force: true }); }
  if (useCache && result.exitCode === 0 && !result.timedOut) await writeCachedSearch(cacheKey, result.stdout);
  }
  const invocation = { command: status.executable, args: ["search", query, "--top-k", String(overfetch)], indexGeneration: manifest.generatedAt, binaryHash, invoked: providerInvoked, exitCode: result.exitCode, timedOut: result.timedOut, ...(cached !== undefined ? { cached: true } : {}) };
  if (result.exitCode !== 0) {
    if (config.providers.requireProviders) throw new Error("Required CCE search failed; native fallback is prohibited.");
    const chunks = (await nativeFusion).slice(0, topK);
    return { chunks, provider: "native", providerHealth: "error", fallbackUsed: true, staleRejected: 0, scopeRejected: 0, invocation, message: `CCE search failed; native scoped retrieval used: ${(result.stderr || result.error || "unknown error").trim().slice(-500)}` };
  }
  const policy = await ProjectFilePolicy.load(root);
  const chunks: RetrievedCodeChunk[] = [];
  let staleRejected = 0;
  let scopeRejected = 0;
  const seen = new Set<string>();
  const hits = parseCceSearchOutput(result.stdout);
  for (let index = 0; index < hits.length && chunks.length < topK; index += 1) {
    const hit = hits[index];
    const relative = normalizeCandidatePath(root, workspace, cceProject, hit.path, resolved!.originalWorkspace);
    if (!relative) { scopeRejected += 1; continue; }
    const decision = await policy.explainExisting(relative);
    if (!decision.included || !inApprovedScope(relative, approvedPaths)) { scopeRejected += 1; continue; }
    let current: Buffer;
    try { current = await readFile(path.join(root, relative)); } catch { staleRejected += 1; continue; }
    if (!manifest.sourceHashes[relative] || manifest.sourceHashes[relative] !== sha256(current)) { staleRejected += 1; continue; }
    const key = `${relative}:${hit.startLine}-${hit.endLine}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const chunk = await verifiedChunk(root, relative, hit.startLine, hit.endLine, "cce", hit.score ?? Math.max(0, 1 - index / Math.max(hits.length, 1)));
    if (chunk) chunks.push(chunk);
  }
  if (chunks.length === 0) {
    if (config.providers.requireProviders) throw new Error("Required CCE returned no current in-scope evidence; native fallback is prohibited.");
    const fallback = (await nativeFusion).slice(0, topK);
    return { chunks: fallback, provider: "native", providerHealth: status.health, fallbackUsed: true, staleRejected, scopeRejected, invocation, message: `CCE returned no current in-scope spans (${staleRejected} stale, ${scopeRejected} out of scope); native scoped retrieval used.` };
  }
  // Hybrid ranking. CCE is semantic but cannot see files edited since indexing and likes prose;
  // native search is lexical and current. Reciprocal-rank fusion over both lists, with source
  // code preferred over tests and docs, keeps each method's strengths and covers the other's gaps.
  const native = await nativeFusion;
  const typeWeight = (file: string) => !CODE_EXTENSIONS.has(path.extname(file).toLowerCase()) ? 0.55 : /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\./.test(file) ? 0.8 : 1;
  const fused = new Map<string, { chunk: RetrievedCodeChunk; score: number }>();
  const add = (list: RetrievedCodeChunk[]) => list.forEach((chunk, rank) => {
    const near = [...fused.keys()].find(key => { const item = fused.get(key)!.chunk; return item.path === chunk.path && Math.abs(item.startLine - chunk.startLine) < 12; });
    const contribution = typeWeight(chunk.path) / (20 + rank);
    if (near) fused.get(near)!.score += contribution; else fused.set(`${chunk.path}:${chunk.startLine}`, { chunk, score: contribution });
  });
  add(chunks); add(native);
  const ranked = [...fused.values()].sort((a, b) => b.score - a.score).slice(0, topK).map(item => item.chunk);
  const fromNative = ranked.filter(chunk => chunk.provider === "native").length;
  const currentSnapshot = await snapshotPending.catch(() => undefined);
  const changedSinceIndex = currentSnapshot ? Object.keys(currentSnapshot.sourceHashes).filter(file => manifest.sourceHashes[file] !== currentSnapshot.sourceHashes[file]) : [];
  return { chunks: ranked, provider: "cce", providerHealth: status.health, fallbackUsed: false, staleRejected, scopeRejected, invocation, message: `Hybrid retrieval: ${ranked.length - fromNative} CCE span(s) and ${fromNative} native span(s) fused by rank${changedSinceIndex.length ? `; ${changedSinceIndex.length} file(s) changed since indexing are searched natively` : ""}.` };
}
