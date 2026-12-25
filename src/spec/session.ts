import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../process/replace-file.js";
import { matchUserAnswer, readUserWords } from "./answers.js";
import { ASK_IN_CHAT, RULES_LEFT } from "./ask.js";

/**
 * Grounded question sessions (docs/plans/2026-12-specs-and-clarification.md).
 *
 * Question-asking skills tend to ask what the code already answers, give no recommendation, and
 * stop when the agent feels done. A session here is an explicit decision tree:
 *
 *  - The agent proposes candidate questions and labels each a `fact` (the repository can answer it)
 *    or a `decision` (only the user can). Facts are never asked: the agent answers them itself and
 *    records the evidence, which is checked against the files on disk.
 *  - Decisions carry 2–4 options and a recommended one. `next` returns the frontier: open decisions
 *    whose prerequisites are settled, at most four per round (the AskUserQuestion limit), already
 *    shaped for the host's question tool with the recommendation first.
 *  - Every request touches a fixed set of coverage categories. A session can be confirmed only when
 *    each category has a settled question or is marked not applicable with a reason, and no
 *    question is left open. Confirmation is the user's final yes on a one-screen summary.
 *
 * Sessions are committed with the code under docs/specs/<slug>/ so decisions are reviewed in PRs.
 */

export const SPEC_DIR = "docs/specs";
export const MAX_PER_ROUND = 4;

export const CATEGORIES = {
  scope: "Scope and non-goals",
  actors: "Users and permissions",
  behaviour: "Behaviour and user flow",
  data: "Data and migrations",
  interfaces: "API and compatibility",
  failure: "Failure modes and limits",
  quality: "Performance, security, accessibility",
  integrations: "Integrations",
  operations: "Logging, rollout and rollback",
  terminology: "Terminology",
  done: "Definition of done",
} as const;
export type Category = keyof typeof CATEGORIES;
const CATEGORY_IDS = Object.keys(CATEGORIES) as Category[];

export type NodeStatus = "open" | "answered" | "resolved-from-repo" | "not-applicable" | "deferred";
export interface Evidence { path: string; line?: number; note?: string }
export interface DecisionNode {
  id: string;
  category: Category;
  kind: "fact" | "decision";
  question: string;
  /** Why the answer matters, shown with the question. */
  why?: string;
  dependsOn: string[];
  options: string[];
  /** Index into options of the recommended answer. */
  recommended?: number;
  evidence: Evidence[];
  status: NodeStatus;
  answer?: string;
  answeredBy?: "user" | "repo";
  /** The user's own words this answer rests on (an AskUserQuestion pick or a quoted message). */
  userSaid?: string;
  /** False when the host records no user responses, so the answer could not be checked. */
  verified?: boolean;
  answeredAt?: string;
  reason?: string;
  round?: number;
}
export interface CategoryState { status: "open" | "not-applicable"; reason?: string }
export interface SpecSession {
  schemaVersion: 1;
  slug: string;
  request: string;
  createdAt: string;
  updatedAt: string;
  round: number;
  nodes: DecisionNode[];
  categories: Record<Category, CategoryState>;
  confirmedAt?: string;
}

const SETTLED: ReadonlySet<NodeStatus> = new Set(["answered", "resolved-from-repo", "not-applicable", "deferred"]);

export function slugify(text: string): string {
  const words = text.toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/).filter(word => word.length > 2 && !/^(?:the|and|for|with|that|this|add|please|can|you|make)$/.test(word));
  return (words.slice(0, 6).join("-") || "spec").slice(0, 60).replace(/-+$/, "");
}

function sessionDir(root: string, slug: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)) throw new Error(`Invalid spec slug "${slug}": use lowercase letters, digits and hyphens.`);
  return path.join(root, SPEC_DIR, slug);
}

export async function loadSession(root: string, slug: string): Promise<SpecSession> {
  try { return JSON.parse(await readFile(path.join(sessionDir(root, slug), "decisions.json"), "utf8")) as SpecSession; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`No spec session "${slug}". Start one with action "start".`);
    throw error;
  }
}

async function saveSession(root: string, session: SpecSession): Promise<void> {
  const dir = sessionDir(root, session.slug);
  await mkdir(dir, { recursive: true });
  session.updatedAt = new Date().toISOString();
  const target = path.join(dir, "decisions.json");
  const temporary = `${target}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(session, null, 2)}\n`, "utf8");
  await replaceFile(temporary, target);
  await writeFile(path.join(dir, "decisions.md"), renderDecisions(session), "utf8");
}

export async function startSession(root: string, request: string, slug = slugify(request)): Promise<SpecSession> {
  let existing: SpecSession | undefined;
  try { existing = await loadSession(root, slug); } catch { existing = undefined; }
  if (existing) return existing; // resuming is the common case after a restart; a new request needs a new slug
  const now = new Date().toISOString();
  const session: SpecSession = {
    schemaVersion: 1, slug, request: request.trim(), createdAt: now, updatedAt: now, round: 0, nodes: [],
    categories: Object.fromEntries(CATEGORY_IDS.map(id => [id, { status: "open" }])) as Record<Category, CategoryState>,
  };
  await saveSession(root, session);
  return session;
}

export interface CandidateQuestion {
  id?: string;
  category: string;
  kind: "fact" | "decision";
  question: string;
  why?: string;
  dependsOn?: string[];
  options?: string[];
  recommended?: number;
  evidence?: Evidence[];
  /** Facts only: the answer found in the code, recorded at once (with evidence) instead of a later "resolve". */
  answer?: string;
}

function nextId(session: SpecSession): string {
  const used = new Set(session.nodes.map(node => node.id));
  let index = session.nodes.length + 1;
  while (used.has(`q${index}`)) index += 1;
  return `q${index}`;
}

/** Adds candidate questions. Decisions need 2–4 options; prerequisites must already exist (or be added in the same call). */
export async function addQuestions(root: string, slug: string, candidates: CandidateQuestion[], findEvidence?: (question: string) => Promise<Evidence[]>): Promise<{ session: SpecSession; added: DecisionNode[] }> {
  const session = await loadSession(root, slug);
  if (session.confirmedAt) throw new Error("This session is confirmed; start a new session (or a new slug) for changed requirements.");
  const added: DecisionNode[] = [];
  for (const candidate of candidates) {
    if (!CATEGORY_IDS.includes(candidate.category as Category)) throw new Error(`Unknown category "${candidate.category}". Use one of: ${CATEGORY_IDS.join(", ")}.`);
    const question = candidate.question?.trim();
    if (!question) throw new Error("Every question needs text.");
    if (session.nodes.some(node => node.question.toLowerCase() === question.toLowerCase())) continue;
    const options = (candidate.options ?? []).map(option => option.trim()).filter(Boolean);
    if (candidate.kind === "decision" && (options.length < 2 || options.length > 4)) throw new Error(`Decision "${question}" needs 2–4 options (the question tool adds "Other" itself).`);
    if (candidate.recommended !== undefined && (candidate.recommended < 0 || candidate.recommended >= options.length)) throw new Error(`Recommended option ${candidate.recommended} is out of range for "${question}".`);
    const id = candidate.id && /^[a-z0-9-]{1,40}$/i.test(candidate.id) && !session.nodes.some(node => node.id === candidate.id) ? candidate.id : nextId(session);
    const node: DecisionNode = {
      id, category: candidate.category as Category, kind: candidate.kind, question, why: candidate.why?.trim() || undefined,
      dependsOn: candidate.dependsOn ?? [], options, recommended: candidate.recommended,
      evidence: candidate.evidence ?? [], status: "open",
    };
    if (candidate.kind === "fact" && candidate.answer?.trim()) {
      // A fact found while proposing it: settle it now, with the same evidence checks as "resolve".
      await checkEvidence(root, node.evidence);
      if (!node.evidence.length) throw new Error(`Fact "${question}" has an answer but no evidence. Cite the file (and line) it comes from.`);
      Object.assign(node, { status: "resolved-from-repo", answer: candidate.answer.trim(), answeredBy: "repo" });
    } else if (!node.evidence.length && findEvidence) node.evidence = (await findEvidence(question).catch(() => [])).slice(0, 2);
    session.nodes.push(node);
    added.push(node);
  }
  const ids = new Set(session.nodes.map(node => node.id));
  for (const node of added) {
    const missing = node.dependsOn.filter(id => !ids.has(id));
    if (missing.length) throw new Error(`"${node.question}" depends on unknown question(s): ${missing.join(", ")}.`);
  }
  if (cycle(session.nodes)) throw new Error("Question prerequisites form a cycle.");
  await saveSession(root, session);
  return { session, added };
}

function cycle(nodes: DecisionNode[]): boolean {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn ?? []) if (visit(dep)) return true;
    state.set(id, 2);
    return false;
  };
  return nodes.some(node => visit(node.id));
}

async function checkEvidence(root: string, evidence: Evidence[]): Promise<void> {
  for (const item of evidence) {
    const relative = item.path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (path.isAbsolute(relative) || relative.split("/").includes("..")) throw new Error(`Evidence must be a project-relative path: ${item.path}`);
    let content: string;
    try { content = await readFile(path.join(root, relative), "utf8"); } catch { throw new Error(`Evidence file not found: ${item.path}`); }
    if (item.line !== undefined && (item.line < 1 || item.line > content.split("\n").length)) throw new Error(`Evidence line ${item.line} is outside ${item.path}.`);
  }
}

/**
 * Records a fact answered from the repository. Every evidence file must exist and every cited line
 * must be inside it: a "the code says so" answer that cites nothing real is how grey areas survive.
 */
export async function resolveFromRepo(root: string, slug: string, id: string, answer: string, evidence: Evidence[]): Promise<SpecSession> {
  const session = await loadSession(root, slug);
  const node = session.nodes.find(item => item.id === id);
  if (!node) throw new Error(`No question "${id}".`);
  if (!answer.trim()) throw new Error("A resolved fact needs an answer.");
  if (!evidence.length) throw new Error("A fact answered from the repository needs at least one evidence file.");
  await checkEvidence(root, evidence);
  Object.assign(node, { status: "resolved-from-repo", answer: answer.trim(), answeredBy: "repo", evidence, reason: undefined });
  await saveSession(root, session);
  return session;
}

/**
 * Records the user's answers from one round of questions. Where the hooks record what the user
 * said (Claude Code), each answer must match an AskUserQuestion response to that question or quote
 * the user's own message: the agent cannot answer for the user.
 */
export async function recordAnswers(root: string, slug: string, answers: Array<{ id: string; answer: string; quote?: string }>): Promise<SpecSession> {
  const session = await loadSession(root, slug);
  const words = await readUserWords(root, session.createdAt);
  const now = new Date().toISOString();
  const unmatched: string[] = [];
  const updates: Array<[DecisionNode, Partial<DecisionNode>]> = [];
  for (const { id, answer, quote } of answers) {
    const node = session.nodes.find(item => item.id === id);
    if (!node) throw new Error(`No question "${id}".`);
    if (!answer?.trim() && !quote?.trim()) throw new Error(`Empty answer for "${id}".`);
    if (!words) { updates.push([node, { answer: answer.trim(), verified: false }]); continue; }
    const checked = matchUserAnswer(words, node.question, answer ?? "", quote);
    if (!checked) { unmatched.push(id); continue; }
    updates.push([node, { answer: checked.answer, userSaid: checked.userSaid, verified: true }]);
  }
  // One answer that cannot be matched must not cost the others: agents asked the user everything again.
  if (updates.length) {
    session.round += 1;
    for (const [node, update] of updates) Object.assign(node, { status: "answered", answeredBy: "user", round: session.round, answeredAt: now, reason: undefined, ...update });
    await saveSession(root, session);
  }
  if (unmatched.length) {
    const kept = updates.length ? `Recorded: ${updates.map(([node]) => node.id).join(", ")} (do not ask these again). ` : "";
    throw new Error(`${kept}No answer from the user found for ${unmatched.join(", ")}. Ask through AskUserQuestion (the question text as "next" returns it), or pass quote with the user's exact words from their message. Never answer for the user; if they said to use your judgement, record that with their words as the quote.`);
  }
  return session;
}

/** Marks a question or a whole category as not applicable (or a question as deferred), with a reason. */
export async function skip(root: string, slug: string, target: { id?: string; category?: string; categories?: string[] }, status: "not-applicable" | "deferred", reason: string): Promise<SpecSession> {
  const session = await loadSession(root, slug);
  if (!reason.trim()) throw new Error("Skipping needs a reason, so the summary says why nothing was decided.");
  const categories = [...(target.categories ?? []), ...(target.category ? [target.category] : [])];
  if (categories.length) {
    // Several at once: a small change settles most areas in one call.
    for (const category of categories) if (!CATEGORY_IDS.includes(category as Category)) throw new Error(`Unknown category "${category}".`);
    if (status !== "not-applicable") throw new Error("A category can only be marked not-applicable.");
    for (const category of categories) session.categories[category as Category] = { status: "not-applicable", reason: reason.trim() };
  } else {
    const node = session.nodes.find(item => item.id === target.id);
    if (!node) throw new Error(`No question "${target.id}".`);
    Object.assign(node, { status, reason: reason.trim() });
  }
  await saveSession(root, session);
  return session;
}

export interface Coverage { covered: Category[]; notApplicable: Category[]; uncovered: Category[] }
export function coverage(session: SpecSession): Coverage {
  const result: Coverage = { covered: [], notApplicable: [], uncovered: [] };
  for (const category of CATEGORY_IDS) {
    if (session.categories[category].status === "not-applicable") { result.notApplicable.push(category); continue; }
    const nodes = session.nodes.filter(node => node.category === category);
    if (nodes.length && nodes.every(node => SETTLED.has(node.status)) && nodes.some(node => node.status === "answered" || node.status === "resolved-from-repo")) result.covered.push(category);
    else result.uncovered.push(category);
  }
  return result;
}

/** One question shaped for Claude Code's AskUserQuestion (other hosts map the same fields). */
export interface AskQuestion { id: string; header: string; question: string; options: Array<{ label: string; description: string }>; multiSelect: false }

function ask(node: DecisionNode): AskQuestion {
  const order = node.recommended === undefined ? node.options.map((_, index) => index) : [node.recommended, ...node.options.map((_, index) => index).filter(index => index !== node.recommended)];
  const evidence = node.evidence.map(item => `${item.path}${item.line ? `:${item.line}` : ""}${item.note ? ` (${item.note})` : ""}`).join("; ");
  const context = [node.why, evidence && `Found: ${evidence}`].filter(Boolean).join(" ");
  return {
    id: node.id,
    header: CATEGORIES[node.category].split(/[\s,]/)[0].slice(0, 12),
    question: `${node.question}${context ? ` (${context})` : ""}`,
    options: order.map(index => {
      const text = node.options[index];
      const [label, ...rest] = text.split(/\s+[—–-]\s+|:\s+/);
      // The session's own options are sentences cut to a short label; a label the agent wrote (up to
      // 8 words, e.g. "Opus analyse, Sonnet code, Haiku search") is kept as it is.
      const words = label.split(/\s+/);
      const short = (words.length > 8 ? words.slice(0, 5) : words).join(" ");
      return { label: `${short}${index === node.recommended ? " (Recommended)" : ""}`, description: (rest.join(" — ") || text).slice(0, 300) };
    }),
    multiSelect: false,
  };
}

export interface NextStep {
  slug: string;
  round: number;
  /** Open facts: answer these from the repository (action "resolve"); never ask the user. */
  factsToResolve: Array<{ id: string; question: string; hints: Evidence[] }>;
  /** Up to four decisions for this round, recommendation first. Empty when nothing is askable. */
  ask: AskQuestion[];
  /** Open decisions still waiting on a prerequisite. */
  blocked: number;
  coverage: Coverage;
  /** True when every category is settled and nothing is open: show `summary` for a final yes, then confirm. */
  readyToConfirm: boolean;
  summary?: string;
  instruction: string;
}

/**
 * Exact wording is the requirement agents miss most once they ask at all: in spec rounds 6–8 every miss
 * of both GraphWard and a plain agent told to ask was a message's text (a line number in a warning, a
 * "Changed <ID>" line, a setup message). A summary that says "prints the config location" hides the
 * wording; a quoted line lets the user correct it before it is built.
 */
export const QUOTE_OUTPUT = "If the change prints anything new or changed (a success line, warning, error, label or help text), quote in that same question the exact text of each such line as you will print it, with placeholders like <path> or <id> and where it goes (stdout or stderr), and ask the user to correct the wording.";

export function nextStep(session: SpecSession): NextStep {
  const status = new Map(session.nodes.map(node => [node.id, node.status]));
  const open = session.nodes.filter(node => node.status === "open");
  const facts = open.filter(node => node.kind === "fact");
  const ready = open.filter(node => node.kind === "decision" && node.dependsOn.every(id => SETTLED.has(status.get(id) ?? "open")));
  const order = (node: DecisionNode) => CATEGORY_IDS.indexOf(node.category);
  const round = ready.sort((a, b) => order(a) - order(b)).slice(0, MAX_PER_ROUND);
  const cov = coverage(session);
  const readyToConfirm = !open.length && !cov.uncovered.length && !session.confirmedAt;
  let instruction: string;
  if (session.confirmedAt) instruction = "Confirmed. Write the spec from these decisions; do not re-ask them.";
  else if (facts.length) instruction = "First answer the open facts from the repository (search, read, find_symbol/who_calls) and record them with file:line evidence (action \"resolve\", or several at once as facts with answer + evidence in action \"add\"). Never ask the user a fact.";
  else if (round.length) instruction = `Ask these ${round.length} question(s) in ONE AskUserQuestion call (as given: recommended option first), then record the answers with action "answer" (in the same call, add any follow-up questions and skip categories that do not apply). Do not ask anything the repository can answer. ${ASK_IN_CHAT}`;
  else if (open.length) instruction = "Open questions are waiting on prerequisites that are themselves open; settle those first.";
  else if (cov.uncovered.length) instruction = `Coverage is incomplete: ${cov.uncovered.map(id => `${id} (${CATEGORIES[id]})`).join(", ")}. Mark each not applicable with a reason (action "skip") unless the request leaves a real choice there; never make up a question to fill a category. Do it in one call: questions, facts with answer + evidence, and categories to skip together.`;
  else instruction = `Every category is settled. ${RULES_LEFT} Then show the summary to the user and ask for a final yes. ${QUOTE_OUTPUT} On yes call action "confirm". On changes, record them with "answer" first.`;
  return {
    slug: session.slug, round: session.round,
    factsToResolve: facts.map(node => ({ id: node.id, question: node.question, hints: node.evidence })),
    ask: facts.length ? [] : round.map(ask),
    blocked: open.filter(node => node.kind === "decision").length - round.length,
    coverage: cov, readyToConfirm,
    summary: readyToConfirm || session.confirmedAt ? summarize(session) : undefined,
    instruction,
  };
}

export async function confirmSession(root: string, slug: string): Promise<SpecSession> {
  const session = await loadSession(root, slug);
  const step = nextStep(session);
  if (session.confirmedAt) return session;
  if (!step.readyToConfirm) throw new Error(`Not ready to confirm: ${step.instruction}`);
  // The final yes must come from the user too: some response of theirs after the last answer.
  const words = await readUserWords(root, session.createdAt);
  const lastAnswer = session.nodes.map(node => node.answeredAt ?? "").sort().at(-1) || session.createdAt;
  if (words && !words.some(entry => entry.at > lastAnswer)) throw new Error("The user has not approved the summary yet. Show it and ask for a final yes (AskUserQuestion or in chat); confirm after they reply.");
  session.confirmedAt = new Date().toISOString();
  await saveSession(root, session);
  return session;
}

/** One screen: what was decided, by whom, and what was left out. */
export function summarize(session: SpecSession): string {
  const lines = [`Request: ${session.request}`, ""];
  for (const category of CATEGORY_IDS) {
    const state = session.categories[category];
    const nodes = session.nodes.filter(node => node.category === category);
    if (state.status === "not-applicable") { lines.push(`${CATEGORIES[category]}: not applicable (${state.reason})`); continue; }
    for (const node of nodes) {
      const by = node.answeredBy === "repo" ? ` [from code: ${node.evidence.map(item => `${item.path}${item.line ? `:${item.line}` : ""}`).join(", ")}]` : node.answeredBy === "user" ? (node.verified === false ? " [you, unverified]" : " [you]") : "";
      const value = node.answer ?? `${node.status} (${node.reason ?? "no reason"})`;
      lines.push(`${CATEGORIES[category]}: ${node.question} → ${value}${by}`);
    }
  }
  return lines.join("\n");
}

export function renderDecisions(session: SpecSession): string {
  const cov = coverage(session);
  const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const lines = [
    `# Decisions: ${session.request.split("\n")[0].slice(0, 100)}`,
    "",
    `Status: ${session.confirmedAt ? `confirmed ${session.confirmedAt.slice(0, 10)}` : "in progress"} · round ${session.round} · coverage ${cov.covered.length + cov.notApplicable.length}/${CATEGORY_IDS.length}`,
    "",
    "Generated from `decisions.json` by GraphWard's `spec_session` tool. Edit through the tool so the two stay in step.",
    "",
    "## Request",
    "",
    session.request,
    "",
    "## Decisions",
    "",
    "| Area | Question | Answer | Decided by |",
    "|---|---|---|---|",
  ];
  for (const category of CATEGORY_IDS) {
    const state = session.categories[category];
    if (state.status === "not-applicable") { lines.push(`| ${CATEGORIES[category]} | — | Not applicable: ${cell(state.reason ?? "")} | — |`); continue; }
    for (const node of session.nodes.filter(item => item.category === category)) {
      const by = node.answeredBy === "repo" ? `code (${node.evidence.map(item => `\`${item.path}${item.line ? `:${item.line}` : ""}\``).join(", ")})` : node.answeredBy === "user" ? "user" : node.status;
      lines.push(`| ${CATEGORIES[category]} | ${cell(node.question)} | ${cell(node.answer ?? (node.reason ? `${node.status}: ${node.reason}` : "open"))} | ${by} |`);
    }
  }
  if (cov.uncovered.length) lines.push("", `Not yet covered: ${cov.uncovered.map(id => CATEGORIES[id]).join(", ")}.`);
  return `${lines.join("\n")}\n`;
}
