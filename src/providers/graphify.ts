import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../process/replace-file.js";
import { runProcess, type ProcessRunner } from "../process/index.js";
import { providerStatus } from "./manager.js";
import { PROVIDER_COMPATIBILITY } from "./compatibility.js";
import { PROVIDER_DIR, syncProviderWorkspace, computeProviderSourceSnapshot, indexedSources, toCanonicalPath } from "./workspace.js";
import type { ProviderStatus } from "./types.js";

export const GRAPHIFY_DIR = `${PROVIDER_DIR}/graphify`;
export const GRAPHIFY_GRAPH_PATH = `${GRAPHIFY_DIR}/graph.json`;
export const GRAPHIFY_RUN_PATH = `${GRAPHIFY_DIR}/run.json`;

export interface GraphifyRunManifest {
  schemaVersion: 1;
  projectRoot?: string;
  graphHash?: string;
  provider: "graphify";
  providerVersion: string;
  generatedAt: string;
  sourceCommit?: string;
  workspaceHash: string;
  sourceHashes: Record<string, string>;
  command: string[];
  graphPath: string;
  reportPath?: string;
}

export interface GraphifyExtractionResult {
  ok: boolean;
  degraded: boolean;
  status: ProviderStatus;
  graphPath?: string;
  reportPath?: string;
  runManifestPath?: string;
  workspaceHash?: string;
  /** Files that changed during the extraction; readers leave them out. */
  changed?: string[];
  message: string;
}

function gitHead(root: string, runner: ProcessRunner): Promise<string | undefined> {
  return runner({ command: "git", args: ["rev-parse", "HEAD"], cwd: root, timeoutMs: 10_000 })
    .then((result) => result.exitCode === 0 ? result.stdout.trim() || undefined : undefined);
}

async function exists(location: string): Promise<boolean> {
  try { await readFile(location); return true; } catch { return false; }
}

async function writeAtomic(location: string, value: unknown): Promise<void> {
  const temporary = `${location}.tmp-${randomUUID()}`;
  await mkdir(path.dirname(location), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await replaceFile(temporary, location);
}

/** An extraction takes 10 minutes at most; a day leaves room for a computer that slept meanwhile. */
const STAGING_LEFTOVER_MS = 24 * 60 * 60_000;

/** A run that was killed leaves its copy of the sources behind (69 MB in one project). */
async function removeStagingLeftovers(root: string): Promise<void> {
  const directory = path.join(root, GRAPHIFY_DIR);
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  await Promise.all(entries.filter(entry => entry.isDirectory() && entry.name.startsWith(".staging-")).map(async entry => {
    const location = path.join(directory, entry.name);
    try { if (Date.now() - (await stat(location)).mtimeMs > STAGING_LEFTOVER_MS) await rm(location, { recursive: true, force: true }); } catch { /* the next run tries again */ }
  }));
}

/** Run Graphify only against GraphWard's policy-filtered mirror in deterministic code-only mode. */
export async function runGraphifyExtraction(
  root: string,
  options: { runner?: ProcessRunner; providerHome?: string; onProgress?: (message: string) => void; force?: boolean } = {},
): Promise<GraphifyExtractionResult> {
  const runner = options.runner ?? runProcess;
  const status = await providerStatus("graphify", { runner, providerHome: options.providerHome });
  if (status.health !== "healthy" || !status.executable) {
    return { ok: false, degraded: true, status, message: `${status.message} Native GraphWard graph extraction remains active.` };
  }
  await removeStagingLeftovers(root);
  if (!options.force) {
    // Re-extracting an unchanged source universe cost ~7 s per sync for identical output.
    const { graphifyState } = await import("./project-status.js");
    const { workspaceHash } = await computeProviderSourceSnapshot(root);
    if ((await graphifyState(root, workspaceHash)).health === "current") {
      return { ok: true, degraded: false, status, graphPath: GRAPHIFY_GRAPH_PATH, runManifestPath: GRAPHIFY_RUN_PATH, workspaceHash, message: "Graphify evidence already matches the current source; extraction skipped." };
    }
  }

  options.onProgress?.("Syncing provider workspace for Graphify...");
  await mkdir(path.join(root, GRAPHIFY_DIR), { recursive: true });
  const staging = await mkdtemp(path.join(root, GRAPHIFY_DIR, ".staging-"));
  try {
  const workspace = await syncProviderWorkspace(root, path.relative(root, path.join(staging, "workspace")));
  const outputDir = path.join(staging, "output");
  await mkdir(outputDir, { recursive: true });
  // The policy-filtered mirror lives under a Git-ignored provider cache.
  // Ignore ancestor Git rules here so Graphify traverses approved nested files.
  const args = ["extract", workspace.path, "--code-only", "--no-gitignore", "--out", outputDir];
  options.onProgress?.("Extracting structural graph with Graphify...");
  const execution = await runner({
    command: status.executable,
    args,
    cwd: root,
    timeoutMs: 10 * 60_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (execution.exitCode !== 0) {
    return {
      ok: false,
      degraded: true,
      status: { ...status, health: "error", message: `Graphify extraction failed: ${(execution.stderr || execution.error || "unknown error").trim().slice(-1000)}` },
      workspaceHash: workspace.workspaceHash,
      message: "Graphify evidence was not refreshed; native GraphWard graph extraction remains active.",
    };
  }

  const graphAbsolute = path.join(root, GRAPHIFY_GRAPH_PATH);
  const nestedGraphAbsolute = path.join(outputDir, "graphify-out", "graph.json");
  const directGraphAbsolute = path.join(outputDir, "graph.json");
  const producedGraph = await exists(nestedGraphAbsolute) ? nestedGraphAbsolute : await exists(directGraphAbsolute) ? directGraphAbsolute : undefined;
  if (!producedGraph) {
    return {
      ok: false,
      degraded: true,
      status: { ...status, health: "error", message: `Graphify completed without producing ${GRAPHIFY_GRAPH_PATH}.` },
      workspaceHash: workspace.workspaceHash,
      message: "Graphify output was malformed or incomplete; native GraphWard graph extraction remains active.",
    };
  }
  let rawGraph: unknown;
  try { rawGraph = JSON.parse(await readFile(producedGraph, "utf8")); } catch {
    return {
      ok: false,
      degraded: true,
      status: { ...status, health: "error", message: "Graphify produced invalid JSON." },
      workspaceHash: workspace.workspaceHash,
      message: "Graphify evidence was rejected; native GraphWard graph extraction remains active.",
    };
  }

  // Graphify 0.9.x writes <out>/graphify-out/graph.json while older/fake
  // adapters write <out>/graph.json. Normalize both into GraphWard's stable ignored
  // provider path so reconciliation never depends on an upstream layout quirk.
  const graph = rawGraph as { nodes?: unknown; edges?: unknown; links?: unknown };
  if (!graph || !Array.isArray(graph.nodes) || (!Array.isArray(graph.edges) && !Array.isArray(graph.links))) {
    return { ok: false, degraded: true, status: { ...status, health: "error" }, message: "Graphify graph schema was rejected." };
  }
  const sources = await indexedSources(root, workspace);
  // Persist project-relative paths before deleting the disposable mirror.
  for (const item of [...graph.nodes, ...(Array.isArray(graph.edges) ? graph.edges : graph.links as unknown[])]) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.source_file === "string" && path.isAbsolute(record.source_file)) {
      const relative = path.relative(workspace.path, record.source_file);
      if (!relative.startsWith("..") && !path.isAbsolute(relative)) record.source_file = relative.replace(/\\/g, "/");
    }
  }
  await writeAtomic(graphAbsolute, rawGraph);

  const reportCandidates = ["GRAPH_REPORT.md", "graph_report.md", "report.md"];
  let reportPath: string | undefined;
  for (const candidate of reportCandidates) {
    const direct = path.join(outputDir, candidate);
    const nested = path.join(outputDir, "graphify-out", candidate);
    const produced = await exists(direct) ? direct : await exists(nested) ? nested : undefined;
    if (produced) {
      await writeFile(path.join(root, GRAPHIFY_DIR, candidate), await readFile(produced, "utf8"), "utf8");
      reportPath = path.posix.join(GRAPHIFY_DIR, candidate);
      break;
    }
  }

  const manifest: GraphifyRunManifest = {
    schemaVersion: 1,
    projectRoot: toCanonicalPath(root),
    graphHash: graphifyContentHash(await readFile(graphAbsolute)),
    provider: "graphify",
    generatedAt: new Date().toISOString(),
    providerVersion: status.detectedVersion ?? status.requiredVersion,
    sourceCommit: await gitHead(root, runner),
    workspaceHash: sources.workspaceHash,
    sourceHashes: sources.sourceHashes,
    command: [status.executable, ...args],
    graphPath: GRAPHIFY_GRAPH_PATH,
    ...(reportPath ? { reportPath } : {}),
  };
  await writeAtomic(path.join(root, GRAPHIFY_RUN_PATH), manifest);
  return {
    ok: true,
    degraded: false,
    status,
    graphPath: GRAPHIFY_GRAPH_PATH,
    reportPath,
    runManifestPath: GRAPHIFY_RUN_PATH,
    workspaceHash: sources.workspaceHash,
    changed: sources.changed,
    message: sources.changed.length ? `Graphify code-only structural evidence built; ${sources.changed.length} file(s) changed meanwhile and are left out until the next refresh.`
      : "Graphify code-only structural evidence is current and ready for GraphWard normalization.",
  };
  } finally { await rm(staging, { recursive: true, force: true }); }
}

export function graphifyContentHash(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}
