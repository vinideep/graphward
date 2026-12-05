import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listFindings, routeCoverage, type Finding, type RouteStatus } from "./findings.js";
import { inventoryFor } from "./rules.js";

/**
 * Model routing for the audit. GraphWard cannot start models itself, so `plan` hands the main
 * agent ready-to-run tasks, each with a model tier: the agent starts them in parallel as
 * subagents (Claude Code's Agent tool takes `model`), or runs them itself one by one on a host
 * without subagents. Review slices go to a mid tier, proving to the strongest, and searching
 * for repeats of a confirmed bug to the cheapest. Nothing is installed: agent files would be
 * listed to the model on every request.
 */
export type AuditPhase = "review" | "verify" | "search";
export interface AuditModels { review: string; verify: string; search: string }
export interface AuditTask { id: string; role: AuditPhase; model: string; title: string; prompt: string }
export interface AuditPlan { phase: AuditPhase; area: string; models: AuditModels; parallel: number; tasks: AuditTask[]; how: string; next: string }

export const DEFAULT_MODELS: AuditModels = { review: "sonnet", verify: "opus", search: "haiku" };
const MAX_PARALLEL = 8;
const RISKY_FILES = 12;
const VERIFY_PER_TASK = 3;
/** Words in a path or file that mark code where a wrong rule costs money, data or access. */
const RISK_WORDS = /auth|login|session|token|password|permission|role|admin|tenant|owner|account|payment|pay|price|invoice|billing|refund|discount|coupon|balance|ledger|transfer|order|checkout|tax|quota|limit|secret|crypt|upload|export|import|delete|webhook/gi;
const TEST_FILE = /(^|\/)(test|tests|__tests__|spec|e2e|fixtures?)\/|\.(test|spec)\.[cm]?[jt]sx?$/i;

export async function auditSettings(root: string): Promise<{ models: AuditModels; parallel: number }> {
  const { loadGwConfig } = await import("../config/index.js");
  const audit = ((await loadGwConfig(root).catch(() => ({}))) as { audit?: { models?: Partial<AuditModels>; parallel?: unknown } }).audit ?? {};
  const models = { ...DEFAULT_MODELS };
  for (const key of Object.keys(models) as Array<keyof AuditModels>) {
    const value = audit.models?.[key];
    if (typeof value === "string" && value.trim()) models[key] = value.trim();
  }
  const parallel = typeof audit.parallel === "number" && audit.parallel >= 1 ? Math.min(MAX_PARALLEL, Math.floor(audit.parallel)) : 4;
  return { models, parallel };
}

/** Non-route files ranked by risk words and open rule findings; tests and tiny files are skipped. */
async function riskyFiles(root: string, files: string[], routeFiles: Set<string>, open: Finding[]): Promise<Array<{ file: string; lines: number; score: number }>> {
  const findingsIn = new Map<string, number>();
  for (const finding of open) findingsIn.set(finding.file, (findingsIn.get(finding.file) ?? 0) + 1);
  const ranked: Array<{ file: string; lines: number; score: number }> = [];
  for (const file of files) {
    if (routeFiles.has(file) || TEST_FILE.test(file)) continue;
    const text = await readFile(path.join(root, file), "utf8").catch(() => "");
    const lines = text.split("\n").length;
    if (lines < 15) continue;
    const words = new Set((text.match(RISK_WORDS) ?? []).map(word => word.toLowerCase())).size;
    const named = (file.match(RISK_WORDS) ?? []).length;
    const score = words + 3 * named + 4 * (findingsIn.get(file) ?? 0);
    if (score >= 3) ranked.push({ file, lines, score });
  }
  return ranked.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file)).slice(0, RISKY_FILES);
}

/** Split units into at most `count` groups of similar weight, keeping each unit whole. */
function balance<T>(units: T[], weight: (unit: T) => number, count: number): T[][] {
  const groups = Array.from({ length: Math.max(1, Math.min(count, units.length)) }, () => ({ items: [] as T[], load: 0 }));
  for (const unit of [...units].sort((a, b) => weight(b) - weight(a))) {
    const lightest = groups.reduce((min, group) => (group.load < min.load ? group : min));
    lightest.items.push(unit);
    lightest.load += weight(unit);
  }
  return groups.map(group => group.items).filter(items => items.length);
}

/** The CLI next to this module, so a subagent with only a shell can write to the log. */
const CLI = `node ${JSON.stringify(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../cli/index.js"))}`;

function rules(): string {
  return [
    "Rules: do not edit source files and do not ask the user anything (you cannot reach them).",
    "Record each problem as soon as you have checked it, with the GraphWard MCP tool `mcp__graphward__audit` (load it with ToolSearch if it is deferred), action record, finding {category, severity, file, line, title, example, fix?, ask?}. The example is input, actual result, expected result. When the behaviour might be on purpose or relied on by another system, put the question in `ask`; the main agent asks the user.",
    `Without that tool, run from the project root: ${CLI} audit record '<the same finding as JSON>'.`,
    "Record only what you read in the code; a guess is not a finding. Finish with the ids you recorded and anything you could not check.",
  ].join("\n");
}

function reviewPrompt(area: string, routes: RouteStatus[], files: string[], leads: Finding[]): string {
  const lines = [`You are reviewing part of a GraphWard audit of ${area}. Find logic, business-logic and security problems that rules cannot see: wrong business rules and calculations, missing ownership, role and tenant checks, state changes without a guard, unsafe input handling.`];
  if (routes.length) {
    lines.push("", "Routes (review every one: who may call it, on whose records, what it changes; check the login, role and owner facts below against the code):");
    for (const route of routes) lines.push(`- ${route.key} (line ${route.line}): login ${route.login}, role check ${route.role ? "yes" : "no"}, ids ${route.ids.join("/") || "-"}, owner check ${route.ownerCheck ? "yes" : "no"}, ${route.action}`);
    lines.push(`When you have reviewed them, mark them with \`audit\` action reviewed, routes: the keys above (the text before the line number); without the tool: ${CLI} audit reviewed '<key>' '<key>' ...`);
  }
  if (files.length) {
    lines.push("", "Files (read each in full, and follow its calls one level where a rule or check lives):");
    for (const file of files) lines.push(`- ${file}`);
  }
  if (leads.length) {
    lines.push("", "Rule leads in your files (from pattern rules, often false alarms; do not copy them as findings). Check each: when the code shows it is safe, dismiss it with `audit` dismiss {id, reason, cite: file:line}; when it is a real bug, say so in your reply with the reason.");
    for (const lead of leads) lines.push(`- ${lead.id} ${lead.file}:${lead.line}: ${lead.title}`);
  }
  lines.push("", rules());
  return lines.join("\n");
}

function verifyPrompt(findings: Finding[]): string {
  const lines = [`You are proving GraphWard audit findings. For each finding below: read its code; write the smallest test, in the project's own test style and folder, that fails while the bug is there and would pass once it is fixed; then run \`mcp__graphward__audit\` action prove {id, test, command?} (command: how this project runs that one test), or without the tool ${CLI} audit prove <id> <test> '<command>'. Do not fix the bug and do not edit source files other than the new test.`, "If the code shows the finding is wrong, do not prove it: say why with the file:line that makes it safe, so the main agent can dismiss it. Do not ask the user anything.", ""];
  for (const finding of findings) lines.push(`- ${finding.id} ${finding.severity} ${finding.category} ${finding.file}:${finding.line}: ${finding.title}${finding.example ? ` Example: ${finding.example}` : ""}`);
  lines.push("", "Finish with each id and its outcome (proven, test passes, or wrong with the cite).");
  return lines.join("\n");
}

function searchPrompt(finding: Finding): string {
  return [
    `A GraphWard audit confirmed this bug: ${finding.id} ${finding.file}:${finding.line}: ${finding.title}.${finding.detail ? ` ${finding.detail}` : ""}`,
    "Search the rest of the project for the same mistake (the same call, check or calculation missing or wrong in sibling code). Use grep and read each hit's surrounding code.",
    "Do not record findings and do not edit files. Reply with one line per real repeat: file:line and why it is the same bug. Reply \"none\" when there is none. Leave out hits where the code handles it.",
  ].join("\n");
}

const HOW = "Start every task at once as a subagent with its model, in the foreground so their reports come back before you go on (Claude Code: in one message, one Agent call per task with subagent_type general-purpose, model = the task's model, run_in_background false, prompt = the task's prompt exactly as given: it says how to record findings and mark routes, so do not rewrite or shorten it). On a host without subagents, or when a model is not available, do each task yourself in order. Subagents cannot ask the user: when they finish, ask the user the open `ask` questions in ONE AskUserQuestion call and record the answers.";

export async function planAudit(root: string, scope: { files: string[]; label: string }, phase: AuditPhase = "review"): Promise<AuditPlan> {
  const { models, parallel } = await auditSettings(root);
  const all = await listFindings(root);
  const inScope = new Set(scope.files);
  const tasks: AuditTask[] = [];
  let next: string;
  if (phase === "review") {
    const routes = (await routeCoverage(root, await inventoryFor(root, scope.files))).filter(route => !route.reviewed);
    const routeFiles = new Set(routes.map(route => route.file));
    const open = all.filter(finding => finding.status === "open" && inScope.has(finding.file));
    const risky = await riskyFiles(root, scope.files, routeFiles, open);
    const leadsIn = (files: Set<string>) => open.filter(finding => finding.source === "rule" && files.has(finding.file));
    const byFile = [...routeFiles].map(file => ({ routes: routes.filter(route => route.file === file), files: [] as string[], weight: routes.filter(route => route.file === file).length * 40 }));
    const units = [...byFile, ...risky.map(item => ({ routes: [] as RouteStatus[], files: [item.file], weight: item.lines }))];
    // A file with many routes is split so one slice does not hold the whole router.
    const split = units.flatMap(unit => unit.routes.length > 25 ? Array.from({ length: Math.ceil(unit.routes.length / 25) }, (_, index) => ({ ...unit, routes: unit.routes.slice(index * 25, index * 25 + 25), weight: 1000 })) : [unit]);
    const handed = new Set<string>();
    balance(split, unit => unit.weight, parallel).forEach((group, index) => {
      const groupRoutes = group.flatMap(unit => unit.routes);
      const groupFiles = group.flatMap(unit => unit.files);
      const files = new Set([...groupRoutes.map(route => route.file), ...groupFiles]);
      // A router split across slices hands its leads to the first slice only.
      const leads = leadsIn(files).filter(lead => !handed.has(lead.id));
      leads.forEach(lead => handed.add(lead.id));
      tasks.push({ id: `review-${index + 1}`, role: "review", model: models.review, title: `${groupRoutes.length} route(s), ${groupFiles.length} file(s), ${leads.length} lead(s)`, prompt: reviewPrompt(scope.label, groupRoutes, groupFiles, leads) });
    });
    next = "When the review tasks finish: ask the user the open questions, then call audit plan {phase: \"verify\"} before you report: the audit is not done until its findings are proven or dismissed.";
  } else if (phase === "verify") {
    const severity = { high: 0, medium: 1, low: 2 } as const;
    const ready = all
      // A rule lead is proven only once someone confirmed it; an unchecked lead is not worth a strong model.
      .filter(finding => !finding.proof?.failedAt && (finding.status === "confirmed" || (finding.status === "open" && finding.source === "model" && !finding.ask)))
      .filter(finding => !scope.files.length || inScope.has(finding.file))
      .sort((a, b) => severity[a.severity] - severity[b.severity]);
    for (let index = 0; index < ready.length && tasks.length < parallel * 2; index += VERIFY_PER_TASK) {
      const batch = ready.slice(index, index + VERIFY_PER_TASK);
      tasks.push({ id: `verify-${tasks.length + 1}`, role: "verify", model: models.verify, title: batch.map(finding => finding.id).join(", "), prompt: verifyPrompt(batch) });
    }
    next = "When the verify tasks finish: dismiss (with the cite they give) the findings they showed are wrong, then call audit plan {phase: \"search\"} to look for repeats of the proven bugs.";
  } else {
    const proven = all.filter(finding => finding.proof?.failedAt && finding.status === "confirmed").slice(0, parallel * 2);
    for (const finding of proven) tasks.push({ id: `search-${finding.id}`, role: "search", model: models.search, title: `repeats of ${finding.id}`, prompt: searchPrompt(finding) });
    next = "Read each repeat the search tasks report and record the real ones with audit record (file, line, example). Then report the findings to the user; fix only what they choose.";
  }
  if (!tasks.length) next = phase === "review" ? "Nothing left to review: every route is reviewed and no risky file remains. Call audit plan {phase: \"verify\"}." : phase === "verify" ? "No finding is waiting for proof. Call audit plan {phase: \"search\"} if bugs were proven." : "No proven bug to search for. Report the findings to the user.";
  return { phase, area: scope.label, models, parallel, tasks, how: HOW, next };
}
