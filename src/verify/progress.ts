/**
 * What an interrupted or still-running verification leaves behind: a marker naming the live
 * process and the bytes it is checking, and the checks that already passed on those bytes.
 * Neither is a verdict. Only a completed run writes a verification record.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { readSharedFile, removeFile, replaceFile } from "../process/replace-file.js";
import type { CommandRun } from "./index.js";

const DIR = ".graphward/.verify";
const RUNNING_FILE = "running.json";
const PROGRESS_FILE = "progress.json";
/** A pass older than this is run again rather than resumed. */
export const RESUME_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** Beyond this a marker is treated as abandoned even if its pid is alive (pid reuse). */
const RUNNING_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export interface RunningVerification {
  pid: number;
  hostname: string;
  token: string;
  startedAt: string;
  plannedCommands: string[];
  /** File hashes being verified, as at the start of the run. */
  files: Record<string, string>;
  currentCommand?: string;
  /** "early": started by the hook after an edit went quiet; Stop waits for it or stops it when stale. */
  origin?: "background" | "early";
}

async function writeJson(root: string, file: string, value: unknown): Promise<void> {
  const target = path.join(root, DIR, file);
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${randomUUID()}`;
  try { await writeFile(temporary, JSON.stringify(value), "utf8"); await replaceFile(temporary, target); }
  finally { await rm(temporary, { force: true }); }
}

async function readJson<T>(root: string, file: string): Promise<T | undefined> {
  try { return JSON.parse(await readSharedFile(path.join(root, DIR, file))) as T; } catch { return undefined; }
}

/** The verification another process is running for this project right now, if any. */
export async function runningVerification(root: string): Promise<RunningVerification | undefined> {
  const value = await readJson<RunningVerification>(root, RUNNING_FILE);
  if (!value || value.hostname !== hostname() || !Number.isInteger(value.pid) || value.pid <= 0 || typeof value.files !== "object" || !value.files || !Array.isArray(value.plannedCommands)) return undefined;
  if (!(Date.now() - Date.parse(value.startedAt) < RUNNING_MAX_AGE_MS)) return undefined;
  try { process.kill(value.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") return undefined; }
  return value;
}

/** Marks a run as live. `update` names the current command; `clear` removes only this run's own marker. */
export async function markRunning(root: string, plannedCommands: string[], files: Record<string, string>, origin?: RunningVerification["origin"]): Promise<{ update(command: string): Promise<void>; clear(): Promise<void> }> {
  const marker: RunningVerification = { pid: process.pid, hostname: hostname(), token: randomUUID(), startedAt: new Date().toISOString(), plannedCommands, files, ...(origin ? { origin } : {}) };
  const mine = async () => (await readJson<RunningVerification>(root, RUNNING_FILE))?.token === marker.token;
  await writeJson(root, RUNNING_FILE, marker).catch(() => {});
  return {
    update: async command => { try { if (await mine()) await writeJson(root, RUNNING_FILE, { ...marker, currentCommand: command }); } catch { /* advisory */ } },
    clear: async () => { try { if (await mine()) await removeFile(path.join(root, DIR, RUNNING_FILE)); } catch { /* advisory */ } },
  };
}

interface Progress { schemaVersion: 1; key: string; runs: Record<string, CommandRun & { passedAt: string }> }

/** Checks that already passed for exactly this key (project, HEAD, bytes, configuration, runtime). */
export async function passedChecks(root: string, key: string): Promise<Record<string, CommandRun & { passedAt: string }>> {
  const value = await readJson<Progress>(root, PROGRESS_FILE);
  if (value?.schemaVersion !== 1 || value.key !== key || !value.runs || typeof value.runs !== "object") return {};
  return Object.fromEntries(Object.entries(value.runs).filter(([command, run]) => run?.command === command && run.exitCode === 0 && !run.timedOut && !run.error && Date.now() - Date.parse(run.passedAt) < RESUME_MAX_AGE_MS));
}

export async function savePassedCheck(root: string, key: string, run: CommandRun): Promise<void> {
  try {
    const runs = await passedChecks(root, key);
    // Output is not kept: it may hold secrets and a passing check's tail is never shown.
    const { outputTail: _outputTail, ...kept } = run;
    await writeJson(root, PROGRESS_FILE, { schemaVersion: 1, key, runs: { ...runs, [run.command]: { ...kept, passedAt: new Date().toISOString() } } } satisfies Progress);
  } catch { /* an optimisation only */ }
}

export async function clearProgress(root: string): Promise<void> {
  await removeFile(path.join(root, DIR, PROGRESS_FILE)).catch(() => {});
}
