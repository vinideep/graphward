/**
 * What GraphWard did in this project lately, from the hooks' own event log: counts only, kept on this
 * machine (.graphward/.hooks-state is never committed). Four faults found in December 2026 had been
 * running for weeks because nothing showed them: edits nobody saw, tests that never ran, edits held
 * back by a gate that was meant to be gone, and notes on messages no person had written.
 */
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const STATE = ".graphward/.hooks-state";
const LOG = "events.jsonl";
export const EVENT_LOG_MAX_BYTES = 1024 * 1024;

/** What one hook call did, beyond its decision. Filled in while the call runs. */
export interface HookFacts {
  /** The message came from the host ("background task finished"), not from the user. */
  automatic?: true;
  /** Source files this tool call edited, as short hashes of their paths. */
  edited?: string[];
  /** It did so through a shell command. */
  shell?: true;
  /** The result listed callers that no longer fit. */
  callers?: true;
  /** Why an edit was sent back. */
  held?: "approval" | "questions" | "other";
  /** How the end of a turn with changed source came out. */
  tests?: "pass" | "partial" | "fail" | "timed-out" | "not-run";
  /** Which bytes `tests` is about, so stopping twice on them counts once. */
  on?: string;
  /** Why the tests did not run or say less than a pass. A fixed word: messages hold code and file names. */
  why?: keyof typeof REASONS;
  /** Not a message of the user's, or one already counted: Antigravity's hook runs before every model call. */
  repeat?: true;
  /** The user's request was read with this tool call, on a host without a prompt event. */
  request?: true;
  /** The note for a request came with this tool call. */
  note?: true;
  /** Class and code of the error, never its message. */
  error?: string;
}

const REASONS = {
  "no-tests": "found no test that imports or starts the changed files",
  "config-changed": "a changed build or test configuration file can affect every test",
  "no-command": "GraphWard knows no command that runs single test files here (`affectedTestCommand` under `hooks`)",
  "timed-out": "they did not finish in the time allowed (`stopVerifyTimeoutMs` under `hooks`)",
  "runner-missing": "the test program is not installed, or not on the PATH the agent was started with",
  "lint-failed": "the tests passed and a lint of the whole project failed",
  "files-changed": "files changed while the tests ran",
  "not-started": "GraphWard could not start them",
};

/** Lines of another format are not counted: 1.7 wrote no edits or tests, which would read as "none". */
const FORMAT = 2;
interface HookEventLine extends HookFacts { v?: number; recordedAt: string; host: string; sessionId?: string; event: string; tool?: string; decision: string; processId?: number; parentProcessId?: number }

/** Moves the full log aside, one process at a time: a second one would move the new, short log over it. */
async function rotate(file: string): Promise<void> {
  const lock = `${file}.lock`;
  try { await writeFile(lock, String(process.pid), { flag: "wx" }); }
  catch {
    // Left behind by a process that was stopped: the next call can rotate.
    if (Date.now() - (await stat(lock)).mtimeMs > 10_000) await rm(lock, { force: true });
    return;
  }
  try { if ((await stat(file)).size > EVENT_LOG_MAX_BYTES) await rename(file, `${file}.1`); }
  finally { await rm(lock, { force: true }); }
}

const writes = new Map<string, Promise<void>>();
/** One line per hook call; the current log plus one rotated generation is kept. Calls in this process take turns. */
export async function recordEvent(root: string, line: Omit<HookEventLine, "recordedAt" | "v">): Promise<void> {
  const directory = path.join(root, STATE), file = path.join(directory, LOG);
  const text = JSON.stringify({ v: FORMAT, recordedAt: new Date().toISOString(), ...line }) + "\n";
  const turn = (writes.get(file) ?? Promise.resolve()).then(async () => {
    await mkdir(directory, { recursive: true });
    try { if ((await stat(file)).size > EVENT_LOG_MAX_BYTES) await rotate(file); } catch { /* no log yet */ }
    await appendFile(file, text);
  });
  const settled = turn.catch(() => {});
  writes.set(file, settled);
  try { await turn; } finally { if (writes.get(file) === settled) writes.delete(file); }
}

export interface Activity {
  /** First event counted (ISO): the log is bounded, so it can be later than the start of the window. */
  since: string;
  requests: { total: number; withNote: number; automatic: number };
  /** Different files, not edits. */
  edits: { files: number; throughShell: number };
  callerNotes: number;
  heldBack: { total: number; approval: number; questions: number };
  /** Once per state of the changed files. */
  tests: { passed: number; partly: number; failed: number; timedOut: number; notRun: number; lastReason?: string };
  errors: { total: number; last?: string };
}

export async function readActivity(root: string, days = 7, now = Date.now()): Promise<Activity | undefined> {
  const read = (name: string) => readFile(path.join(root, STATE, name), "utf8").catch(() => "");
  const from = now - days * 86_400_000;
  const result: Activity = { since: "", requests: { total: 0, withNote: 0, automatic: 0 }, edits: { files: 0, throughShell: 0 }, callerNotes: 0, heldBack: { total: 0, approval: 0, questions: 0 }, tests: { passed: 0, partly: 0, failed: 0, timedOut: 0, notRun: 0 }, errors: { total: 0 } };
  const ends = new Map<string, HookEventLine>(), ran = new Set<string | undefined>(), files = new Set<string>(), shellFiles = new Set<string>();
  for (const text of (await read(`${LOG}.1`) + await read(LOG)).split("\n")) {
    if (!text.startsWith("{")) continue;
    let line: HookEventLine;
    try { line = JSON.parse(text); } catch { continue; }
    if (line.v !== FORMAT || !(Date.parse(line.recordedAt) >= from)) continue;
    result.since ||= line.recordedAt;
    if (line.decision === "error") { result.errors.total++; result.errors.last = `${line.error ?? "Error"} in ${line.event}`; }
    if (line.automatic) result.requests.automatic++;
    else if (line.request || line.event === "user-prompt-submit" && !line.repeat) result.requests.total++;
    if (line.note || line.event === "user-prompt-submit" && line.decision === "context") result.requests.withNote++;
    if (line.event === "pre-tool-use" && line.held) {
      result.heldBack.total++;
      if (line.held === "approval") result.heldBack.approval++;
      if (line.held === "questions") result.heldBack.questions++;
    } else if (line.event === "post-tool-use") {
      for (const file of line.edited ?? []) { files.add(file); if (line.shell) shellFiles.add(file); }
      if (line.callers) result.callerNotes++;
    } else if (line.event === "stop" && line.tests) {
      const key = `${line.on}\0${line.tests}`;
      ends.delete(key); // the latest line is the last entry
      ends.set(key, line);
      if (line.tests !== "not-run" && line.tests !== "timed-out") ran.add(line.on);
    }
  }
  result.edits = { files: files.size, throughShell: shellFiles.size };
  for (const { tests, why, on } of ends.values()) {
    if (tests === "pass") result.tests.passed++;
    else if (tests === "partial") result.tests.partly++;
    else if (tests === "fail") result.tests.failed++;
    else if (!ran.has(on)) { // a later run on the same files settled it
      if (tests === "timed-out") result.tests.timedOut++; else result.tests.notRun++;
      if (why && why in REASONS) result.tests.lastReason = REASONS[why];
    }
  }
  return result.since ? result : undefined;
}

/** The six numbers of `graphward status`, with what to do about the ones that look wrong. */
export function activityLines(activity: Activity, gateOn = false): string[] {
  const { requests, edits, heldBack, tests, errors } = activity;
  const more = (parts: Array<string | false>) => { const kept = parts.filter(Boolean); return kept.length ? ` (${kept.join(", ")})` : ""; };
  const lines = [
    `• Activity since ${activity.since.slice(0, 10)}`,
    `    Requests: ${requests.total}, ${requests.withNote} with a note${more([requests.automatic > 0 && `${requests.automatic} automatic messages left alone`])}`,
    `    Source files edited: ${edits.files}${more([edits.throughShell > 0 && `${edits.throughShell} through the shell`])}`,
    `    Notes about callers left behind: ${activity.callerNotes}`,
    `    Edits held back: ${heldBack.total}${more([heldBack.questions > 0 && `${heldBack.questions} until the user was asked`, heldBack.approval > 0 && `${heldBack.approval} by the approval gate`])}`,
    `    End-of-turn tests: ${tests.passed} passed, ${tests.partly} passed for part of the change, ${tests.failed} failed and sent back, ${tests.timedOut} ran out of time, ${tests.notRun} not run`,
    `    Hook errors: ${errors.total}`,
  ];
  if (heldBack.approval && gateOn) lines.push("• The approval gate is on in this project. Set `taskGate` to \"off\" under `hooks` in .graphward/gw.config.json to turn it off.");
  if (tests.notRun + tests.timedOut > tests.passed + tests.partly + tests.failed) lines.push(`• Tests mostly gave no result at the end of a turn.${tests.lastReason ? ` Latest reason: ${tests.lastReason}.` : ""}`);
  if (errors.total) lines.push(`• Latest hook error: ${errors.last ?? "unknown"}`);
  return lines;
}
