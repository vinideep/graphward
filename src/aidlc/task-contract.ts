import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { toCanonicalPath, computeProviderSourceSnapshot, type ProviderSourceSnapshot } from "../providers/workspace.js";
import { withLock } from "../manifest/lock.js";
import { classifyRequest, getEngineeringContext } from "../context/orchestrator.js";
import { GRAPH_DEFERRED_NOTE, prepareTaskContext, readContextPreparation } from "../context/preparation.js";
import { loadGwConfig } from "../config/index.js";
import { concreteChangeKind } from "./triage.js";

export interface TaskQuestion { id: string; question: string; options: string[]; answer?: string }
export interface TaskContract {
  /** chore: checks, builds, version bumps and other housekeeping with no behavior change. */
  kind: "feature" | "fix" | "refactor" | "chore";
  request: string;
  intendedUsers: string[];
  behavior: string[];
  nonGoals: string[];
  acceptanceCriteria: string[];
  scope: string[];
  constraints: string[];
  questions: TaskQuestion[];
}
export interface TaskDecisionReceipt {
  schemaVersion: 1; taskId: string; projectRoot: string; revision: number; revisionHash: string;
  contract: TaskContract; updatedAt: string;
  confirmation?: { source: "host-user-prompt" | "host-question-response" | "operator-conversation" | "host-prompt-derived"; assurance: "host-observed" | "conversational" | "prompt-derived"; host: string; sessionId: string; eventHash: string; quote: string; confirmedAt: string; revisionHash: string };
  context?: { preparationId: string; sourceGeneration: string; retrievedAt: string; contribution: unknown; unknowns: string[]; requiresDecision: boolean };
  changeMapping?: Array<{ criterion: string; files: string[]; tests: string[]; rationale: string }>;
  degradedDecision?: { sourceGeneration: string; eventHash: string; acceptedAt: string };
  /**
   * Files added after approval because the graph links them directly to an approved file
   * (importer, import or test). Recorded outside the contract so the approval stays valid;
   * capped and never sensitive. See extendApprovedScope.
   */
  scopeExtensions?: Array<{ file: string; reason: string; extendedAt: string }>;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const identifier = (value: string) => { if (!/^[a-zA-Z0-9_-]{1,100}$/.test(value)) throw new Error("Invalid task ID."); return value; };
const taskPath = (root: string, id: string) => path.join(root, ".graphward/aidlc/tasks", `${identifier(id)}.json`);
const bindingPath = (root: string, host: string, session: string) => path.join(root, ".graphward/aidlc/tasks/sessions", `${digest(`${host}:${session}`)}.json`);
/** Per-file source hashes captured when context is bound, so readiness can tell the task's own in-scope edits from external drift. */
const baselinePath = (root: string, id: string) => path.join(root, ".graphward/aidlc/tasks/baselines", `${identifier(id)}.json`);
interface ContextBaseline { taskId: string; preparationId: string; sourceGeneration: string; sourceHashes: Record<string, string> }
/** Latest user prompt observed by a native hook for a session. Kept in gitignored hook state: prompts never enter committed task receipts. */
const observedPromptPath = (root: string, host: string, session: string) => path.join(root, ".graphward/.hooks-state/prompts", `${digest(`${host}:${session}`)}.json`);
interface ObservedPrompt { host: string; sessionId: string; prompt: string; eventHash: string; observedAt: string }
const OBSERVED_PROMPT_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * hooks.taskGate:
 *  off           - (default when unset) no task gate: edits never wait for a contract or approval.
 *                  The host's own permission system decides what the agent may touch. A contract
 *                  proposed anyway is recorded as confirmed.
 *  confirm       - every contract needs an explicit "Approve scope" answer from the user.
 *  auto-low-risk - the user's prompt approves fixes, chores and fully specified features/refactors
 *                  with a narrow (≤6 entries), non-sensitive scope.
 *  auto          - the user's prompt approves any change request of any size once its clarifying
 *                  questions are answered; only sensitive or project-wide scopes still ask.
 */
export type TaskGateMode = "off" | "confirm" | "auto-low-risk" | "auto";
/** The recorded "quote" of a contract confirmed because hooks.taskGate is off. */
const GATE_OFF_QUOTE = "hooks.taskGate=off";
/**
 * The task gate is retired: every project runs ungated, whatever `hooks.taskGate` says. Configs
 * written before 1.5 still carry "confirm", "auto" or "auto-low-risk"; honouring them kept older
 * installs asking "Approve GraphWard task …" on most edits. `gw doctor` reports the stale value.
 */
export async function taskGateMode(_root: string): Promise<TaskGateMode> {
  return "off";
}

/** Paths whose changes are security-, release- or data-sensitive: never prompt-derived. */
const SENSITIVE_SCOPE = /(^|\/)(auth|security|secrets?|credentials?|migrations?|deploy|infra|terraform|payments?|billing|\.github|\.claude|\.codex|\.agents|\.env)(\/|$|\.)|(^|\/)(settings|gw\.config|package-lock|pnpm-lock|yarn\.lock)(\.json|\.ya?ml)?$/i;
export const MAX_PROMPT_DERIVED_SCOPE = 6;
/**
 * Deterministic eligibility for hooks.taskGate = "auto-low-risk": fully answered questions and a
 * narrow, non-sensitive scope. Which kinds qualify is decided against the user's own prompt
 * (kindAgreement): fixes and chores, and features/refactors the prompt specifies completely.
 * Broad or sensitive scopes always need explicit approval. Returns the reasons a contract is ineligible.
 */
export function promptDerivedIneligibility(contract: TaskContract, mode: TaskGateMode = "auto-low-risk"): string[] {
  const reasons: string[] = [];
  if (contract.questions.some(q => !q.answer)) reasons.push("requirements questions remain unanswered");
  // Under "auto" the scope may be any size; sensitive and project-wide entries still need approval.
  if (mode !== "auto" && contract.scope.length > MAX_PROMPT_DERIVED_SCOPE) reasons.push(`scope has ${contract.scope.length} entries (limit ${MAX_PROMPT_DERIVED_SCOPE})`);
  for (const entry of contract.scope) {
    const normalized = entry.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized || /^(\*\*|\*|\.|\/)?\/?$/.test(normalized) || normalized === "**/*" || normalized.startsWith("../") || path.isAbsolute(normalized)) reasons.push(`scope entry "${entry}" is project-wide or outside the project`);
    else if (SENSITIVE_SCOPE.test(normalized)) reasons.push(`scope entry "${entry}" is sensitive`);
  }
  return reasons;
}

/**
 * The contract kind the user's own words support for prompt-derived confirmation, or undefined.
 * The agent chooses a contract's `kind`; in the benchmark an agent filed a feature as a `chore`
 * and was auto-approved. Prompt-derived confirmation now needs the deterministic request
 * classifier to read the *user's* prompt as a change request of a matching low-risk kind.
 */
export function promptSupportedKind(prompt: string): TaskContract["kind"] | undefined {
  const classification = classifyRequest(prompt);
  if (classification.intent !== "mutate") return undefined;
  if (classification.kind === "bug") return "fix";
  if (classification.kind === "simple") return "chore";
  // A feature/refactor only when the prompt specifies it completely (see concreteChangeKind).
  return concreteChangeKind(prompt);
}
/**
 * hooks.taskGate = "auto": any change request (or an ambiguous reply such as "yes, do all 19")
 * approves its contract. Questions, explanations and planning requests never do.
 */
export function promptChangeKind(prompt: string): TaskContract["kind"] | undefined {
  const classification = classifyRequest(prompt);
  if (classification.intent !== "mutate" && classification.intent !== "ambiguous") return undefined;
  return promptSupportedKind(prompt)
    ?? (classification.kind === "bug" ? "fix"
      : classification.kind === "simple" ? "chore"
      : /\b(?:rename|refactor|restructure|extract|move|split|merge|reorganize)\b/i.test(prompt) ? "refactor"
      : "feature");
}
function kindAgreement(prompt: string, kind: TaskContract["kind"], mode: TaskGateMode = "auto-low-risk"): string | undefined {
  if (mode === "auto") return promptChangeKind(prompt) ? undefined : "the user's latest message is not a change request";
  const supported = promptSupportedKind(prompt);
  if (!supported) return "the user's request is not a bug fix, trivial chore or fully specified feature/refactor";
  if (kind === "fix" && supported !== "fix") return "the user's request does not read as a bug fix";
  if (kind === "chore" && supported !== "chore" && supported !== "fix") return "the user's request does not read as a chore";
  if ((kind === "feature" || kind === "refactor") && supported !== "feature" && supported !== "refactor") return `the user's request does not specify a ${kind} completely`;
  return undefined;
}

async function readObservedPrompt(root: string, host: string, sessionId: string): Promise<ObservedPrompt | undefined> {
  try {
    const value = JSON.parse(await readFile(observedPromptPath(root, host, sessionId), "utf8")) as ObservedPrompt;
    if (value.host !== host || value.sessionId !== sessionId || typeof value.prompt !== "string" || value.eventHash !== digest(value.prompt)) return undefined;
    if (!Number.isFinite(Date.parse(value.observedAt)) || Date.now() - Date.parse(value.observedAt) > OBSERVED_PROMPT_TTL_MS) return undefined;
    return value;
  } catch { return undefined; }
}

function globToRegExp(glob: string): RegExp {
  let pattern = "";
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === "*" && glob[index + 1] === "*") {
      index++;
      if (glob[index + 1] === "/") { index++; pattern += "(?:.*/)?"; } else pattern += ".*";
    } else if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`);
}
/** Scope entries are directory/file prefixes (`src`, `src/`, `README.md`) or globs (`src/**`, `**\/*.md`). */
export function scopeMatches(scope: string, relative: string): boolean {
  const entry = scope.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!entry) return false;
  if (/[*?]/.test(entry)) return globToRegExp(entry).test(relative);
  const base = entry.replace(/\/+$/, "");
  return relative === base || relative.startsWith(`${base}/`);
}
const inScope = (task: TaskDecisionReceipt, relative: string) => task.contract.scope.some(scope => scopeMatches(scope, relative)) || !!task.scopeExtensions?.some(extension => extension.file === relative);

/** Resolve new targets through existing ancestors, including dangling symlinks. */
function canonicalTarget(file: string, depth = 0): string {
  if (depth > 40) throw new Error("Symlink resolution exceeded its safe limit.");
  let current = path.resolve(file);
  const suffix: string[] = [];
  for (;;) {
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink()) return canonicalTarget(path.join(path.resolve(path.dirname(current), readlinkSync(current)), ...suffix), depth + 1);
      return path.join(realpathSync(current), ...suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current)); current = parent;
    }
  }
}

/** Option labels accepted as approval when the question text carries the exact challenge. */
const APPROVAL_LABELS = new Set(["approve scope", "confirm scope", "approve", "confirm"]);
const normalizeLabel = (label: string) => label.trim().replace(/\s*\(recommended\)\s*$/i, "").toLowerCase();

/** Returned with every unconfirmed proposal so agents can discover the host-observable confirmation paths. */
export function confirmationInstructions(challenge: string): string[] {
  return [
    "Show the full contract to the user. Approval must come from the user; assistant statements never count.",
    `Claude Code: call AskUserQuestion with the exact challenge inside the question text and an option labelled "Approve scope" (an option whose label is the exact challenge also works). Challenge: ${challenge}`,
    "Hosts that report the user's prompt to hooks (Claude Code, Codex, Antigravity): the user may instead send the challenge text exactly as their message.",
    "Hosts without prompt/question hooks: the operator runs `gw aidlc confirm-task --id <taskId> --host <host> --unit <sessionId>` in an interactive terminal.",
    "Then call prepare_task_context with taskId, and get_task_readiness before editing. Edits inside the confirmed scope keep the prepared context valid.",
  ];
}

function strings(value: unknown, field: string, required = false): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim())) throw new Error(`${field} must contain nonempty strings.`);
  if (required && !value.length) throw new Error(`${field} cannot be empty.`);
  return value as string[];
}
export function validateTaskContract(input: unknown): TaskContract {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("A complete task contract is required.");
  const value = input as Record<string, unknown>;
  const allowed = ["kind", "request", "intendedUsers", "behavior", "nonGoals", "acceptanceCriteria", "scope", "constraints", "questions"];
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`Unknown contract field: ${key}`);
  if (!["feature", "fix", "refactor", "chore"].includes(value.kind as string) || typeof value.request !== "string" || !value.request.trim()) throw new Error("Task kind and request are required.");
  if (!Array.isArray(value.questions)) throw new Error("Complete questions and answers are required.");
  const ids = new Set<string>();
  const questions = value.questions.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid task question.");
    const q = item as TaskQuestion;
    if (!q.id || ids.has(q.id) || typeof q.question !== "string" || !q.question.trim() || q.answer !== undefined && (typeof q.answer !== "string" || !q.answer.trim())) throw new Error("Questions need unique IDs, full text and nonempty answers when supplied.");
    ids.add(q.id);
    return { id: q.id, question: q.question, options: strings(q.options, "question options"), ...(q.answer ? { answer: q.answer } : {}) };
  });
  return {
    kind: value.kind as TaskContract["kind"], request: value.request,
    intendedUsers: strings(value.intendedUsers, "intendedUsers", value.kind === "feature"),
    behavior: strings(value.behavior, "behavior", true), nonGoals: strings(value.nonGoals, "nonGoals"),
    acceptanceCriteria: strings(value.acceptanceCriteria, "acceptanceCriteria", true), scope: strings(value.scope, "scope", true),
    constraints: strings(value.constraints, "constraints"), questions,
  };
}
async function atomic(location: string, value: unknown) {
  await mkdir(path.dirname(location), { recursive: true }); const temporary = `${location}.tmp-${randomUUID()}`;
  try { await writeFile(temporary, JSON.stringify(value, null, 2) + "\n"); await rename(temporary, location); }
  finally { const { rm } = await import("node:fs/promises"); await rm(temporary, { force: true }); }
}
export async function loadTask(root: string, taskId: string): Promise<TaskDecisionReceipt | undefined> {
  try {
    const receipt = JSON.parse(await readFile(taskPath(root, taskId), "utf8")) as TaskDecisionReceipt;
    const contract = validateTaskContract(receipt.contract);
    if (receipt.schemaVersion !== 1 || receipt.taskId !== taskId || receipt.projectRoot !== toCanonicalPath(root) || !Number.isInteger(receipt.revision) || receipt.revision < 1 || receipt.revisionHash !== digest(JSON.stringify(contract))) throw new Error("Task identity or revision is invalid.");
    return receipt;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
export function confirmationChallenge(task: TaskDecisionReceipt) { return `Approve GraphWard task ${task.taskId} revision ${task.revision} ${task.revisionHash}`; }
export async function proposeTask(root: string, input: unknown, options: { taskId?: string; host?: string; sessionId?: string } = {}) {
  root = toCanonicalPath(root); const contract = validateTaskContract(input); const taskId = identifier(options.taskId ?? randomUUID());
  return withLock(root, async () => {
    const previous = await loadTask(root, taskId);
    for (const question of contract.questions) {
      const prior = previous?.contract.questions.find(item => item.id === question.id && item.question === question.question && JSON.stringify(item.options) === JSON.stringify(question.options));
      if (!question.answer && prior?.answer) question.answer = prior.answer;
    }
    const revisionHash = digest(JSON.stringify(contract));
    const task: TaskDecisionReceipt = previous?.revisionHash === revisionHash ? previous : { schemaVersion: 1, taskId, projectRoot: root, revision: (previous?.revision ?? 0) + 1, revisionHash, contract, updatedAt: new Date().toISOString() };
    // hooks.taskGate = "auto-low-risk" / "auto": a request in the user's own observed prompt
    // confirms its contract, so the user is not asked a second time.
    let autoConfirmation: { mode: TaskGateMode; confirmed: boolean; reasons: string[] } | undefined;
    const mode = await taskGateMode(root);
    if (!task.confirmation && mode === "off") {
      const quote = GATE_OFF_QUOTE;
      task.confirmation = { source: "host-prompt-derived", assurance: "prompt-derived", host: options.host ?? "unknown", sessionId: options.sessionId ?? "unknown", eventHash: digest(quote), quote, confirmedAt: new Date().toISOString(), revisionHash: task.revisionHash };
    }
    if (!task.confirmation && options.host && options.sessionId && (mode === "auto" || mode === "auto-low-risk")) {
      const reasons = promptDerivedIneligibility(task.contract, mode);
      const observed = await readObservedPrompt(root, options.host, options.sessionId);
      if (!observed) reasons.push("no user prompt was observed by a native hook for this session");
      else { const disagreement = kindAgreement(observed.prompt, task.contract.kind, mode); if (disagreement) reasons.push(disagreement); }
      if (!reasons.length && observed) {
        task.confirmation = { source: "host-prompt-derived", assurance: "prompt-derived", host: options.host, sessionId: options.sessionId, eventHash: observed.eventHash, quote: observed.prompt, confirmedAt: new Date().toISOString(), revisionHash: task.revisionHash };
      }
      autoConfirmation = { mode, confirmed: !!task.confirmation, reasons };
    }
    await atomic(taskPath(root, taskId), task);
    if (options.host && options.sessionId) await atomic(bindingPath(root, options.host, options.sessionId), { taskId, projectRoot: root });
    const challenge = confirmationChallenge(task);
    // Raised here, before any approval is spent: a feature approved without a recorded
    // discussion used to be rejected only afterwards, costing a second proposal and approval.
    const advisories = task.contract.kind === "feature" && !task.contract.questions.length && !task.confirmation
      ? ["Features usually need a requirements discussion: record the clarifying questions you asked (with the user's answers) before requesting approval, unless the request already specifies the behavior completely."]
      : [];
    return {
      task, challenge, status: task.confirmation ? "confirmed" : "confirmation-required",
      ...(task.confirmation ? {} : { howToConfirm: confirmationInstructions(challenge) }),
      ...(autoConfirmation ? { autoConfirmation: autoConfirmation.confirmed ? { ...autoConfirmation, note: `Confirmed by the user's own prompt under hooks.taskGate=${autoConfirmation.mode}. Set hooks.taskGate to "confirm" to require explicit approval.` } : autoConfirmation } : {}),
      ...(advisories.length ? { advisories } : {}),
    };
  }, { name: ".task-contract.lock" });
}
export async function resolveSessionTask(root: string, host: string, sessionId: string): Promise<TaskDecisionReceipt | undefined> {
  try { const binding = JSON.parse(await readFile(bindingPath(root, host, sessionId), "utf8")); return await loadTask(root, binding.taskId); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
const reducedContextChallenge = (task: TaskDecisionReceipt, generation: string | undefined) => `Accept reduced context for GraphWard task ${task.taskId} ${task.revisionHash} generation ${generation}`;
/** Provider-excluded (oversized) files the task is authorized to touch; only these reduce its coverage. */
const excludedInScope = (task: TaskDecisionReceipt, preparation: { excludedFiles?: string[] } | undefined) => (preparation?.excludedFiles ?? []).filter(file => inScope(task, file));
function isNativeApproval(prompt: string, host: string, challenge: string): boolean {
  if (prompt.trim() === challenge) return true;
  if (host !== "codex") return false;
  const wrapped = /^<send_user_message_question_reply>\s*([\s\S]*)\s*<\/send_user_message_question_reply>$/.exec(prompt.trim());
  if (!wrapped) return false;
  try {
    const replies: unknown = JSON.parse(wrapped[1]);
    return Array.isArray(replies) && replies.some(reply => {
      if (!reply || typeof reply.questionItemId !== "string" || typeof reply.question !== "string" || reply.answer !== challenge || !reply.question.includes(challenge)) return false;
      const identity = JSON.parse(reply.questionItemId);
      return Array.isArray(identity) && ["request_user_input_async", "request_user_input"].includes(identity[0]) && typeof identity[1] === "string" && identity[1].length > 0 && Number.isInteger(identity[2]);
    });
  } catch { return false; }
}
/** Only native hook adapters call this; it is deliberately absent from MCP tools. */
export async function observeUserPrompt(root: string, host: string, sessionId: string, prompt: string) {
  if (!host || !sessionId || !prompt) return { confirmed: false };
  return withLock(root, async () => {
    const task = await resolveSessionTask(root, host, sessionId);
    // Remember the latest genuine user request (not approval/decision replies) for prompt-derived confirmation.
    const isReply = !!task && (isNativeApproval(prompt, host, confirmationChallenge(task)) || prompt.trim().startsWith("Accept reduced context for GraphWard task"));
    const gate = await taskGateMode(root);
    if (!isReply && (gate === "auto" || gate === "auto-low-risk")) {
      await atomic(observedPromptPath(root, host, sessionId), { host, sessionId, prompt, eventHash: digest(prompt), observedAt: new Date().toISOString() } satisfies ObservedPrompt);
    }
    if (!task) return { confirmed: false };
    if (isNativeApproval(prompt, host, confirmationChallenge(task))) {
      if (task.contract.questions.some(q => !q.answer)) return { confirmed: false, reason: "Unanswered requirements questions remain." };
      task.confirmation = { source: "host-user-prompt", assurance: "host-observed", host, sessionId, eventHash: digest(prompt), quote: prompt, confirmedAt: new Date().toISOString(), revisionHash: task.revisionHash };
      await atomic(taskPath(root, task.taskId), task); return { confirmed: true, taskId: task.taskId };
    }
    const preparation = await readContextPreparation(root);
    if (preparation && (preparation.status === "degraded" || task.context?.requiresDecision || excludedInScope(task, preparation).length) && prompt.trim() === reducedContextChallenge(task, preparation.sourceGeneration)) {
      task.degradedDecision = { sourceGeneration: preparation.sourceGeneration, eventHash: digest(prompt), acceptedAt: new Date().toISOString() };
      await atomic(taskPath(root, task.taskId), task); return { confirmed: false, degradedAccepted: true };
    }
    return { confirmed: false };
  }, { name: ".task-contract.lock" });
}
export async function bindTaskContext(root: string, taskId: string, options: { skipClaims?: boolean } = {}) {
  const task = await loadTask(root, taskId); if (!task?.confirmation || task.confirmation.revisionHash !== task.revisionHash) throw new Error("Confirmed current requirements are required before implementation context.");
  const preparation = await readContextPreparation(root); const source = await computeProviderSourceSnapshot(root);
  if (!preparation || preparation.projectRoot !== toCanonicalPath(root) || preparation.sourceGeneration !== source.workspaceHash || ["blocked", "cancelled"].includes(preparation.status)) throw new Error("Current successful context preparation is required.");
  const context = await getEngineeringContext(root, { task: task.contract.request, files: task.contract.scope }, { skipClaims: options.skipClaims });
  return withLock(root, async () => {
    const latest = await loadTask(root, taskId);
    if (!latest || latest.revisionHash !== task.revisionHash || (await computeProviderSourceSnapshot(root)).workspaceHash !== source.workspaceHash) throw new Error("Task revision or source changed during retrieval.");
    // A graph that is behind only because the fast path moved its full rebuild to a background job
    // needs no user decision: that job is already refreshing it, and Stop verification rebuilds
    // the graph itself when a changed file is unmapped.
    const graphRebuilding = preparation.unknowns.some(message => message.startsWith(GRAPH_DEFERRED_NOTE));
    latest.context = { preparationId: preparation.id, sourceGeneration: source.workspaceHash, retrievedAt: context.generatedAt, contribution: context.providerContribution, unknowns: context.unknowns, requiresDecision: context.requiresDecision === true && !graphRebuilding };
    const baseline: ContextBaseline = { taskId, preparationId: preparation.id, sourceGeneration: source.workspaceHash, sourceHashes: source.sourceHashes };
    await atomic(baselinePath(root, taskId), baseline);
    await atomic(taskPath(root, taskId), latest); return { task: latest, context };
  }, { name: ".task-contract.lock" });
}

/**
 * Files whose bytes differ from the bound baseline and fall outside the confirmed scope.
 * Returns undefined when no usable baseline exists (older receipts), so callers fall back
 * to requiring fresh preparation.
 */
async function outOfScopeDrift(root: string, task: TaskDecisionReceipt, current: ProviderSourceSnapshot): Promise<string[] | undefined> {
  let baseline: ContextBaseline;
  try { baseline = JSON.parse(await readFile(baselinePath(root, task.taskId), "utf8")); } catch { return undefined; }
  if (baseline.taskId !== task.taskId || baseline.preparationId !== task.context?.preparationId || baseline.sourceGeneration !== task.context?.sourceGeneration || !baseline.sourceHashes || typeof baseline.sourceHashes !== "object") return undefined;
  const changed = new Set<string>();
  for (const [file, hash] of Object.entries(current.sourceHashes)) if (baseline.sourceHashes[file] !== hash) changed.add(file);
  for (const file of Object.keys(baseline.sourceHashes)) if (!(file in current.sourceHashes)) changed.add(file);
  return [...changed].filter(file => !inScope(task, file)).sort();
}

export async function checkTaskReadiness(root: string, options: { taskId?: string; host?: string; sessionId?: string; stage?: "requirements" | "implementation"; files?: string[] } = {}) {
  const blockers: string[] = [];
  const task = options.taskId ? await loadTask(root, options.taskId) : options.host && options.sessionId ? await resolveSessionTask(root, options.host, options.sessionId) : undefined;
  const mode = await taskGateMode(root);
  // hooks.taskGate = "off" is enforced in the hooks (no edit gate at all). Explicit AI-DLC
  // workflows still ask for a task here; under "off" its proposal confirms itself.
  if (!task) {
    const auto = mode === "auto"
      ? " Under hooks.taskGate=auto, a contract with its questions answered and no sensitive scope, proposed with host and sessionId, is confirmed by the user's own request, with no approval round-trip."
      : mode === "auto-low-risk"
      ? " Under hooks.taskGate=auto-low-risk, a narrow fix/chore contract (≤6 non-sensitive scope entries, questions answered) proposed with host and sessionId is confirmed by the user's own prompt, with no approval round-trip."
      : "";
    // Some hosts (Antigravity's call_mcp_tool) never show the agent a tool's schema, so name the shape here.
    const example = `{"host":"${options.host ?? "<host>"}","sessionId":"${options.sessionId ?? "<sessionId>"}","contract":{"kind":"fix","request":"<the user's request>","intendedUsers":["requester"],"behavior":["<what changes>"],"nonGoals":[],"acceptanceCriteria":["<how it is checked>"],"scope":["<files or folders to edit>"],"constraints":[],"questions":[]}}`;
    return { ready: false, blockers: [`No task contract is bound to this task/session. Call propose_task_contract with arguments like ${example} (kind: feature, fix, refactor or chore) and follow its howToConfirm steps.${auto}`], confirmationAssurance: "unavailable" };
  }
  if (options.host !== undefined || options.sessionId !== undefined) {
    const bound = options.host && options.sessionId ? await resolveSessionTask(root, options.host, options.sessionId) : undefined;
    if (!bound || bound.taskId !== task.taskId || task.confirmation?.host !== options.host || task.confirmation?.sessionId !== options.sessionId) blockers.push("Current task confirmation is not bound to this native host/session.");
  }
  const promptDerivedValid = task.confirmation?.source === "host-prompt-derived" && task.confirmation.assurance === "prompt-derived" && (
    mode === "off" ? task.confirmation.quote === GATE_OFF_QUOTE
    : mode !== "confirm" && promptDerivedIneligibility(task.contract, mode).length === 0 && !kindAgreement(task.confirmation.quote, task.contract.kind, mode));
  if (!task.confirmation || task.confirmation.revisionHash !== task.revisionHash || !task.confirmation.quote || task.confirmation.eventHash !== digest(task.confirmation.quote) || !["host-user-prompt", "host-question-response", "operator-conversation", "host-prompt-derived"].includes(task.confirmation.source) ||
      task.confirmation.source === "host-prompt-derived" && !promptDerivedValid ||
      task.confirmation.source === "host-user-prompt" && (task.confirmation.assurance !== "host-observed" || !isNativeApproval(task.confirmation.quote, task.confirmation.host, confirmationChallenge(task))) ||
      task.confirmation.source === "host-question-response" && (task.confirmation.assurance !== "host-observed" || task.confirmation.host !== "claude-code" || !task.confirmation.quote.includes(confirmationChallenge(task))) ||
      task.confirmation.source === "operator-conversation" && task.confirmation.assurance !== "conversational") blockers.push(`Current scope requires a recorded user confirmation; assistant assertions do not authorize work. ${confirmationInstructions(confirmationChallenge(task))[1]}`);
  if (task.contract.questions.some(question => !question.answer)) blockers.push("Requirements questions remain unanswered.");
  // The feature-discussion expectation is raised as an advisory at proposal time. Blocking
  // here, after the user already approved the displayed scope, forced a second approval.
  // An approved contract may grow to files the graph links directly to it (capped, recorded).
  let current = task;
  if (options.files?.length && options.host && options.sessionId && task.confirmation) {
    const outside = options.files.filter(file => { try { return !inScope(task, path.relative(toCanonicalPath(root), canonicalTarget(path.resolve(root, file))).replace(/\\/g, "/")); } catch { return false; } });
    if (outside.length) {
      const extension = await extendApprovedScope(root, options.host, options.sessionId, outside);
      if (extension.ok && extension.extended.length) current = (await loadTask(root, task.taskId)) ?? task;
      else if (!extension.ok) blockers.push(`Automatic scope extension did not apply: ${extension.reason}.`);
    }
  }
  for (const file of options.files ?? []) {
    try {
      const relative = path.relative(toCanonicalPath(root), canonicalTarget(path.resolve(root, file))).replace(/\\/g, "/");
      if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative) || !inScope(current, relative)) blockers.push(`File is outside confirmed authorization scope: ${file} (scope: ${current.contract.scope.join(", ")})`);
    } catch { blockers.push(`Cannot establish canonical authorization scope for: ${file}`); }
  }
  if (options.stage !== "requirements") {
    const preparation = await readContextPreparation(root); const snapshot = await computeProviderSourceSnapshot(root); const generation = snapshot.workspaceHash;
    const config = await loadGwConfig(root);
    const prepareHint = "Call prepare_task_context with taskId to prepare and retrieve current task context.";
    // Only a receipt prepared under a different policy is "changed"; a missing receipt is reported below as "prepare".
    if (preparation && (preparation.policy !== config.providers.policy || preparation.requireProviders !== config.providers.requireProviders)) blockers.push("Provider policy changed; prepare and retrieve context under the current policy.");
    const bound = !!preparation && preparation.projectRoot === task.projectRoot && !!task.context && task.context.preparationId === preparation.id && task.context.sourceGeneration === preparation.sourceGeneration;
    if (!bound) blockers.push(`Prepare and retrieve current task context before implementation. ${prepareHint}`);
    else if (preparation.sourceGeneration !== generation) {
      // The task's own edits inside its confirmed scope keep the bound context valid;
      // anything else that changed since binding means the context no longer describes the code.
      const drift = await outOfScopeDrift(root, task, snapshot);
      if (drift === undefined) blockers.push(`Source changed since context was prepared. ${prepareHint}`);
      else if (drift.length) blockers.push(`Files outside the confirmed scope changed since context was prepared: ${drift.slice(0, 5).join(", ")}${drift.length > 5 ? ` and ${drift.length - 5} more` : ""}. ${prepareHint}`);
    }
    if (preparation?.status === "blocked" || preparation?.status === "cancelled") blockers.push(`Context preparation is ${preparation.status}.`);
    const decisionGeneration = preparation?.sourceGeneration ?? generation;
    const excluded = excludedInScope(task, preparation);
    if ((preparation?.requiresDecision || task.context?.requiresDecision || excluded.length) && task.degradedDecision?.sourceGeneration !== decisionGeneration) blockers.push(`Reduced coverage requires a user decision${excluded.length ? ` (in-scope files excluded from provider indexing: ${excluded.slice(0, 5).join(", ")}${excluded.length > 5 ? ` and ${excluded.length - 5} more` : ""})` : ""}: ${reducedContextChallenge(task, decisionGeneration)}`);
  }
  return { ready: !blockers.length, taskId: task.taskId, revision: task.revision, revisionHash: task.revisionHash, blockers, confirmationAssurance: task.confirmation?.assurance ?? "unavailable" };
}

/** Operator fallback for hosts without an observable user-prompt hook. Never exposed over MCP. */
export async function confirmTaskInteractively(root: string, taskId: string, session: { host: string; sessionId: string }, reduced = false) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Operator confirmation requires an interactive terminal. Agent-provided arguments cannot approve a task.");
  const task = await loadTask(root, taskId); if (!task) throw new Error("Unknown task.");
  if (task.contract.questions.some(question => !question.answer)) throw new Error("Answer unresolved requirements questions before confirmation.");
  const preparation = await readContextPreparation(root);
  const challenge = reduced ? reducedContextChallenge(task, preparation?.sourceGeneration) : confirmationChallenge(task);
  const { createInterface } = await import("node:readline/promises");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  let response: string;
  try { console.log(JSON.stringify({ contract: task.contract, revision: task.revision, revisionHash: task.revisionHash, preparation: reduced ? preparation : undefined }, null, 2)); response = await terminal.question(`Enter exactly: ${challenge}\n> `); } finally { terminal.close(); }
  if (response !== challenge) throw new Error("Confirmation did not match the reviewed task revision.");
  return withLock(root, async () => {
    const current = await loadTask(root, taskId);
    if (!current || current.revisionHash !== task.revisionHash) throw new Error("Task changed during review.");
    if (reduced) {
      const latest = await readContextPreparation(root);
      if (!preparation || !latest || latest.id !== preparation.id || latest.sourceGeneration !== (await computeProviderSourceSnapshot(root)).workspaceHash || !current.confirmation || ["blocked", "cancelled"].includes(latest.status)) throw new Error("Current usable preparation and confirmed requirements are required.");
      current.degradedDecision = { sourceGeneration: preparation.sourceGeneration, eventHash: digest(response), acceptedAt: new Date().toISOString() };
    } else current.confirmation = { source: "operator-conversation", assurance: "conversational", ...session, eventHash: digest(response), quote: response, confirmedAt: new Date().toISOString(), revisionHash: task.revisionHash };
    await atomic(taskPath(root, taskId), current);
    await atomic(bindingPath(root, session.host, session.sessionId), { taskId, projectRoot: current.projectRoot });
    return current;
  }, { name: ".task-contract.lock" });
}
export async function recordTaskChangeMapping(root: string, taskId: string, entries: NonNullable<TaskDecisionReceipt["changeMapping"]>) {
  return withLock(root, async () => {
    const task = await loadTask(root, taskId); if (!task?.confirmation) throw new Error("Confirmed task required.");
    if (!entries.length) throw new Error("Mapping needs at least one entry.");
    for (const entry of entries) {
      if (!task.contract.acceptanceCriteria.includes(entry.criterion) || !entry.rationale?.trim() || !strings(entry.files, "files", true).length || !strings(entry.tests, "tests", true).length) throw new Error("Mapping needs a known criterion, changed files, tests/checks and rationale.");
      const readiness = await checkTaskReadiness(root, { taskId, stage: "requirements", files: entry.files });
      if (!readiness.ready) throw new Error(readiness.blockers.join(" "));
    }
    // Mappings accumulate as work lands: a later entry replaces the earlier one for its criterion.
    // Completeness is enforced where it matters, by validate_change's mapping gaps.
    const updated = new Set(entries.map(entry => entry.criterion));
    task.changeMapping = [...(task.changeMapping ?? []).filter(entry => !updated.has(entry.criterion)), ...entries];
    await atomic(taskPath(root, taskId), task);
    const unmapped = task.contract.acceptanceCriteria.filter(criterion => !task.changeMapping!.some(entry => entry.criterion === criterion));
    return { ...task, unmappedCriteria: unmapped };
  }, { name: ".task-contract.lock" });
}

/** Claude's documented PostToolUse response carries the real native answer. */
export async function observeNativeQuestionResponse(root: string, host: string, sessionId: string, questions: unknown, response: unknown) {
  if (host !== 'claude-code' || !Array.isArray(questions) || !response || typeof response !== 'object') return { confirmed: false };
  const answers = (response as { answers?: Record<string, string> }).answers;
  if (!answers || typeof answers !== 'object') return { confirmed: false };
  return withLock(root, async () => {
    const task = await resolveSessionTask(root, host, sessionId); if (!task || task.contract.questions.some(question => !question.answer)) return { confirmed: false };
    const challenge = confirmationChallenge(task);
    for (const question of questions) {
      if (!question || typeof question.question !== 'string' || !Array.isArray(question.options)) continue;
      const answer = answers[question.question];
      if (typeof answer !== 'string') continue;
      // Either the question carries the challenge and the user picked an approval option,
      // or the option the user picked is the challenge itself.
      const selectedOption = question.options.some((option: any) => typeof option?.label === 'string' && option.label === answer);
      const approvedByLabel = question.question.includes(challenge) && selectedOption && APPROVAL_LABELS.has(normalizeLabel(answer));
      const approvedByChallenge = answer.trim() === challenge;
      if (!approvedByLabel && !approvedByChallenge) continue;
      const quote = `${question.question}\nAnswer: ${answer}`;
      task.confirmation = { source: 'host-question-response', assurance: 'host-observed', host, sessionId, quote, eventHash: digest(quote), confirmedAt: new Date().toISOString(), revisionHash: task.revisionHash };
      await atomic(taskPath(root, task.taskId), task); return { confirmed: true, taskId: task.taskId };
    }
    return { confirmed: false };
  }, { name: '.task-contract.lock' });
}

const MAX_REQUEST_CHARS = 400;
/**
 * Lazy prompt-derived contract for hooks.taskGate = "auto-low-risk". When an edit is blocked only
 * because no contract exists, the PreToolUse hook calls this with the files being edited: it
 * creates a contract from the session's observed user prompt (kind from the classifier, scope =
 * those files) or widens an existing prompt-derived one, then prepares and binds context on the
 * fast path. This removes the blocked-edit -> ToolSearch -> propose -> prepare round-trip that
 * cost about four turns per task. Contracts the user approved explicitly are never widened.
 */
export async function autoScopeForEdit(root: string, host: string, sessionId: string, files: string[]): Promise<{ ok: true; taskId: string; created: boolean; widened: string[] } | { ok: false; reason: string }> {
  if (!host || !sessionId || !files.length) return { ok: false, reason: "no session or edit target" };
  const mode = await taskGateMode(root);
  if (mode === "confirm" || mode === "off") return { ok: false, reason: `hooks.taskGate is ${mode}` };
  const observed = await readObservedPrompt(root, host, sessionId);
  if (!observed) return { ok: false, reason: "no user prompt was observed for this session" };
  const kind = mode === "auto" ? promptChangeKind(observed.prompt) : promptSupportedKind(observed.prompt);
  if (!kind) return { ok: false, reason: mode === "auto" ? "the user's latest message is not a change request, so its scope needs explicit approval" : "the user's request is not a bug fix, trivial chore or fully specified feature/refactor, so its scope needs explicit approval" };
  const canonicalRoot = toCanonicalPath(root);
  const relative = [...new Set(files.map(file => path.relative(canonicalRoot, canonicalTarget(path.resolve(canonicalRoot, file))).replace(/\\/g, "/")))].sort();
  if (relative.some(file => !file || file === ".." || file.startsWith("../") || path.isAbsolute(file))) return { ok: false, reason: "edit target is outside the project" };
  const existing = await resolveSessionTask(canonicalRoot, host, sessionId);
  if (existing && existing.confirmation && existing.confirmation.source !== "host-prompt-derived") return { ok: false, reason: "the bound contract was approved explicitly; propose a new revision to widen it" };
  const missing = existing ? relative.filter(file => !inScope(existing, file)) : relative;
  const scope = existing ? [...existing.contract.scope, ...missing] : relative;
  const contract: TaskContract = existing ? { ...existing.contract, scope } : {
    kind, request: observed.prompt.length > MAX_REQUEST_CHARS ? `${observed.prompt.slice(0, MAX_REQUEST_CHARS - 1)}…` : observed.prompt,
    intendedUsers: ["requester"], behavior: ["The change the user's prompt requests"], nonGoals: ["Changes outside the edited files"],
    acceptanceCriteria: ["The affected project checks pass"], scope,
    constraints: [`Prompt-derived scope: grows only with edited files while it stays within ${mode} limits`], questions: [],
  };
  const reasons = promptDerivedIneligibility(contract, mode);
  if (reasons.length) return { ok: false, reason: `automatic scope would be ${reasons.join("; ")}` };
  const proposal = await proposeTask(canonicalRoot, contract, { taskId: existing?.taskId, host, sessionId });
  if (proposal.status !== "confirmed") return { ok: false, reason: proposal.autoConfirmation?.reasons.join("; ") || "prompt-derived confirmation was not granted" };
  try {
    // Runs inside a PreToolUse hook that hosts kill at 30 s: stay well inside that budget.
    const preparation = await prepareTaskContext(canonicalRoot, { deferProviders: true, timeoutMs: 20_000 });
    if (["blocked", "cancelled"].includes(preparation.status)) return { ok: false, reason: `context preparation is ${preparation.status}` };
    await bindTaskContext(canonicalRoot, proposal.task.taskId, { skipClaims: true });
  } catch (error) { return { ok: false, reason: `context could not be prepared: ${error instanceof Error ? error.message : String(error)}` }; }
  return { ok: true, taskId: proposal.task.taskId, created: !existing, widened: existing ? missing : [] };
}

export const MAX_SCOPE_EXTENSIONS = 3;
/**
 * After approval, let an edit reach a file the graph links directly to an approved file instead of
 * forcing a second approval round. A small model that scoped a CLI flag to the module but not to
 * the command file lost the whole task to that; the command file imports the module, so the graph
 * already knew it belonged. Sensitive paths, unlinked files and more than MAX_SCOPE_EXTENSIONS
 * extensions per task still need a new revision and approval. Every extension is recorded.
 */
export async function extendApprovedScope(root: string, host: string, sessionId: string, files: string[]): Promise<{ ok: true; extended: Array<{ file: string; reason: string }> } | { ok: false; reason: string }> {
  if (!host || !sessionId || !files.length) return { ok: false, reason: "no session or edit target" };
  const canonicalRoot = toCanonicalPath(root);
  const { loadGraph, graphNeighbours } = await import("./scope-suggestion.js");
  return withLock(canonicalRoot, async () => {
    const task = await resolveSessionTask(canonicalRoot, host, sessionId);
    if (!task?.confirmation || task.confirmation.revisionHash !== task.revisionHash) return { ok: false, reason: "no approved contract to extend" };
    const relative = [...new Set(files.map(file => path.relative(canonicalRoot, canonicalTarget(path.resolve(canonicalRoot, file))).replace(/\\/g, "/")))];
    const missing = relative.filter(file => !inScope(task, file));
    if (!missing.length) return { ok: true, extended: [] };
    const existing = task.scopeExtensions ?? [];
    if (existing.length + missing.length > MAX_SCOPE_EXTENSIONS) return { ok: false, reason: `automatic extension is capped at ${MAX_SCOPE_EXTENSIONS} file(s) per task` };
    const graph = await loadGraph(canonicalRoot);
    const approvedFiles = [...task.contract.scope.map(entry => entry.trim().replace(/^\.\//, "")).filter(entry => entry && !/[*?]/.test(entry)), ...existing.map(item => item.file)];
    const extended: Array<{ file: string; reason: string }> = [];
    for (const file of missing) {
      if (!file || file.startsWith("../") || path.isAbsolute(file)) return { ok: false, reason: `${file} is outside the project` };
      if (SENSITIVE_SCOPE.test(file)) return { ok: false, reason: `${file} is sensitive and needs explicit approval` };
      let reason: string | undefined;
      for (const approved of approvedFiles) {
        const link = graphNeighbours(graph, approved).get(file);
        if (link) { reason = link; break; }
      }
      if (!reason) return { ok: false, reason: `${file} has no direct graph link to the approved scope` };
      extended.push({ file, reason });
    }
    task.scopeExtensions = [...existing, ...extended.map(item => ({ ...item, extendedAt: new Date().toISOString() }))];
    await atomic(taskPath(canonicalRoot, task.taskId), task);
    return { ok: true, extended };
  }, { name: ".task-contract.lock" });
}
