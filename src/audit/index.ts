import { spawnSync } from "node:child_process";
import path from "node:path";
import { isAuditable, runRules } from "./rules.js";
import { mergeScan, type ScanResult } from "./findings.js";

export * from "./findings.js";
export { runRules, isAuditable } from "./rules.js";

/** Every auditable source file the project's file policy allows. */
export async function projectSources(root: string): Promise<string[]> {
  const { collectProjectFiles, ProjectFilePolicy } = await import("../project-files/index.js");
  const policy = await ProjectFilePolicy.load(root);
  const files = await collectProjectFiles(policy, { accept: file => isAuditable(file.replace(/\\/g, "/")) });
  return files.map(file => (path.isAbsolute(file) ? path.relative(policy.root, file) : file).replace(/\\/g, "/")).filter(isAuditable);
}

/** Files changed on this branch (against main/master) plus uncommitted ones; undefined without git. */
function changedFiles(root: string): string[] | undefined {
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (git("rev-parse", "--is-inside-work-tree").status !== 0) return undefined;
  const base = ["main", "master", "origin/main", "origin/master"].map(ref => git("merge-base", "HEAD", ref)).find(result => result.status === 0)?.stdout.trim();
  const names = new Set<string>();
  for (const result of [base ? git("diff", "--name-only", base) : undefined, git("diff", "--name-only", "HEAD"), git("ls-files", "--others", "--exclude-standard")]) {
    for (const line of result?.stdout.split("\n") ?? []) if (line.trim()) names.add(line.trim());
  }
  return [...names];
}

export interface AuditScan extends ScanResult { area: string; files: number; ms: number }

/**
 * Run the model-free rules over an area and merge them into the findings log. `area` is a path
 * prefix, "all", or empty for the files changed on this branch (all files when there are none).
 * Peer comparison always uses the whole project, so a changed file is compared with its siblings.
 */
export async function scanArea(root: string, area?: string): Promise<AuditScan> {
  const started = Date.now();
  const sources = await projectSources(root);
  let scope: string[];
  let label: string;
  const prefix = area?.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
  if (prefix && prefix !== "all" && prefix !== ".") {
    scope = sources.filter(file => file === prefix || file.startsWith(`${prefix}/`));
    label = prefix;
  } else if (prefix === "all" || prefix === ".") {
    scope = sources;
    label = "all";
  } else {
    const changed = new Set(changedFiles(root) ?? []);
    scope = sources.filter(file => changed.has(file));
    label = "changed files";
    if (!scope.length) { scope = sources; label = "all (no changed files)"; }
  }
  const results = await runRules(root, scope, sources);
  const merged = await mergeScan(root, results, scope);
  return { ...merged, area: label, files: scope.length, ms: Date.now() - started };
}
