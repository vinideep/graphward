/**
 * What GraphWard did in this project lately, from the hooks' own event log: counts only, kept on this
 * machine (.graphward/.hooks-state is never committed). Four faults found in December 2026 had been
 * running for weeks because nothing showed them: edits nobody saw, tests that never ran, edits held
 * back by a gate that was meant to be gone, and notes on messages no person had written.
 */
import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";

const STATE = ".graphward/.hooks-state";
const LOG = "events.jsonl";
export const EVENT_LOG_MAX_BYTES = 1024 * 1024;

/** What one hook call did, beyond its decision. Filled in while the call runs. */
export interface HookFacts {
  /** The message came from the host ("background task finished"), not from the user. */
  automatic?: true;
  /** Source files this tool call edited. */
  edited?: number;
  /** The result listed callers that no longer fit. */
  callers?: true;
  /** Why an edit was sent back. */
  held?: "approval" | "questions" | "other";
  /** How the end of a turn with changed source came out. */
  tests?: "pass" | "partial" | "fail" | "not-run";
  /** Which bytes `tests` is about, so stopping twice on them counts once. */
  on?: string;
  /** Why the tests did not run. */
  why?: string;
  error?: string;
}

interface HookEventLine extends HookFacts { recordedAt: string; host: string; sessionId?: string; event: string; tool?: string; decision: string; processId?: number; parentProcessId?: number }

/** One line per hook call; the current log plus one rotated generation is kept. */
export async function recordEvent(root: string, line: Omit<HookEventLine, "recordedAt">): Promise<void> {
  const directory = path.join(root, STATE), file = path.join(directory, LOG);
  await mkdir(directory, { recursive: true });
  try { if ((await stat(file)).size > EVENT_LOG_MAX_BYTES) await rename(file, `${file}.1`); } catch { /* absent or raced */ }
  await appendFile(file, JSON.stringify({ recordedAt: new Date().toISOString(), ...line }) + "\n");
}

export interface Activity {
  /** First event counted (ISO): the log is bounded, so it can be later than the start of the window. */
  since: string;
  requests: { total: number; withNote: number; automatic: number };
  edits: { files: number; throughShell: number };
  callerNotes: number;
  heldBack: { total: number; approval: number; questions: number };
  tests: { passed: number; partly: number; failed: number; notRun: number; lastReason?: string };
  errors: { total: number; last?: string };
}

export async function readActivity(root: string, days = 7, now = Date.now()): Promise<Activity | undefined> {
  const read = (name: string) => readFile(path.join(root, STATE, name), "utf8").catch(() => "");
  const from = now - days * 86_400_000;
  const result: Activity = { since: "", requests: { total: 0, withNote: 0, automatic: 0 }, edits: { files: 0, throughShell: 0 }, callerNotes: 0, heldBack: { total: 0, approval: 0, questions: 0 }, tests: { passed: 0, partly: 0, failed: 0, notRun: 0 }, errors: { total: 0 } };
  const ends = new Map<string, HookEventLine>();
  for (const text of (await read(`${LOG}.1`) + await read(LOG)).split("\n")) {
    if (!text.startsWith("{")) continue;
    let line: HookEventLine;
    try { line = JSON.parse(text); } catch { continue; }
    if (!(Date.parse(line.recordedAt) >= from)) continue;
    result.since ||= line.recordedAt;
    if (line.decision === "error") { result.errors.total++; result.errors.last = line.error; }
    if (line.event === "user-prompt-submit") {
      if (line.automatic) result.requests.automatic++;
      else { result.requests.total++; if (line.decision === "context") result.requests.withNote++; }
    } else if (line.event === "pre-tool-use" && line.decision === "deny") {
      result.heldBack.total++;
      if (line.held === "approval") result.heldBack.approval++;
      if (line.held === "questions") result.heldBack.questions++;
    } else if (line.event === "post-tool-use") {
      result.edits.files += line.edited ?? 0;
      if (line.tool === "Bash") result.edits.throughShell += line.edited ?? 0;
      if (line.callers) result.callerNotes++;
    } else if (line.event === "stop" && line.tests) ends.set(`${line.sessionId}\0${line.on}\0${line.tests}`, line);
  }
  for (const { tests, why } of ends.values()) {
    if (tests === "pass") result.tests.passed++;
    else if (tests === "partial") result.tests.partly++;
    else if (tests === "fail") result.tests.failed++;
    else { result.tests.notRun++; result.tests.lastReason = why ?? result.tests.lastReason; }
  }
  return result.since ? result : undefined;
}

/** The six numbers of `graphward status`, with what to do about the ones that look wrong. */
export function activityLines(activity: Activity): string[] {
  const { requests, edits, heldBack, tests, errors } = activity;
  const more = (parts: Array<string | false>) => { const kept = parts.filter(Boolean); return kept.length ? ` (${kept.join(", ")})` : ""; };
  const lines = [
    `• Activity since ${activity.since.slice(0, 10)}`,
    `    Requests: ${requests.total}, ${requests.withNote} with a note${more([requests.automatic > 0 && `${requests.automatic} automatic messages left alone`])}`,
    `    Source files edited: ${edits.files}${more([edits.throughShell > 0 && `${edits.throughShell} through the shell`])}`,
    `    Notes about callers left behind: ${activity.callerNotes}`,
    `    Edits held back: ${heldBack.total}${more([heldBack.questions > 0 && `${heldBack.questions} until the user was asked`, heldBack.approval > 0 && `${heldBack.approval} by the approval gate`])}`,
    `    End-of-turn tests: ${tests.passed} passed, ${tests.partly} passed for part of the change, ${tests.failed} failed and sent back, ${tests.notRun} not run`,
    `    Hook errors: ${errors.total}`,
  ];
  if (heldBack.approval) lines.push("• The approval gate is on in this project. Set `taskGate` to \"off\" under `hooks` in .graphward/gw.config.json to turn it off.");
  if (tests.notRun > tests.passed + tests.partly + tests.failed) lines.push(`• Tests mostly did not run at the end of a turn.${tests.lastReason ? ` Latest reason: ${tests.lastReason}` : ""}`);
  if (errors.total) lines.push(`• Latest hook error: ${errors.last ?? "unknown"}`);
  return lines;
}
