import { replaceFile } from "../process/replace-file.js";
import { hostEnv } from "../process/host-env.js";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Category, RouteEntry, RuleFinding, Severity } from "./rules.js";
import { lockIsHeld } from "../manifest/lock.js";

/**
 * The findings log: `.graphward/findings/findings.json`, committed with the code so the whole team
 * shares it. What a single agent session cannot do on its own:
 *
 *  - remember: a finding the user answered "intended" or "another system relies on it" is matched
 *    by fingerprint on the next audit and not raised again while that code is unchanged; when the
 *    code changes it comes back with the earlier answer attached;
 *  - prove: `prove` runs a test that should fail while the bug is there (confirmed) and pass once
 *    it is fixed (fixed), and records both;
 *  - keep answers honest: an answer is accepted only when it matches what the user said (the
 *    AskUserQuestion response or their own message), as in spec sessions.
 */

export const FINDINGS_DIR = ".graphward/findings";
const STORE = `${FINDINGS_DIR}/findings.json`;
const SUMMARY = `${FINDINGS_DIR}/README.md`;

export type Status = "open" | "confirmed" | "intended" | "external" | "fixed" | "dismissed";
export type Verdict = "bug" | "intended" | "external" | "unsure";

export interface Finding {
  id: string;
  fingerprint: string;
  source: "rule" | "model";
  rule?: string;
  category: Category;
  severity: Severity;
  file: string;
  line: number;
  symbol: string;
  title: string;
  detail?: string;
  example?: string;
  fix?: string;
  ask?: string;
  evidence: Array<{ path: string; line: number; note?: string }>;
  status: Status;
  answer?: { verdict: Verdict; reason?: string; userSaid?: string; verified: boolean; at: string };
  /** The earlier answer, when the code changed since and the finding was raised again. */
  previousAnswer?: Finding["answer"];
  dismissal?: { reason: string; cite?: { path: string; line: number; code: string }; at: string };
  proof?: { test: string; command: string; failedAt?: string; passedAt?: string; lastOutput?: string; lastResult?: ProofResult; brokenReason?: string };
  firstSeen: string;
  lastSeen: string;
}

interface Store {
  version: 1;
  findings: Finding[];
  /** Routes the agent reviewed, by key, with the hash of the route's code then. */
  reviewed?: Record<string, { hash: string; at: string }>;
  /** Non-route files a review task read in full, with the hash of the file then. */
  reviewedFiles?: Record<string, { hash: string; at: string }>;
}

async function load(root: string): Promise<Store> {
  try {
    const store = JSON.parse(await readFile(path.join(root, STORE), "utf8")) as Store;
    if (Array.isArray(store.findings)) return store;
  } catch { /* first audit */ }
  return { version: 1, findings: [] };
}

/** Write to a temporary file and rename it, so a reader never sees half a file. */
async function writeAtomic(file: string, text: string): Promise<void> {
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temp, text);
  await replaceFile(temp, file);
}

async function save(root: string, store: Store): Promise<void> {
  await mkdir(path.join(root, FINDINGS_DIR), { recursive: true });
  await writeAtomic(path.join(root, STORE), `${JSON.stringify(store, null, 2)}\n`);
  await writeAtomic(path.join(root, SUMMARY), summary(store));
}

/** A lock left by a writer that died is taken over after this long; a change takes milliseconds. */
const STALE_LOCK_MS = 30_000;
const LOCK_WAIT_MS = 60_000;

/**
 * Load, change and save the log as one step under a lock. Parallel subagents write to the same log;
 * a plain load-change-save let the last writer drop the others' findings and reviewed marks (seen
 * on Outline, where a second round got the first round's routes again).
 */
async function withStore<T>(root: string, change: (store: Store) => T | Promise<T>): Promise<T> {
  await mkdir(path.join(root, FINDINGS_DIR), { recursive: true });
  const lock = path.join(root, FINDINGS_DIR, ".lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (!lockIsHeld(error)) throw error;
      const held = await stat(lock).catch(() => undefined);
      if (held && Date.now() - held.mtimeMs > STALE_LOCK_MS) { await rm(lock, { recursive: true, force: true }); continue; }
      if (Date.now() > deadline) throw new Error(`The findings log is locked by another writer (${lock}); try again.`);
      await new Promise(resolve => setTimeout(resolve, 15 + Math.random() * 35));
    }
  }
  try {
    const store = await load(root);
    const result = await change(store);
    await save(root, store);
    return result;
  } finally {
    await rm(lock, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
}

function summary(store: Store): string {
  const row = (finding: Finding) => `| ${finding.id} | ${finding.status} | ${finding.severity} | ${finding.category} | \`${finding.file}:${finding.line}\` | ${finding.title.replace(/\|/g, "\\|")} | ${(finding.answer?.reason ?? finding.dismissal?.reason ?? "").replace(/\|/g, "\\|")} |`;
  const order: Status[] = ["confirmed", "open", "fixed", "intended", "external", "dismissed"];
  const sorted = [...store.findings].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.id.localeCompare(b.id));
  return [
    "# Audit findings",
    "",
    "Written by GraphWard (`/graphward audit`, `graphward audit`). Answers recorded here are not asked again while the code they refer to is unchanged.",
    "",
    "| Id | Status | Severity | Category | Where | Finding | Answer / reason |",
    "|---|---|---|---|---|---|---|",
    ...sorted.map(row),
    "",
  ].join("\n");
}

const now = () => new Date().toISOString();
const nextId = (store: Store) => `FND-${String(store.findings.reduce((max, finding) => Math.max(max, Number(finding.id.slice(4)) || 0), 0) + 1).padStart(4, "0")}`;
const sameSpot = (a: { rule?: string; file: string; symbol: string }, b: { rule?: string; file: string; symbol: string }) => a.rule === b.rule && a.file === b.file && a.symbol === b.symbol;
const settled = (status: Status) => status === "intended" || status === "external" || status === "dismissed" || status === "fixed";

export interface ScanResult {
  /** Findings to look at: new, still open, or confirmed and not yet fixed. */
  active: Finding[];
  /** Matched an earlier answer (intended, external, dismissed) for unchanged code: not raised again. */
  remembered: Array<{ id: string; title: string; status: Status; reason?: string }>;
  /** Raised again because the code changed after an earlier answer. */
  reopened: string[];
  /** Earlier rule findings for these files that no longer appear (the code changed or was fixed). */
  gone: string[];
  /** Active findings that need the user's intent before they count as bugs. */
  toAsk: Array<{ id: string; question: string; options: string[] }>;
}

export const INTENT_OPTIONS = ["Bug: record it", "Intended (say why)", "Another system relies on it (name it)", "Not sure: keep it open"];

/** Merge one rule run into the log. `files` are the files the run covered. */
export async function mergeScan(root: string, results: RuleFinding[], files: string[]): Promise<ScanResult> {
  return withStore(root, async store => {
    const at = now();
    const covered = new Set(files);
    const seen = new Set<string>();
    const result: ScanResult = { active: [], remembered: [], reopened: [], gone: [], toAsk: [] };
    for (const hit of results) {
      let finding = store.findings.find(existing => existing.source === "rule" && existing.fingerprint === hit.fingerprint && existing.rule === hit.rule);
      if (finding) {
        Object.assign(finding, { line: hit.line, title: hit.title, detail: hit.detail, evidence: hit.evidence, lastSeen: at });
      } else {
        // Same rule and place, different code: an earlier answer no longer covers it.
        const earlier = store.findings.filter(existing => sameSpot(existing, hit) && settled(existing.status) && existing.status !== "fixed").at(-1);
        finding = {
          id: nextId(store), fingerprint: hit.fingerprint, source: "rule", rule: hit.rule, category: hit.category, severity: hit.severity,
          file: hit.file, line: hit.line, symbol: hit.symbol, title: hit.title, detail: hit.detail, ask: hit.ask, evidence: hit.evidence,
          status: "open", firstSeen: at, lastSeen: at, ...(earlier ? { previousAnswer: earlier.answer ?? { verdict: "intended", reason: earlier.dismissal?.reason, verified: false, at: earlier.lastSeen } } : {}),
        };
        store.findings.push(finding);
        if (earlier) result.reopened.push(finding.id);
      }
      seen.add(finding.id);
      if (settled(finding.status)) {
        if (finding.status !== "fixed") result.remembered.push({ id: finding.id, title: finding.title, status: finding.status, reason: finding.answer?.reason ?? finding.dismissal?.reason });
        continue;
      }
      result.active.push(finding);
      if (finding.ask && finding.status === "open") result.toAsk.push({ id: finding.id, question: finding.previousAnswer ? `${finding.ask} (Earlier answer, before the code changed: ${finding.previousAnswer.verdict}${finding.previousAnswer.reason ? `: ${finding.previousAnswer.reason}` : ""}.)` : finding.ask, options: INTENT_OPTIONS });
    }
    for (const finding of store.findings) {
      if (finding.source !== "rule" || seen.has(finding.id) || !covered.has(finding.file) || finding.status === "fixed" || finding.status === "dismissed") continue;
      if (finding.status === "open" || finding.status === "confirmed") result.gone.push(finding.id);
    }
    return result;
  });
}

export interface ModelFinding {
  category: Category; severity: Severity; file: string; line: number; symbol?: string;
  title: string; detail?: string; example?: string; fix?: string; ask?: string;
}

/** A finding from the agent's own analysis. The file and line must exist; a repeat of a known finding returns it. */
export async function recordFinding(root: string, input: ModelFinding): Promise<{ finding: Finding; duplicate: boolean }> {
  const file = input.file.replace(/\\/g, "/").replace(/^\.\//, "");
  let text: string;
  try { text = await readFile(path.join(root, file), "utf8"); } catch { throw new Error(`No such file: ${file}`); }
  const lines = text.split("\n");
  if (!Number.isInteger(input.line) || input.line < 1 || input.line > lines.length) throw new Error(`${file} has ${lines.length} lines; line ${input.line} does not exist.`);
  if (!input.title?.trim()) throw new Error("A finding needs a title.");
  return withStore(root, async store => {
    const symbol = input.symbol?.trim() || `${path.basename(file)}:${input.line}`;
    const { createHash } = await import("node:crypto");
    const near = lines.slice(Math.max(0, input.line - 3), input.line + 2).join("\n").replace(/\s+/g, " ");
    const fingerprint = createHash("sha1").update(`model\n${file}\n${input.category}\n${near}`).digest("hex").slice(0, 16);
    const existing = store.findings.find(finding => finding.fingerprint === fingerprint || (finding.file === file && Math.abs(finding.line - input.line) <= 2 && finding.category === input.category && !settled(finding.status)));
    if (existing) return { finding: existing, duplicate: true };
    const at = now();
    const finding: Finding = {
      id: nextId(store), fingerprint, source: "model", category: input.category, severity: input.severity, file, line: input.line, symbol,
      title: input.title.trim(), detail: input.detail, example: input.example, fix: input.fix, ask: input.ask,
      evidence: [{ path: file, line: input.line, note: lines[input.line - 1].trim().slice(0, 100) }], status: "open", firstSeen: at, lastSeen: at,
    };
    store.findings.push(finding);
    return { finding, duplicate: false };
  });
}

/**
 * The user's answer to a finding's intent question. Checked against what the user said when the
 * hooks record it; `quote` is for an answer written in chat.
 */
const ASK_BEFORE_RECORD_MS = 60 * 60_000;

export async function answerFinding(root: string, id: string, verdict: Verdict, options: { reason?: string; question?: string; quote?: string } = {}): Promise<Finding> {
  return withStore(root, async store => {
    const finding = store.findings.find(entry => entry.id === id);
    if (!finding) throw new Error(`No finding ${id}.`);
    const { readUserWords, matchUserAnswer } = await import("../spec/answers.js");
    // An agent may ask before it records its own finding, so answers from shortly before count; a
    // finding reopened after a code change counts only answers given since then.
    const since = finding.previousAnswer ? finding.firstSeen : new Date(Date.parse(finding.firstSeen) - ASK_BEFORE_RECORD_MS).toISOString();
    const words = await readUserWords(root, since);
    let verified = false;
    let userSaid: string | undefined;
    if (words) {
      // Agents reword the question when they ask it; a question that names the finding's file is
      // taken as asking about it, the latest one winning.
      const aboutFile = words.filter(entry => entry.kind === "ask" && entry.question.includes(finding.file)).at(-1);
      const matched = matchUserAnswer(words, options.question ?? finding.ask ?? finding.title, options.reason ?? verdict, options.quote)
        ?? (aboutFile?.kind === "ask" ? matchUserAnswer([aboutFile], aboutFile.question, options.reason ?? verdict) : undefined);
      if (!matched) throw new Error(`The user has not answered ${id} yet. Ask them with AskUserQuestion, naming ${finding.file} in the question (or pass the exact question you asked as "question", or quote their own message with "quote"); never answer for them.`);
      verified = true;
      userSaid = matched.userSaid;
      // The user's pick decides the verdict: one of the offered options cannot be recorded as another.
      const picked = INTENT_OPTIONS.findIndex(option => matched.userSaid.trim().toLowerCase().startsWith(option.split(/[:(]/)[0].trim().toLowerCase()));
      const verdictOf: Verdict[] = ["bug", "intended", "external", "unsure"];
      if (picked >= 0 && verdictOf[picked] !== verdict) throw new Error(`The user chose "${matched.userSaid}" for ${id}, which is "${verdictOf[picked]}", not "${verdict}".`);
    }
    finding.answer = { verdict, reason: options.reason, userSaid, verified, at: now() };
    finding.status = verdict === "bug" ? "confirmed" : verdict === "intended" ? "intended" : verdict === "external" ? "external" : "open";
    return finding;
  });
}

/**
 * The agent's own conclusion that a finding is not a problem. It must cite the line that makes it
 * safe (checked to exist), and it cannot settle a finding that asks for the user's intent: in the
 * real-project benchmark an agent dismissed a true advisory ("only returns 204/404") on its own.
 */
export async function dismissFinding(root: string, id: string, reason: string, cite?: string): Promise<Finding> {
  if (!reason?.trim()) throw new Error("Dismissing a finding needs a reason (what in the code makes it safe).");
  return withStore(root, async store => {
    const finding = store.findings.find(entry => entry.id === id);
    if (!finding) throw new Error(`No finding ${id}.`);
    if (finding.ask && !finding.answer) throw new Error(`${id} may be deliberate or a bug, which is the user's call: ask them (${finding.ask}) and record their choice with answer, instead of dismissing it.`);
    const match = /^(.+?):(\d+)$/.exec(cite?.trim() ?? "");
    if (!match) throw new Error(`Dismissing ${id} needs cite: "file:line" of the code that makes it safe.`);
    const [, citedFile, citedLine] = match;
    let lines: string[];
    try { lines = (await readFile(path.join(root, citedFile), "utf8")).split("\n"); } catch { throw new Error(`cite ${cite}: no such file.`); }
    if (Number(citedLine) < 1 || Number(citedLine) > lines.length) throw new Error(`cite ${cite}: ${citedFile} has ${lines.length} lines.`);
    finding.dismissal = { reason: reason.trim(), cite: { path: citedFile, line: Number(citedLine), code: lines[Number(citedLine) - 1].trim().slice(0, 120) }, at: now() };
    finding.status = "dismissed";
    return finding;
  });
}

export type ProofResult = "failed" | "passed" | "broken";

/** Output that means the test never ran: a failing exit code here proves nothing about the code. */
const SETUP_ERRORS: Array<[RegExp, string]> = [
  [/command not found|is not recognized as an internal or external command/i, "the test command was not found"],
  [/Cannot find (module|package)|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Failed to (load|resolve) (url|import)|Could not resolve ["'\w@./-]+ from/i, "a module could not be loaded (are the dependencies installed?)"],
  [/ECONNREFUSED|getaddrinfo ENOTFOUND|could not connect to (the )?(server|database)|Connection refused|role "[^"]+" does not exist|database "[^"]+" does not exist/i, "a service the test needs is not running"],
  [/Test suite failed to run|Startup Error|failed to load config|No test files found|No tests found|no tests ran|collected 0 items/i, "the test runner did not start the test"],
];
const COMPILE_ERRORS = /SyntaxError|TSError|error TS\d+/;
const ASSERTION = /AssertionError|AssertError|Expected:|Received:|expected .{1,200} to (be|equal|have|include|match|deep)|--- FAIL:|assertion failed|assert(ion)? .{0,40}failed/i;

function count(text: string, patterns: RegExp[]): number | undefined {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return Number(match[1]);
  }
  return undefined;
}

/**
 * Whether a test run shows the test itself failing, passing, or not running at all. On Outline the
 * agents' vitest command crashed at startup (no node_modules, no database) and the bare exit code
 * marked seven findings proven; only a test that runs and fails on its check proves a bug.
 */
export function classifyTestRun(run: { status: number | null; signal?: string | null; error?: Error; output: string }): { result: ProofResult; reason?: string } {
  const text = run.output;
  if (run.error || run.signal || run.status === null) return { result: "broken", reason: `the test did not finish (${run.error?.message ?? run.signal ?? "killed"})` };
  if (run.status === 126 || run.status === 127) return { result: "broken", reason: "the test command was not found" };
  for (const [pattern, reason] of SETUP_ERRORS) if (pattern.test(text)) return { result: "broken", reason };
  const failed = count(text, [/^# fail (\d+)/m, /ℹ fail (\d+)/, /Tests:?\s+(\d+) failed/, /(\d+) failing\b/, /\b(\d+) failed(?:,| in )/, /test result: FAILED\. \d+ passed; (\d+) failed/]);
  const total = count(text, [/^# tests (\d+)/m, /ℹ tests (\d+)/, /Tests:\s+.*?(\d+) total/, /Tests\s+.*\((\d+)\)/]);
  if (run.status === 0) return total === 0 ? { result: "broken", reason: "no test ran" } : { result: "passed" };
  if ((failed ?? 0) > 0 || ASSERTION.test(text)) return { result: "failed" };
  if (COMPILE_ERRORS.test(text)) return { result: "broken", reason: "the test does not compile" };
  if (total === 0 || /Tests\s+no tests/.test(text)) return { result: "broken", reason: "no test ran" };
  return { result: "broken", reason: "the output shows no failing test or assertion, so the failure may come from setup" };
}

/**
 * Run the finding's test. Failing on its check while the finding is open or confirmed proves it
 * (confirmed); passing after a proof failed proves the fix (fixed); a run that never reached the
 * test proves nothing. The test runs outside the lock so other writers are not held up.
 */
export async function proveFinding(root: string, id: string, test: string, command?: string): Promise<{ finding: Finding; passed: boolean; result: ProofResult; outcome: string }> {
  if (!(await load(root)).findings.some(entry => entry.id === id)) throw new Error(`No finding ${id}.`);
  const testPath = test.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!existsSync(path.join(root, testPath))) throw new Error(`No test file ${testPath}.`);
  const cmd = command?.trim() || `node --test ${JSON.stringify(testPath)}`;
  // A test runner sets NODE_TEST_CONTEXT for its children; a nested `node --test` that inherits it
  // reports to that parent and exits 0 even when its tests fail.
  const env = { ...hostEnv() };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(cmd, { cwd: root, shell: true, encoding: "utf8", timeout: 300_000, env, maxBuffer: 32 * 1024 * 1024 });
  const full = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const { result, reason } = classifyTestRun({ status: run.status, signal: run.signal, error: run.error, output: full });
  // Keep the start too: the error that stopped a run is usually printed first.
  const output = full.length > 2000 ? `${full.slice(0, 500)}\n...\n${full.slice(-1500)}` : full;
  return withStore(root, store => {
    const finding = store.findings.find(entry => entry.id === id);
    if (!finding) throw new Error(`No finding ${id}.`);
    const at = now();
    finding.proof = { ...(finding.proof ?? {}), test: testPath, command: cmd, lastOutput: output, lastResult: result, brokenReason: reason };
    let outcome: string;
    if (result === "broken") {
      outcome = `The test did not run: ${reason}. ${id} is not proven. Make the test run here (install dependencies, start what it needs, or write a test that needs neither), or leave the finding unproven and say so in the report.`;
    } else if (result === "failed") {
      finding.proof.failedAt ??= at;
      if (finding.status === "open") finding.status = "confirmed";
      outcome = `The test fails on its check: ${id} is proven. Fix it only if the user chooses to; then run prove again.`;
    } else if (finding.proof.failedAt) {
      finding.proof.passedAt = at;
      finding.status = "fixed";
      outcome = `The test passes after failing before: ${id} is fixed.`;
    } else {
      outcome = `The test passes, so it does not show ${id}. Write a test that fails while the bug is there, or dismiss the finding with the reason.`;
    }
    return { finding, passed: result === "passed", result, outcome };
  });
}

export async function listFindings(root: string, status?: Status): Promise<Finding[]> {
  const store = await load(root);
  return status ? store.findings.filter(finding => finding.status === status) : store.findings;
}

export interface RouteStatus extends RouteEntry { reviewed: boolean }

/** The checklist with each route's review state; a review lapses when the route's code changes. */
export async function routeCoverage(root: string, routes: RouteEntry[]): Promise<RouteStatus[]> {
  const store = await load(root);
  return routes.map(route => ({ ...route, reviewed: store.reviewed?.[route.key]?.hash === route.hash }));
}

const fileHash = async (root: string, file: string): Promise<string | undefined> => {
  const { createHash } = await import("node:crypto");
  const text = await readFile(path.join(root, file), "utf8").catch(() => undefined);
  return text === undefined ? undefined : createHash("sha1").update(text).digest("hex").slice(0, 16);
};

/** The files among `files` that a review task read and that have not changed since. */
export async function reviewedFiles(root: string, files: string[]): Promise<Set<string>> {
  const store = await load(root);
  const done = new Set<string>();
  for (const file of files) {
    const seen = store.reviewedFiles?.[file];
    if (seen && seen.hash === await fileHash(root, file)) done.add(file);
  }
  return done;
}

/**
 * Mark routes reviewed. `names` are keys (`src/app.ts POST /x`) or `METHOD /path` when that is
 * unique, or the path of a non-route file a review task read in full. Unknown names are refused,
 * so a typo does not count as coverage.
 */
export async function markReviewed(root: string, names: string[], routes: RouteEntry[]): Promise<{ marked: string[]; remaining: number }> {
  return withStore(root, async store => {
    const marked: string[] = [];
    for (const name of names) {
      const wanted = name.trim();
      const matches = routes.filter(route => route.key === wanted || route.route === wanted || `${route.file}:${route.line}` === wanted);
      if (!matches.length && !/\s/.test(wanted)) {
        const hash = await fileHash(root, wanted);
        if (hash) {
          store.reviewedFiles = { ...store.reviewedFiles, [wanted]: { hash, at: now() } };
          marked.push(wanted);
          continue;
        }
      }
      if (matches.length !== 1) throw new Error(matches.length ? `"${wanted}" names ${matches.length} routes; use the full key, e.g. "${matches[0].key}".` : `No route or file "${wanted}". Use a key from the route checklist or a file path from your task.`);
      store.reviewed = { ...store.reviewed, [matches[0].key]: { hash: matches[0].hash, at: now() } };
      marked.push(matches[0].key);
    }
    const remaining = routes.filter(route => store.reviewed?.[route.key]?.hash !== route.hash).length;
    return { marked, remaining };
  });
}
