/**
 * The model-free audit rules, run on the lines an edit changed (TKT-037). `gw audit` and CI run
 * them over a branch; at edit time the agent can still fix a finding in the same turn, at no token
 * cost when there is none. Only findings on changed lines are reported, so code the edit did not
 * touch never interrupts the task. A finding that may be deliberate (a route with no permission
 * check) carries the rules' own question instead of a verdict.
 */
import { runProcess } from "../process/index.js";

/** New-side line numbers this file changed against HEAD; every line for a new file; undefined outside git. */
export async function changedLineSet(root: string, file: string): Promise<Set<number> | "all" | undefined> {
  const tracked = await runProcess({ command: "git", args: ["ls-files", "--error-unmatch", "--", file], cwd: root });
  if (tracked.exitCode !== 0) {
    const inside = await runProcess({ command: "git", args: ["rev-parse", "--is-inside-work-tree"], cwd: root });
    return inside.exitCode === 0 ? "all" : undefined;
  }
  const diff = await runProcess({ command: "git", args: ["diff", "-U0", "--no-color", "--no-ext-diff", "HEAD", "--", file], cwd: root, maxBuffer: 20 * 1024 * 1024 });
  if (diff.exitCode !== 0) return undefined;
  const lines = new Set<number>();
  for (const match of diff.stdout.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    for (let line = start; line < start + count; line++) lines.add(line);
  }
  return lines;
}

/**
 * Peer files for comparison: the `limit` files nearest the edited one by path (same directory
 * first). Parsing costs about 4.5 ms a file, so the whole project (as `gw audit` and CI use) would
 * add most of a second to every edit; peer rules compare siblings, which are near by path.
 */
export function peerFiles(sources: string[], file: string, limit = 60): string[] {
  if (sources.length <= limit) return sources.includes(file) ? sources : [...sources, file];
  const parts = file.split("/");
  const shared = (other: string) => { const segments = other.split("/"); let count = 0; while (count < parts.length - 1 && segments[count] === parts[count]) count++; return count; };
  const nearest = sources.map((source, index) => ({ source, index, near: shared(source) })).sort((a, b) => b.near - a.near || a.index - b.index).slice(0, limit).map(item => item.source);
  return nearest.includes(file) ? nearest : [...nearest, file];
}

/** The note for findings on the lines an edit changed in `file`, or undefined. */
export async function editAuditNote(root: string, file: string): Promise<string | undefined> {
  if (!/\.[cm]?[jt]sx?$/i.test(file)) return undefined;
  const changed = await changedLineSet(root, file);
  if (!changed || changed !== "all" && !changed.size) return undefined;
  // A comment or whitespace edit (a typo fix) cannot add a finding. Checked before the rules load:
  // loading them loads the TypeScript compiler (about 0.3 s), and parsing the peers costs more.
  if (changed !== "all" && (await (await import("../verify/trivial-change.js")).commentOnlyChanges(root, [file])).has(file)) return undefined;
  const { isAuditable, runRules } = await import("../audit/rules.js");
  if (!isAuditable(file)) return undefined;
  const { projectSources } = await import("../audit/index.js");
  const findings = (await runRules(root, [file], peerFiles(await projectSources(root), file)))
    .filter(finding => finding.file === file && (changed === "all" || changed.has(finding.line)));
  if (!findings.length) return undefined;
  const lines = findings.slice(0, 3).map(finding => {
    const head = `  - ${file}:${finding.line} [${finding.severity}] ${finding.title}`;
    return finding.ask ? `${head}\n    If this is deliberate, keep it; else fix it. ${finding.ask}` : `${head}\n    ${finding.detail}`;
  });
  const more = findings.length > 3 ? `\n  (+${findings.length - 3} more; \`gw audit ${file}\` lists them)` : "";
  return `GraphWard (${file}): the audit rules flag lines this edit changed:\n${lines.join("\n")}${more}`;
}
