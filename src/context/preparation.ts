import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadGwConfig } from "../config/index.js";
import { acquireLock } from "../manifest/lock.js";
import { buildGraph, ensureFreshGraph } from "../graph/index.js";
import { runProcess, type ProcessRunner } from "../process/index.js";
import { hostEnv } from "../process/host-env.js";
import { backgroundCwd, backgroundEnv } from "../process/background.js";
import { computeProviderSourceSnapshot, toCanonicalPath } from "../providers/workspace.js";
import { inspectProjectProviderRuns, type ProjectProviderRunStatus } from "../providers/project-status.js";
import { providerStatus } from "../providers/manager.js";
import { runGraphifyExtraction } from "../providers/graphify.js";
import { activeCceBackgroundJob, runCceIndex, startBackgroundCceIndex } from "../providers/cce.js";
import { resolveRuntimeInvocation } from "../runtime/invocation.js";

/** Longest a preparation waits for a just-started background CCE index (small repos finish in time). */
const BACKGROUND_CCE_WAIT_MS = 45_000;
/** Unknowns that only describe provider coverage; native fallback covers them unless providers are required. */
const isProviderUnknown = (message: string) => /^(?:graphify|cce): /.test(message) || message.startsWith(DEADLINE_NOTE);
const DEADLINE_NOTE = "Preparation deadline reached during provider refresh";
/** Non-blocking: the hook fast path keeps the current graph while a background job rebuilds it. */
export const GRAPH_DEFERRED_NOTE = "graph: full rebuild deferred to a background job";
/** Under the ignored state folder: a clone would otherwise show it as a new file. */
export const GRAPH_REBUILD_MARKER = ".graphward/.hooks-state/graph-rebuild.json";
/** A rebuild marker older than this is treated as abandoned. */
const GRAPH_REBUILD_STALE_MS = 15 * 60_000;

/**
 * Start one detached `gw map` so a full graph rebuild survives the hook that needed it. A hook
 * killed at its time limit never saved its rebuild, so every later edit started it again.
 */
export async function startBackgroundGraphBuild(root: string): Promise<string> {
  if (process.env.GRAPHWARD_NO_BACKGROUND_INDEX === "1") return `${GRAPH_DEFERRED_NOTE} (background jobs disabled); the current graph is used.`;
  const marker = path.join(root, GRAPH_REBUILD_MARKER);
  try {
    const job = JSON.parse(await readFile(marker, "utf8")) as { pid?: number };
    const age = Date.now() - (await stat(marker)).mtimeMs;
    if (typeof job.pid === "number" && age < GRAPH_REBUILD_STALE_MS) {
      // A finished build removes the marker. One whose process is gone failed: every prompt and edit
      // would start it again, so it waits until the marker is stale.
      let running = true;
      try { process.kill(job.pid, 0); } catch (error) { running = (error as NodeJS.ErrnoException).code === "EPERM"; }
      return running ? `${GRAPH_DEFERRED_NOTE} (pid ${job.pid}, already running); the current graph is used.` : `${GRAPH_DEFERRED_NOTE} did not finish; it is tried again later, or now with \`graphward update\`. The current graph is used.`;
    }
  } catch { /* no marker */ }
  try {
    const { spawn } = await import("node:child_process");
    const invocation = resolveRuntimeInvocation();
    const child = spawn(invocation.command, [...invocation.args, "map", root], { cwd: backgroundCwd(), detached: true, windowsHide: true, stdio: "ignore", env: backgroundEnv(root, { GRAPHWARD_BACKGROUND_INDEX: "1" }) });
    if (!child.pid) return `${GRAPH_DEFERRED_NOTE} could not start; the current graph is used.`;
    child.unref();
    await mkdir(path.dirname(marker), { recursive: true });
    await writeFile(marker, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }) + "\n");
    return `${GRAPH_DEFERRED_NOTE} (pid ${child.pid}); the current graph is used until it finishes.`;
  } catch (error) { return `${GRAPH_DEFERRED_NOTE} could not start (${error instanceof Error ? error.message : String(error)}); the current graph is used.`; }
}

export interface ContextPreparationReceipt {
  schemaVersion: 1;
  id: string;
  projectRoot: string;
  sourceGeneration: string;
  preparedAt: string;
  policy: string;
  requireProviders: boolean;
  status: "ready" | "degraded" | "blocked" | "cancelled";
  requiresDecision: boolean;
  actions: string[];
  providers: ProjectProviderRunStatus[];
  binaries: Awaited<ReturnType<typeof providerStatus>>[];
  unknowns: string[];
  /**
   * Files too large for provider indexing. They are a coverage note, not a degradation:
   * readiness asks for a decision only when one falls inside a task's confirmed scope.
   */
  excludedFiles?: string[];
}
export const CONTEXT_PREPARATION_PATH = ".graphward/context/preparation.json";
export async function readContextPreparation(root: string): Promise<ContextPreparationReceipt | undefined> {
  try { return JSON.parse(await readFile(path.join(root, CONTEXT_PREPARATION_PATH), "utf8")); } catch { return undefined; }
}

/** Explicit local preparation. Retrieval never calls this mutating service. */
export async function prepareTaskContext(root: string, options: {
  runner?: ProcessRunner; providerHome?: string; signal?: AbortSignal;
  timeoutMs?: number; retry?: boolean; onProgress?: (message: string) => void;
  /**
   * Hook fast path: never wait on providers. A stale CCE index is rebuilt by the detached
   * background job, a stale Graphify extraction stays a coverage note, and only the native
   * graph is refreshed, so preparation fits inside a tool hook's time limit.
   */
  deferProviders?: boolean;
} = {}): Promise<ContextPreparationReceipt> {
  root = toCanonicalPath(root);
  const release = await acquireLock(root, { name: ".context-preparation.lock", timeoutMs: 1000 });
  try {
    const config = await loadGwConfig(root);
    const native = config.providers.policy === "native";
    const before = await computeProviderSourceSnapshot(root);
    const previous = await readContextPreparation(root);
    const initialRuns = await inspectProjectProviderRuns(root, { disabled: native });
    // Receipts written before `excludedFiles` existed counted oversized files as unknowns
    // (and so as degraded); regenerate them instead of reusing that verdict.
    if (!options.retry && previous?.excludedFiles && previous.projectRoot === root && previous.sourceGeneration === before.workspaceHash && previous.policy === (config.providers.policy ?? "auto") && previous.requireProviders === config.providers.requireProviders && JSON.stringify(previous.providers) === JSON.stringify(initialRuns)) return previous;
    const deadline = Date.now() + Math.max(100, Math.min(options.timeoutMs ?? 120_000, 900_000));
    const runner: ProcessRunner = async request => {
      if (options.signal?.aborted || Date.now() >= deadline) return { command: request.command, args: request.args ?? [], stdout: "", stderr: "Preparation cancelled or timed out", exitCode: options.signal?.aborted ? 130 : 124, timedOut: !options.signal?.aborted };
      return (options.runner ?? runProcess)({ ...request, signal: options.signal, timeoutMs: Math.max(1, Math.min(request.timeoutMs ?? 120_000, deadline - Date.now())) });
    };
    const receipt: ContextPreparationReceipt = {
      schemaVersion: 1, id: randomUUID(), projectRoot: root, sourceGeneration: before.workspaceHash,
      preparedAt: new Date().toISOString(), policy: config.providers.policy ?? "auto", requireProviders: config.providers.requireProviders === true, status: "ready", requiresDecision: false,
      actions: [], providers: [], binaries: [], unknowns: [], excludedFiles: [...before.skippedLarge].sort(),
    };
    const progress = (message: string) => { receipt.actions.push(message); options.onProgress?.(message); };
    const runs = initialRuns;
    let providerRefreshed = false;
    if (!native) {
      for (const name of ["graphify", "cce"] as const) {
        const binary = await providerStatus(name, { runner, providerHome: options.providerHome });
        receipt.binaries.push(binary);
        if (runs.find(run => run.name === name)?.health === "current") continue;
        if (binary.health !== "healthy") { receipt.unknowns.push(`${name}: ${binary.message}`); continue; }
        if (options.deferProviders && name === "graphify") { receipt.unknowns.push("graphify: refresh deferred by fast preparation; GraphWard's native graph is active."); continue; }
        // Real (non-injected) CCE indexing can take minutes. Run it detached so it survives this
        // preparation's deadline, and wait briefly so small repositories still get it now.
        if (name === "cce" && !options.runner && !options.providerHome && process.env.GRAPHWARD_NO_BACKGROUND_INDEX !== "1") {
          let background: Awaited<ReturnType<typeof startBackgroundCceIndex>>;
          try { background = await startBackgroundCceIndex(root, resolveRuntimeInvocation()); }
          catch (error) { receipt.unknowns.push(`cce: background indexing unavailable (${error instanceof Error ? error.message : String(error)}); native scoped retrieval remains active.`); continue; }
          progress(background.message);
          const waitUntil = options.deferProviders ? Date.now() : Math.min(deadline - 1_000, Date.now() + BACKGROUND_CCE_WAIT_MS);
          while (Date.now() < waitUntil && !options.signal?.aborted) {
            await new Promise(resolve => setTimeout(resolve, 1_000));
            if ((await inspectProjectProviderRuns(root, { disabled: native })).find(run => run.name === "cce")?.health === "current") { providerRefreshed = true; break; }
            if (!(await activeCceBackgroundJob(root))) break;
          }
          if (!providerRefreshed && await activeCceBackgroundJob(root)) receipt.unknowns.push(`cce: ${background.message}`);
          continue;
        }
        if (options.deferProviders) { receipt.unknowns.push(`${name}: refresh deferred by fast preparation; native scoped retrieval is active.`); continue; }
        progress(`${name}: one bounded local refresh; pinned adapter requires a full rebuild, no dependency downloads.`);
        try {
          const result = await (name === "graphify" ? runGraphifyExtraction : runCceIndex)(root, { runner, providerHome: options.providerHome, onProgress: progress });
          if (result.ok) providerRefreshed = true;
          if (!result.ok) receipt.unknowns.push(`${name}: ${result.message}`);
        } catch (error) { receipt.unknowns.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
    if (!options.signal?.aborted) {
      progress("Refresh canonical native graph and reconcile available provider evidence.");
      try {
        // Hook fast path: a full rebuild would outlast the hook's time limit, so it runs detached.
        if (options.deferProviders) { const graph = await ensureFreshGraph(root, { deferFull: true }); if (graph.deferredFull) receipt.unknowns.push(await startBackgroundGraphBuild(root)); else if (graph.staleWarning) receipt.unknowns.push(graph.staleWarning); }
        else if (native || providerRefreshed) await buildGraph(root, { providerEvidence: !native });
        else { const graph = await ensureFreshGraph(root); if (graph.staleWarning) receipt.unknowns.push(graph.staleWarning); }
      }
      catch (error) { receipt.unknowns.push(`Graph preparation failed: ${String(error)}`); }
    }
    receipt.providers = await inspectProjectProviderRuns(root, { disabled: native });
    for (const run of receipt.providers) if (run.fallback) receipt.unknowns.push(`${run.name}: ${run.message}`);
    const generationChanged = (await computeProviderSourceSnapshot(root)).workspaceHash !== before.workspaceHash;
    if (generationChanged) receipt.unknowns.push("Source generation changed during preparation; prepare the new generation before implementation.");
    if (Date.now() >= deadline) receipt.unknowns.push(`${DEADLINE_NOTE}; native scoped retrieval remains active.`);
    receipt.unknowns = [...new Set(receipt.unknowns)];
    // Provider coverage gaps under policy "auto" are notes: GraphWard's native graph and scoped
    // retrieval are active, and asking the user to accept them cost an extra prompt per task.
    // requireProviders keeps them blocking; anything else (graph failure, stale graph) still degrades.
    const providerGaps = receipt.unknowns.filter(isProviderUnknown);
    const otherGaps = receipt.unknowns.filter(message => !isProviderUnknown(message) && !message.startsWith(GRAPH_DEFERRED_NOTE));
    receipt.status = options.signal?.aborted ? "cancelled"
      : generationChanged ? "blocked"
      : config.providers.requireProviders && providerGaps.length ? "blocked"
      : otherGaps.length ? "degraded"
      : "ready";
    receipt.requiresDecision = receipt.status === "degraded";
    const location = path.join(root, CONTEXT_PREPARATION_PATH);
    await mkdir(path.dirname(location), { recursive: true });
    const temporary = `${location}.tmp-${randomUUID()}`;
    await writeFile(temporary, JSON.stringify(receipt, null, 2) + "\n"); await rename(temporary, location);
    return receipt;
  } finally { await release(); }
}
