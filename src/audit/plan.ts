import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listFindings, reviewedFiles, routeCoverage, type Finding, type RouteStatus } from "./findings.js";
import { inventoryFor } from "./rules.js";

/**
 * Model routing for the audit. GraphWard cannot start models itself, so `plan` hands the main
 * agent ready-to-run tasks, each with a model tier: the agent starts them in parallel as
 * subagents (Claude Code's Agent tool takes `model`), or runs them itself one by one on a host
 * without subagents. Review slices go to a mid tier, proving to the strongest, and searching
 * for repeats of a confirmed bug to the cheapest. Nothing is installed: agent files would be
 * listed to the model on every request.
 *
 * Review runs in rounds, riskiest code first, with verify between rounds: on a held-out project
 * (Outline, 264 routes, $3.50 cap) one agent spent the whole budget reviewing and proved nothing,
 * and another dropped the subagents to save money. A small round, then proof, then the next round
 * leaves proven findings wherever the money runs out.
 */
export type AuditPhase = "review" | "verify" | "search";
export interface AuditModels { review: string; verify: string; search: string }
export interface AuditTask { id: string; role: AuditPhase; model: string; title: string; prompt: string }
export interface AuditRound { routes: number; files: number; remainingRoutes: number; remainingFiles: number }
export interface AuditPlan { phase: AuditPhase; area: string; models: AuditModels; parallel: number; budget?: number; round?: AuditRound; tasks: AuditTask[]; how: string; next: string }

export const DEFAULT_MODELS: AuditModels = { review: "sonnet", verify: "opus", search: "haiku" };
const MAX_PARALLEL = 8;
const RISKY_FILES = 12;
const VERIFY_PER_TASK = 3;
/** One review task's share of a round: a slice small enough to read with care. */
const ROUTES_PER_TASK = 12;
const FILES_PER_TASK = 2;
/**
 * Rough cost of one task in USD, used only when the agent passes the budget it has left. From the
 * Outline runs (a review subagent on Sonnet, a verify subagent on Opus); an estimate, not a price.
 */
const TASK_USD: Record<AuditPhase, number> = { review: 0.45, verify: 0.6, search: 0.1 };
/** Share of the budget a review round may plan for; the rest is kept for proving what it finds. */
const REVIEW_SHARE = 0.5;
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

/** Routes most likely to hide a missing check come first: no login, ids without an owner check, changes. */
function routeRisk(route: RouteStatus): number {
  return (route.login === "none" ? 3 : 0) + (route.ids.length && !route.ownerCheck ? 3 : 0) + (route.action === "destroy" ? 3 : route.action === "change" ? 2 : 0) + (route.role ? 0 : 1) + (route.key.match(RISK_WORDS) ?? []).length;
}

/** How many tasks of a phase fit the budget left, or `parallel` when the budget is unknown. */
function taskCount(phase: AuditPhase, parallel: number, budget: number | undefined): number {
  if (budget === undefined) return phase === "search" ? parallel * 2 : parallel;
  const share = phase === "review" ? REVIEW_SHARE : 0.9;
  return Math.max(0, Math.min(phase === "search" ? parallel * 2 : parallel, Math.floor((budget * share) / TASK_USD[phase])));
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
const CLI = `node ${JSON.stringify(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../cli/index.js").replace(/\\/g, "/"))}`;

function rules(): string {
  return [
    "Rules: do not edit source files and do not ask the user anything (you cannot reach them).",
    "Record each problem as soon as you have checked it, with the GraphWard MCP tool `mcp__graphward__audit` (`mcp__plugin_graphward_graphward__audit` with the plugin) (load it with ToolSearch if it is deferred), action record, finding {category, severity, file, line, title, example, fix?, ask?}. The example is input, actual result, expected result. When the behaviour might be on purpose or relied on by another system, put the question in `ask`; the main agent asks the user.",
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
    lines.push(`When you have read them, mark them with \`audit\` action reviewed, routes: the file paths above; without the tool: ${CLI} audit reviewed '<file>' ...`);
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

export async function planAudit(root: string, scope: { files: string[]; label: string }, phase: AuditPhase = "review", budget?: number): Promise<AuditPlan> {
  const { models, parallel } = await auditSettings(root);
  const all = await listFindings(root);
  const inScope = new Set(scope.files);
  const tasks: AuditTask[] = [];
  const count = taskCount(phase, parallel, budget);
  const lowBudget = "The budget left is too small for another task. Report now: the findings by severity, which are proven, and which routes are still unreviewed (`audit` routes).";
  let next: string;
  let round: AuditRound | undefined;
  if (phase === "review") {
    const routes = (await routeCoverage(root, await inventoryFor(root, scope.files))).filter(route => !route.reviewed);
    const routeFiles = new Set(routes.map(route => route.file));
    const open = all.filter(finding => finding.status === "open" && inScope.has(finding.file));
    const done = await reviewedFiles(root, scope.files);
    const risky = (await riskyFiles(root, scope.files, routeFiles, open)).filter(item => !done.has(item.file));
    const leadsIn = (files: Set<string>) => open.filter(finding => finding.source === "rule" && files.has(finding.file));
    // This round: the riskiest routes and files that fit `count` tasks; the rest wait for the next round.
    const pickedRoutes = [...routes].sort((a, b) => routeRisk(b) - routeRisk(a) || a.key.localeCompare(b.key)).slice(0, count * ROUTES_PER_TASK);
    const pickedFiles = risky.slice(0, count * FILES_PER_TASK);
    round = { routes: pickedRoutes.length, files: pickedFiles.length, remainingRoutes: routes.length - pickedRoutes.length, remainingFiles: risky.length - pickedFiles.length };
    const byFile = [...new Set(pickedRoutes.map(route => route.file))].map(file => ({ routes: pickedRoutes.filter(route => route.file === file), files: [] as string[] }));
    // A file with many picked routes is split so one slice does not hold the whole router.
    const units = [
      ...byFile.flatMap(unit => Array.from({ length: Math.ceil(unit.routes.length / ROUTES_PER_TASK) }, (_, index) => ({ routes: unit.routes.slice(index * ROUTES_PER_TASK, (index + 1) * ROUTES_PER_TASK), files: [] as string[], weight: Math.min(ROUTES_PER_TASK, unit.routes.length - index * ROUTES_PER_TASK) * 40 }))),
      ...pickedFiles.map(item => ({ routes: [] as RouteStatus[], files: [item.file], weight: item.lines })),
    ];
    const handed = new Set<string>();
    balance(units, unit => unit.weight, count).forEach((group, index) => {
      const groupRoutes = group.flatMap(unit => unit.routes);
      const groupFiles = group.flatMap(unit => unit.files);
      const files = new Set([...groupRoutes.map(route => route.file), ...groupFiles]);
      // A router split across slices hands its leads to the first slice only.
      const leads = leadsIn(files).filter(lead => !handed.has(lead.id));
      leads.forEach(lead => handed.add(lead.id));
      tasks.push({ id: `review-${index + 1}`, role: "review", model: models.review, title: `${groupRoutes.length} route(s), ${groupFiles.length} file(s), ${leads.length} lead(s)`, prompt: reviewPrompt(scope.label, groupRoutes, groupFiles, leads) });
    });
    const left = round.remainingRoutes + round.remainingFiles;
    next = `When these review tasks finish: ask the user the open questions in ONE AskUserQuestion call, then call audit plan {phase: "verify"} to prove this round's findings before reviewing more. ${left ? `${round.remainingRoutes} route(s) and ${round.remainingFiles} risky file(s) wait for later rounds: after verify, call audit plan {phase: "review"} again while budget is left (pass budget: the USD you have left, when your host shows a cap).` : "Nothing waits for another round."}`;
  } else if (phase === "verify") {
    const severity = { high: 0, medium: 1, low: 2 } as const;
    const ready = all
      // A rule lead is proven only once someone confirmed it; an unchecked lead is not worth a strong model.
      .filter(finding => !finding.proof?.failedAt && (finding.status === "confirmed" || (finding.status === "open" && finding.source === "model" && !finding.ask)))
      .filter(finding => !scope.files.length || inScope.has(finding.file))
      .sort((a, b) => severity[a.severity] - severity[b.severity]);
    for (let index = 0; index < ready.length && tasks.length < count; index += VERIFY_PER_TASK) {
      const batch = ready.slice(index, index + VERIFY_PER_TASK);
      tasks.push({ id: `verify-${tasks.length + 1}`, role: "verify", model: models.verify, title: batch.map(finding => finding.id).join(", "), prompt: verifyPrompt(batch) });
    }
    const waiting = ready.length - tasks.length * VERIFY_PER_TASK;
    next = `When the verify tasks finish: dismiss (with the cite they give) the findings they showed are wrong. Then, while budget is left: audit plan {phase: "review"} for the next round${waiting > 0 ? `, or audit plan {phase: "verify"} again (${waiting} finding(s) still wait for proof)` : ""}; at the end, audit plan {phase: "search"} for repeats of the proven bugs.`;
  } else {
    const proven = all.filter(finding => finding.proof?.failedAt && finding.status === "confirmed").slice(0, count);
    for (const finding of proven) tasks.push({ id: `search-${finding.id}`, role: "search", model: models.search, title: `repeats of ${finding.id}`, prompt: searchPrompt(finding) });
    next = "Read each repeat the search tasks report and record the real ones with audit record (file, line, example). Then report the findings to the user; fix only what they choose.";
  }
  if (!tasks.length) {
    next = count === 0 ? lowBudget
      : phase === "review" ? "Nothing left to review: every route is reviewed and no risky file remains. Call audit plan {phase: \"verify\"}."
      : phase === "verify" ? "No finding is waiting for proof. Call audit plan {phase: \"review\"} for the next round, or audit plan {phase: \"search\"} if bugs were proven."
      : "No proven bug to search for. Report the findings to the user.";
  }
  return { phase, area: scope.label, models, parallel, ...(budget !== undefined ? { budget } : {}), ...(round ? { round } : {}), tasks, how: HOW, next };
}
