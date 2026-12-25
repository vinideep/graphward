import { lstat, mkdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderAdapters } from "../adapters/index.js";
import { MANIFEST_PATH, TEMPLATE_VERSION, hashContent, readManifest, writeManifest } from "../manifest/index.js";
import { AGENT_NAMES, CORE_WORKFLOW_NAMES, WORKFLOW_NAMES, exists } from "../templates.js";
import { validateRender } from "../validation/index.js";
import type {
  FileAction,
  IdeId,
  InstallManifest,
  ManagedFileEntry,
  OperationResult,
  RenderedFile,
} from "../types.js";
import { readManagedBlock, removeManagedBlock, upsertManagedBlock } from "./blocks.js";
import { mergeHookConfig, removeOurEntries } from "./json-merge.js";
import { containedManagedTarget } from "../manifest/paths.js";

export interface MutationOptions {
  dryRun?: boolean;
  force?: boolean;
  packageVersion: string;
  promptOverwrite?: (filePath: string) => Promise<boolean>;
  share?: boolean;
}


async function readMaybe(location: string): Promise<string | undefined> {
  try {
    return await readFile(location, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

import { scanContent } from "../manifest/secrets-scan.js";

async function writeTarget(root: string, relativePath: string, content: string): Promise<void> {
  if (relativePath.includes(".graphward/") || relativePath.startsWith(".graphward/")) {
    const scan = scanContent(content, relativePath);
    if (!scan.clean) {
      throw new Error(`Secret detected in ${relativePath}: ${scan.findings[0].pattern}`);
    }
  }
  const absolute = await containedManagedTarget(root, relativePath);
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

function priorByPath(manifest: InstallManifest | undefined): Map<string, ManagedFileEntry> {
  return new Map((manifest?.files ?? []).map((entry) => [entry.path, entry]));
}

function entryFor(rendered: RenderedFile): ManagedFileEntry {
  return {
    path: rendered.path,
    kind: rendered.kind,
    hash: hashContent(rendered.content.trimEnd()),
    blockId: rendered.blockId,
    owners: rendered.owners,
  };
}

async function applyRendered(
  root: string,
  rendered: RenderedFile,
  prior: ManagedFileEntry | undefined,
  options: MutationOptions,
): Promise<{ action: FileAction; entry?: ManagedFileEntry }> {
  let absolute: string;
  try { absolute = await containedManagedTarget(root, rendered.path); }
  catch (error) { return { action: { path: rendered.path, status: "conflict", message: String(error) }, entry: prior }; }
  const current = await readMaybe(absolute);
  const desiredEntry = entryFor(rendered);

  if (rendered.kind === "seed") {
    // Written once, then the user owns it. Editing it is the documented way to
    // turn enforcement on, so it must never conflict or warn afterwards.
    if (current !== undefined) {
      return { action: { path: rendered.path, status: "unchanged" }, entry: desiredEntry };
    }
    if (!options.dryRun) await writeTarget(root, rendered.path, rendered.content);
    return { action: { path: rendered.path, status: "created" }, entry: desiredEntry };
  }

  if (rendered.kind === "json-merge") {
    let merged: string;
    try { merged = mergeHookConfig(current, rendered.content); }
    catch (error) { return { action: { path: rendered.path, status: "conflict", message: `Existing user configuration preserved: ${String(error)}` }, entry: prior }; }
    const status = current === undefined
      ? "created"
      : merged.trim() === current.trim()
        ? "unchanged"
        : "updated";
    if (!options.dryRun && status !== "unchanged") {
      await writeTarget(root, rendered.path, merged);
    }
    return { action: { path: rendered.path, status }, entry: desiredEntry };
  }

  if (rendered.kind === "file") {
    const currentHash = current === undefined ? undefined : hashContent(current.trimEnd());
    const isSafe =
      current === undefined ||
      currentHash === desiredEntry.hash ||
      (prior !== undefined && currentHash === prior.hash) ||
      options.force === true;
    if (!isSafe) {
      if (options.promptOverwrite && await options.promptOverwrite(rendered.path)) {
        const status = current === undefined ? "created" : "updated";
        if (!options.dryRun) {
          await writeTarget(root, rendered.path, rendered.content);
        }
        return { action: { path: rendered.path, status }, entry: desiredEntry };
      }
      return {
        action: { path: rendered.path, status: "conflict", message: "Existing or locally modified file preserved." },
        entry: prior,
      };
    }
    const status = current === undefined ? "created" : currentHash === desiredEntry.hash ? "unchanged" : "updated";
    if (!options.dryRun && status !== "unchanged") {
      await writeTarget(root, rendered.path, rendered.content);
    }
    return { action: { path: rendered.path, status }, entry: desiredEntry };
  }

  const id = rendered.blockId!;
  const existingBlock = current === undefined ? undefined : readManagedBlock(current, id);
  if (rendered.path === ".codex/config.toml" && current !== undefined && existingBlock === undefined && /\[\s*mcp_servers(?:\.graphward|\s*\])[\s\S]*?\bgraphward\s*=|\[\s*mcp_servers\.graphward(?:\]|\.)/.test(current)) {
    return { action: { path: rendered.path, status: "conflict", message: "Existing GraphWard TOML registration preserved; reconcile duplicate server configuration explicitly." }, entry: prior };
  }
  const existingHash = existingBlock === undefined ? undefined : hashContent(existingBlock.trimEnd());
  const isSafe =
    existingBlock === undefined ||
    existingHash === desiredEntry.hash ||
    (prior !== undefined && existingHash === prior.hash) ||
    options.force === true;
  if (!isSafe) {
    if (options.promptOverwrite && await options.promptOverwrite(rendered.path)) {
      const status = current === undefined || existingBlock === undefined ? "created" : "updated";
      if (!options.dryRun) {
        await writeTarget(root, rendered.path, upsertManagedBlock(current ?? "", rendered.content, id));
      }
      return { action: { path: rendered.path, status }, entry: desiredEntry };
    }
    return {
      action: { path: rendered.path, status: "conflict", message: "Locally modified managed block preserved." },
      entry: prior,
    };
  }
  const status = current === undefined || existingBlock === undefined
    ? "created"
    : existingHash === desiredEntry.hash
      ? "unchanged"
      : "updated";
  if (!options.dryRun && status !== "unchanged") {
    await writeTarget(root, rendered.path, upsertManagedBlock(current ?? "", rendered.content, id));
  }
  return { action: { path: rendered.path, status }, entry: desiredEntry };
}

async function removeEntry(
  root: string,
  entry: ManagedFileEntry,
  options: MutationOptions,
  reason = "Locally modified content preserved.",
): Promise<{ action: FileAction; retained: boolean }> {
  let absolute: string;
  try { absolute = await containedManagedTarget(root, entry.path); }
  catch (error) { return { action: { path: entry.path, status: "conflict", message: String(error) }, retained: true }; }
  const current = await readMaybe(absolute);
  if (current === undefined) {
    return { action: { path: entry.path, status: "preserved", message: "Already missing." }, retained: false };
  }
  if (entry.kind === "seed") {
    // The user owns it and is expected to have edited it; leave their config behind.
    return {
      action: { path: entry.path, status: "preserved", message: "User-owned configuration left in place." },
      retained: false,
    };
  }

  if (entry.kind === "json-merge") {
    // Strip only the entries we own; whatever else the user keeps in this file stays.
    let remaining: string | null;
    try { remaining = removeOurEntries(current); }
    catch (error) { return { action: { path: entry.path, status: "conflict", message: `Unparseable user configuration preserved: ${String(error)}` }, retained: true }; }
    if (!options.dryRun) {
      if (remaining === null) await unlink(absolute);
      else await writeFile(absolute, remaining, "utf8");
    }
    return { action: { path: entry.path, status: "removed" }, retained: false };
  }

  const managed = entry.kind === "block" && entry.blockId ? readManagedBlock(current, entry.blockId) : current;
  const unchanged = managed !== undefined && hashContent(managed.trimEnd()) === entry.hash;
  if (!unchanged && !options.force) {
    return { action: { path: entry.path, status: "conflict", message: reason }, retained: true };
  }
  if (!options.dryRun) {
    if (entry.kind === "file") {
      await unlink(absolute);
    } else {
      const remaining = removeManagedBlock(current, entry.blockId!);
      if (remaining.trim().length === 0) {
        await unlink(absolute);
      } else {
        await writeFile(absolute, remaining, "utf8");
      }
    }
  }
  return { action: { path: entry.path, status: "removed" }, retained: false };
}

/**
 * Remove the folders that removed files leave empty, and the parents that become empty with them.
 * A folder with anything in it stays, and so does a link to a folder.
 */
async function removeEmptyFolders(root: string, folders: Iterable<string>): Promise<void> {
  for (const start of new Set(folders)) {
    for (let folder = start; folder !== "."; folder = path.posix.dirname(folder)) {
      try {
        const absolute = await containedManagedTarget(root, folder);
        if (!(await lstat(absolute)).isDirectory()) break;
        await rmdir(absolute);
      } catch { break; /* not empty, in use, or already gone */ }
    }
  }
}

const foldersOf = (actions: readonly FileAction[]) => actions.filter(action => action.status === "removed").map(action => path.posix.dirname(action.path));

/** Folders that 1.6.0 to 1.7.2 left empty when they removed the workflows and agents that are now installed on request only. */
function formerFolders(files: readonly ManagedFileEntry[]): string[] {
  const hosts = new Set(files.map(entry => entry.path.split("/")[0]).filter(top => top.startsWith(".") && top !== ".graphward"));
  const optional = WORKFLOW_NAMES.filter(name => !(CORE_WORKFLOW_NAMES as readonly string[]).includes(name));
  return [...hosts].flatMap(host => [
    ...optional.flatMap(name => [`${host}/skills/${name}/agents`, `${host}/skills/${name}`]),
    ...AGENT_NAMES.map(name => `${host}/agents/${name}`),
  ]);
}

export async function install(
  root: string,
  requestedAdapters: IdeId[],
  options: MutationOptions,
): Promise<OperationResult> {
  const priorManifest = await readManifest(root);
  const adapters = [...new Set([...(priorManifest?.adapters ?? []), ...requestedAdapters])];
  const errors = await validateRender(adapters);
  if (errors.length > 0) {
    return {
      actions: errors.map((message) => ({ path: "templates", status: "error", message })),
      conflicts: errors.length,
      changed: 0,
    };
  }
  const desired = await renderAdapters(adapters, root);
  const prior = priorByPath(priorManifest);
  const actions: FileAction[] = [];
  const entries: ManagedFileEntry[] = [];
  for (const rendered of desired) {
    const result = await applyRendered(root, rendered, prior.get(rendered.path), options);
    actions.push(result.action);
    if (result.entry) {
      entries.push(result.entry);
    }
  }
  const desiredPaths = new Set(desired.map((item) => item.path));
  for (const obsolete of priorManifest?.files ?? []) {
    if (desiredPaths.has(obsolete.path)) {
      continue;
    }
    const removal = await removeEntry(
      root,
      obsolete,
      options,
      "Obsolete managed content was edited locally and was preserved.",
    );
    actions.push(removal.action);
    if (removal.retained) {
      entries.push(obsolete);
    }
  }
  if (!options.dryRun && priorManifest) await removeEmptyFolders(root, [...foldersOf(actions), ...formerFolders(priorManifest.files)]);
  const now = new Date().toISOString();
  const manifest: InstallManifest = {
    schemaVersion: 1,
    packageVersion: options.packageVersion,
    templateVersion: TEMPLATE_VERSION,
    adapters,
    files: entries,
    installedAt: priorManifest?.installedAt ?? now,
    updatedAt: now,
  };
  // Merge owned default entries without discarding user rules or comments.
    const gitignoreContent = `.hooks-state/
memory/users/
telemetry/
providers/
.verify/
flight/
experiment-baselines/
knowledge-base/
graph/
claims/
context/
reports/
`;
  const ignorePath = ".graphward/.gitignore";
  const ignoreTarget = await containedManagedTarget(root, ignorePath);
  const existingIgnore = await readMaybe(ignoreTarget);
  const existingRules = new Set((existingIgnore ?? "").split(/\r?\n/).map(line => line.trim()));
  const additions = gitignoreContent.trimEnd().split("\n").filter(line => !existingRules.has(line));
  const mergedIgnore = `${existingIgnore ?? ""}${existingIgnore && !existingIgnore.endsWith("\n") ? "\n" : ""}${additions.length ? additions.join("\n") + "\n" : ""}`;
  const ignoreStatus = existingIgnore === undefined ? "created" : mergedIgnore === existingIgnore ? "unchanged" : "updated";
  actions.push({ path: ignorePath, status: ignoreStatus });
  if (!options.dryRun) {
    await mkdir(path.join(root, ".graphward"), { recursive: true });
    if (ignoreStatus !== "unchanged") await writeTarget(root, ignorePath, mergedIgnore);

    if (options.share) {
      const summaryContent = `# GraphWard Architecture Summary
This is a redacted structural summary safe for version control.
(Generated by --share flag)
`;
      await writeTarget(root, ".graphward/architecture-summary.md", summaryContent);
      actions.push({ path: ".graphward/architecture-summary.md", status: "updated" });
    }

    await writeManifest(root, manifest);
  }
  return summarize(actions);
}

export async function update(root: string, options: MutationOptions): Promise<OperationResult> {
  const manifest = await readManifest(root);
  if (!manifest) {
    return summarize([{ path: MANIFEST_PATH, status: "error", message: "Nothing installed; run install first." }]);
  }
  return install(root, manifest.adapters, options);
}

export async function uninstall(root: string, options: MutationOptions): Promise<OperationResult> {
  const manifest = await readManifest(root);
  if (!manifest) {
    return summarize([{ path: MANIFEST_PATH, status: "error", message: "Nothing installed." }]);
  }
  const actions: FileAction[] = [];
  const retained: ManagedFileEntry[] = [];
  for (const entry of manifest.files) {
    const removal = await removeEntry(root, entry, options);
    actions.push(removal.action);
    if (removal.retained) {
      retained.push(entry);
    }
  }
  if (!options.dryRun) {
    await removeEmptyFolders(root, [...foldersOf(actions), ...formerFolders(manifest.files)]);
    const manifestAbsolute = path.join(root, MANIFEST_PATH);
    if (retained.length === 0) {
      if (await exists(manifestAbsolute)) {
        await unlink(manifestAbsolute);
      }
    } else {
      await writeManifest(root, { ...manifest, files: retained, updatedAt: new Date().toISOString() });
    }
  }
  return summarize(actions);
}

function summarize(actions: FileAction[]): OperationResult {
  return {
    actions,
    conflicts: actions.filter((action) => action.status === "conflict" || action.status === "error").length,
    changed: actions.filter((action) => ["created", "updated", "removed"].includes(action.status)).length,
  };
}
