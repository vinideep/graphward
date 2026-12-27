import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { collectProjectFiles, ProjectFilePolicy } from "../project-files/index.js";
import { FileHashCache } from "./file-hash-cache.js";

/**
 * The real path, also for a file that does not exist yet: its nearest existing directory decides.
 * The native call matters on Windows, where only it expands short names (such as RUNNER~1).
 */
export function toCanonicalPath(p: string): string {
  const resolved = path.resolve(p);
  const missing: string[] = [];
  for (let current = resolved; ; current = path.dirname(current)) {
    try {
      if (existsSync(current)) {
        const real = realpathSync.native(current);
        return path.join(real.startsWith("\\\\?\\") ? real.slice(4) : real, ...missing);
      }
    } catch { return resolved; }
    if (path.dirname(current) === current) return resolved;
    missing.unshift(path.basename(current));
  }
}

export const PROVIDER_DIR = ".graphward/providers";
export const PROVIDER_WORKSPACE = `${PROVIDER_DIR}/workspace`;

export async function ensureProviderCacheIgnored(root: string): Promise<void> {
  const ignorePath = path.join(root, ".graphward", ".gitignore");
  let current = "";
  try { current = await readFile(ignorePath, "utf8"); } catch { /* create below */ }
  const lines = current.split("\n").map((line) => line.trim());
  if (lines.includes("providers/")) return;
  await mkdir(path.dirname(ignorePath), { recursive: true });
  const prefix = current && !current.endsWith("\n") ? "\n" : "";
  await writeFile(ignorePath, `${current}${prefix}providers/\n`, "utf8");
}

export interface SourceManifest {
  schemaVersion: 1;
  root: string;
  generatedAt: string;
  files: Array<{ path: string; hash: string; size: number }>;
  workspaceHash: string;
}

const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".go", ".rs", ".rb", ".java", ".kt",
  ".json", ".yaml", ".yml", ".toml", ".xml", ".sql", ".graphql", ".proto", ".md", ".txt", ".sh", ".ps1", ".css", ".scss", ".html",
]);
const SPECIAL_FILES = new Set(["Dockerfile", "Makefile", "Procfile", "Gemfile", "Rakefile"]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function hash(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function readManifest(location: string): Promise<SourceManifest | undefined> {
  try { return JSON.parse(await readFile(location, "utf8")) as SourceManifest; } catch { return undefined; }
}

export interface ProviderSourceSnapshot {
  files: SourceManifest["files"];
  sourceHashes: Record<string, string>;
  workspaceHash: string;
  skippedLarge: string[];
}

/** Compute the exact provider source universe without modifying the project. */
export async function computeProviderSourceSnapshot(root: string): Promise<ProviderSourceSnapshot> {
  const policy = await ProjectFilePolicy.load(root);
  const candidates = await collectProjectFiles(policy, {
    accept: (relative) => TEXT_EXTENSIONS.has(path.extname(relative).toLowerCase()) || SPECIAL_FILES.has(path.basename(relative)),
  });
  const files: SourceManifest["files"] = [];
  const skippedLarge: string[] = [];
  // Re-hash only files whose stat changed since the last snapshot (see FileHashCache).
  const cache = await FileHashCache.load(root);
  const seen = new Set<string>();
  for (const absolute of candidates) {
    const relative = path.relative(root, absolute).replace(/\\/g, "/");
    const result = await cache.hash(absolute, relative, { maxBytes: MAX_FILE_BYTES });
    if (!result) continue;
    seen.add(relative);
    if ("skipped" in result) { skippedLarge.push(relative); continue; }
    files.push({ path: relative, hash: result.hash, size: result.size });
  }
  await cache.save(seen);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    sourceHashes: Object.fromEntries(files.map((file) => [file.path, file.hash])),
    workspaceHash: hash(`${policy.generationKey()}\n${files.map((file) => `${file.path}:${file.hash}`).join("\n")}`),
    skippedLarge,
  };
}

export interface IndexedSources {
  /** Files whose indexed content is known; readers check every hit against these hashes. */
  sourceHashes: Record<string, string>;
  workspaceHash: string;
  /** Edited, added or deleted while the tool ran. */
  changed: string[];
}

/**
 * What a finished index run covers. A file that changed meanwhile may have been indexed before or
 * after the edit, so it gets no hash and no reader accepts it, even if the edit is undone. Throwing
 * the whole run away instead cost minutes, for as little as one note saved by another session.
 */
export async function indexedSources(root: string, workspace: ProviderWorkspaceResult): Promise<IndexedSources> {
  const manifest = JSON.parse(await readFile(workspace.manifestPath, "utf8")) as SourceManifest;
  const before = Object.fromEntries(manifest.files.map(file => [file.path, file.hash]));
  const now = await computeProviderSourceSnapshot(root);
  if (now.workspaceHash === workspace.workspaceHash) return { sourceHashes: before, workspaceHash: workspace.workspaceHash, changed: [] };
  const changed = [...new Set([...Object.keys(before), ...Object.keys(now.sourceHashes)])].filter(file => before[file] !== now.sourceHashes[file]).sort();
  for (const file of changed) delete before[file];
  // Matches no source state, so the next update indexes the changed files.
  return { sourceHashes: before, workspaceHash: `${workspace.workspaceHash}+changed`, changed };
}

export interface ProviderWorkspaceResult {
  path: string;
  manifestPath: string;
  workspaceHash: string;
  files: string[];
  copied: number;
  removed: number;
  skippedLarge: string[];
}

/**
 * Mirror only policy-approved text/code files into a GraphWard-owned provider scope.
 * Third-party tools can mutate this mirror without touching the user's source,
 * hooks, MCP configuration, or agent instructions.
 */
/**
 * Remove a provider mirror's source copies once the provider has read them, keeping the folder and
 * its manifest. Mirrors sit inside the project, where test runners (vitest, jest) and `**\/*.ts`
 * tsconfigs do not skip `.graphward/`, so copies of tests ran twice and stale copies type-checked.
 */
export async function pruneProviderWorkspace(workspacePath: string): Promise<void> {
  const canonical = toCanonicalPath(workspacePath).replace(/\\/g, "/");
  if (!canonical.includes(`/${PROVIDER_DIR}/`)) throw new Error("Only GraphWard provider mirrors can be pruned.");
  for (const entry of await readdir(workspacePath)) {
    if (entry === ".gw-source-manifest.json") continue;
    await rm(path.join(workspacePath, entry), { recursive: true, force: true });
  }
}

export async function syncProviderWorkspace(root: string, workspaceRelative = PROVIDER_WORKSPACE): Promise<ProviderWorkspaceResult> {
  const canonicalRoot = toCanonicalPath(root);
  await ensureProviderCacheIgnored(canonicalRoot);
  const normalizedRelative = workspaceRelative.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalizedRelative !== PROVIDER_DIR && !normalizedRelative.startsWith(`${PROVIDER_DIR}/`)) {
    throw new Error("Provider workspaces must remain inside GraphWard's ignored provider directory.");
  }
  const workspace = toCanonicalPath(path.join(canonicalRoot, normalizedRelative));
  const manifestPath = path.join(workspace, ".gw-source-manifest.json");
  const prior = await readManifest(manifestPath);
  const snapshot = await computeProviderSourceSnapshot(canonicalRoot);
  const entries = snapshot.files;
  let copied = 0;
  for (const entry of entries) {
    const old = prior?.files.find((candidate) => candidate.path === entry.path);
    const absolute = path.join(canonicalRoot, entry.path);
    const destination = path.join(workspace, entry.path);
    // A pruned mirror (see pruneProviderWorkspace) keeps its manifest but not the files.
    if (old?.hash === entry.hash && existsSync(destination)) continue;
    await mkdir(path.dirname(destination), { recursive: true });
    try { await copyFile(absolute, destination); }
    // Deleted since it was listed: indexedSources() sees that when the run ends.
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(absolute)) continue; throw error; }
    copied += 1;
  }

  const currentPaths = new Set(entries.map((entry) => entry.path));
  let removed = 0;
  for (const entry of prior?.files ?? []) {
    if (currentPaths.has(entry.path)) continue;
    try {
      await unlink(path.join(workspace, entry.path));
      removed += 1;
    } catch { /* already absent */ }
  }
  const workspaceHash = snapshot.workspaceHash;
  const manifest: SourceManifest = { schemaVersion: 1, root: canonicalRoot, generatedAt: new Date().toISOString(), files: entries, workspaceHash };
  await mkdir(workspace, { recursive: true });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { path: workspace, manifestPath, workspaceHash, files: entries.map((entry) => entry.path), copied, removed, skippedLarge: snapshot.skippedLarge };
}
