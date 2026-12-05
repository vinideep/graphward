import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import path from "node:path";
import { toCanonicalPath } from "../providers/workspace.js";

/**
 * Which GraphWard MCP servers are running for a project, and whether they serve `spec_session`.
 * The hooks run the current build, but a host keeps the MCP server it started with: a session
 * opened before `spec_session` existed has no such tool, and a hook that sends the agent to it
 * leaves the agent stuck. Each server writes a marker; the hooks check for a live one.
 */
const DIR = ".graphward/.hooks-state/mcp";

export interface ServerPresence { pid: number; version: string; specSession: boolean; startedAt: string }

export async function recordServerPresence(root: string, version: string): Promise<void> {
  const dir = path.join(toCanonicalPath(root), DIR);
  const file = path.join(dir, `${process.pid}.json`);
  const presence: ServerPresence = { pid: process.pid, version, specSession: true, startedAt: new Date().toISOString() };
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify(presence));
  process.once("exit", () => { try { rmSync(file, { force: true }); } catch { /* best effort */ } });
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** True when a live GraphWard MCP server for this project serves spec_session. Removes markers of dead servers. */
export async function specSessionAvailable(root: string): Promise<boolean> {
  const dir = path.join(toCanonicalPath(root), DIR);
  let names: string[];
  try { names = await readdir(dir); } catch { return false; }
  let available = false;
  for (const name of names.filter(entry => entry.endsWith(".json"))) {
    try {
      const presence = JSON.parse(await readFile(path.join(dir, name), "utf8")) as ServerPresence;
      if (!alive(presence.pid)) { await rm(path.join(dir, name), { force: true }); continue; }
      if (presence.specSession) available = true;
    } catch { /* unreadable marker: ignore */ }
  }
  return available;
}
