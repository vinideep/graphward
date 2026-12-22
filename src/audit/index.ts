import { spawnSync } from "node:child_process";
import path from "node:path";
import { hostEnv } from "../process/host-env.js";
import { inventoryFor, isAuditable, runRules } from "./rules.js";
import { mergeScan, routeCoverage, type Finding, type RouteStatus, type ScanResult } from "./findings.js";

export * from "./findings.js";
export { runRules, isAuditable, inventoryFor } from "./rules.js";
export { planAudit, auditSettings, DEFAULT_MODELS, type AuditPlan, type AuditTask, type AuditPhase, type AuditModels } from "./plan.js";

/** Every auditable source file the project's file policy allows. */
export async function projectSources(root: string): Promise<string[]> {
  const { collectProjectFiles, ProjectFilePolicy } = await import("../project-files/index.js");
  const policy = await ProjectFilePolicy.load(root);
  const files = await collectProjectFiles(policy, { accept: file => isAuditable(file.replace(/\\/g, "/")) });
  return files.map(file => (path.isAbsolute(file) ? path.relative(policy.root, file) : file).replace(/\\/g, "/")).filter(isAuditable);
}

/** Files changed on this branch (against main/master) plus uncommitted ones; undefined without git. */
function changedFiles(root: string): string[] | undefined {
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, env: hostEnv(), encoding: "utf8" });
  if (git("rev-parse", "--is-inside-work-tree").status !== 0) return undefined;
  const base = ["main", "master", "origin/main", "origin/master"].map(ref => git("merge-base", "HEAD", ref)).find(result => result.status === 0)?.stdout.trim();
  const names = new Set<string>();
  for (const result of [base ? git("diff", "--name-only", base) : undefined, git("diff", "--name-only", "HEAD"), git("ls-files", "--others", "--exclude-standard")]) {
    for (const line of result?.stdout.split("\n") ?? []) if (line.trim()) names.add(line.trim());
  }
  return [...names];
}

export interface AuditScan extends ScanResult { area: string; files: number; ms: number; routes: RouteStatus[] }

/**
 * Run the model-free rules over an area and merge them into the findings log. `area` is a path
 * prefix, "all", or empty for the files changed on this branch (all files when there are none).
 * Peer comparison always uses the whole project, so a changed file is compared with its siblings.
 */
/** The files an area covers, and the whole project for peer comparison. */
export async function auditScope(root: string, area?: string): Promise<{ files: string[]; sources: string[]; label: string }> {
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
  return { files: scope, sources, label };
}

export async function scanArea(root: string, area?: string): Promise<AuditScan> {
  const started = Date.now();
  const { files: scope, sources, label } = await auditScope(root, area);
  const results = await runRules(root, scope, sources);
  const merged = await mergeScan(root, results, scope);
  const routes = await routeCoverage(root, await inventoryFor(root, scope));
  return { ...merged, area: label, files: scope.length, ms: Date.now() - started, routes };
}

/**
 * The scan as a note for the agent's context. The prompt hook runs the scan itself on
 * `/graphward audit`, so the findings reach the agent whether or not it calls the tool: in the
 * real-project benchmark the agent twice read the code with Bash and never called `audit`.
 */
export function auditNote(scan: AuditScan, limit = 25): string {
  const lines = [`GraphWard audit scan of ${scan.area} (${scan.files} files, ${scan.ms} ms, no model).`];
  const checked = scan.active.filter(finding => finding.source === "model" || finding.status === "confirmed");
  const leads = scan.active.filter(finding => !checked.includes(finding));
  const line = (finding: Finding) => `${finding.id} ${finding.severity} ${finding.category} ${finding.file}:${finding.line}: ${finding.title}`;
  if (checked.length) {
    lines.push("Findings already checked:");
    for (const finding of checked.slice(0, limit)) lines.push(`- ${line(finding)}`);
  }
  if (leads.length) {
    // On a held-out project most leads were false alarms, and an agent that saw them as a list of
    // findings restated them; grouped by rule they read as what they are.
    lines.push(`Rule leads: ${leads.length} pattern matches, often false alarms. Never report one before reading its code; the review tasks from \`audit\` plan check the leads in their files.`);
    const byRule = new Map<string, Finding[]>();
    for (const finding of leads) byRule.set(finding.rule ?? finding.category, [...(byRule.get(finding.rule ?? finding.category) ?? []), finding]);
    const severity = { high: 0, medium: 1, low: 2 } as const;
    for (const [rule, items] of [...byRule].sort((a, b) => Math.min(...a[1].map(f => severity[f.severity])) - Math.min(...b[1].map(f => severity[f.severity])) || b[1].length - a[1].length)) {
      const shown = [...items].sort((a, b) => severity[a.severity] - severity[b.severity]).slice(0, 2);
      lines.push(`- ${rule} (${items.length}): ${shown.map(line).join("; ")}${items.length > shown.length ? "; ..." : ""}`);
    }
  }
  if (!scan.active.length) lines.push("The rules found nothing in this area.");
  if (scan.toAsk.length) {
    lines.push("These leads may be deliberate. Ask them at step 2, after the first review round, skipping any a review task dismissed; in ONE AskUserQuestion call with these options, then record each choice with `audit` answer:");
    lines.push(`Options: ${scan.toAsk[0].options.join(" | ")}`);
    for (const item of scan.toAsk.slice(0, 4)) lines.push(`- ${item.id}: ${item.question}`);
  }
  if (scan.remembered.length) lines.push(`Already answered for unchanged code (do not ask again): ${scan.remembered.slice(0, 8).map(item => `${item.id} ${item.status}${item.reason ? ` (${item.reason})` : ""}`).join("; ")}.`);
  if (scan.routes.length) {
    const open = scan.routes.filter(route => !route.reviewed);
    lines.push(`Route checklist: ${scan.routes.length} routes, ${scan.routes.length - open.length} reviewed; the audit is not done while any is unreviewed. \`audit\` plan hands them out (\`audit\` routes lists them all).`);
    for (const route of open.slice(0, 15)) lines.push(`- ${route.key} (line ${route.line}): login ${route.login}, role check ${route.role ? "yes" : "no"}, ids ${route.ids.join("/") || "-"}, owner check ${route.ownerCheck ? "yes" : "no"}, ${route.action}`);
    if (open.length > 15) lines.push(`- ...and ${open.length - 15} more.`);
  }
  lines.push(
    "Steps (do not check the leads yourself first; the review tasks do):",
    "1. `audit` plan (pass budget: the USD you have left, when your host shows a cap): one round of review tasks for the riskiest routes and files, each with a model. Start them all in one message as foreground subagents with each task's model and its prompt unchanged; on a host without subagents, do them yourself in order.",
    "2. Ask the user the questions still open, from the tasks and the leads above, in ONE AskUserQuestion call; record each answer.",
    "3. `audit` plan {phase: \"verify\"}: prove this round's findings with failing tests, or dismiss what the tasks show is safe. Do this before the next round and before reporting.",
    "Repeat 1-3 for the next round while budget is left; plan says how many routes and files wait.",
    "4. `audit` plan {phase: \"search\"}: look for repeats of each proven bug.",
    "5. Report the findings by severity; fix only what the user picks.",
  );
  return lines.join("\n");
}
