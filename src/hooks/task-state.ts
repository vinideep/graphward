/**
 * The task state an agent loses when its conversation is compacted (TKT-037): what the user asked
 * and answered, which source files are changed, which callers an edit left behind, and whether the
 * change is verified. Claude Code fires SessionStart with source "compact" after compaction; the
 * summary keeps the gist but drops details such as the exact wording the user chose. Everything
 * here comes from GraphWard's own records, never from the agent.
 */
import { readUserWords } from "../spec/answers.js";

const clip = (text: string, max: number) => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };

export async function taskStateNote(root: string, session: string | undefined, isSource: (file: string) => boolean): Promise<string | undefined> {
  const lines: string[] = [];
  const words = (await readUserWords(root).catch(() => undefined))?.filter(entry => session && entry.session === session) ?? [];
  const prompts = words.filter(entry => entry.kind === "prompt");
  const answers = words.filter(entry => entry.kind === "ask");
  if (prompts.length) {
    lines.push(`The user's request: "${clip(prompts[0].kind === "prompt" ? prompts[0].text : "", 400)}"`);
    for (const later of prompts.slice(1).slice(-3)) if (later.kind === "prompt") lines.push(`Then they wrote: "${clip(later.text, 240)}"`);
  }
  if (answers.length) {
    lines.push("Their answers to your questions (use these exact choices):");
    for (const entry of answers.slice(-10)) if (entry.kind === "ask") lines.push(`  - ${clip(entry.question, 140)} → ${clip(entry.answer, 160)}`);
  }

  const verify = await import("../verify/index.js");
  const changed = await verify.isGitWorkTree(root) ? (await verify.changedFiles(root).catch(() => [] as string[])).filter(isSource) : [];
  if (changed.length) {
    lines.push(`Changed source files: ${changed.slice(0, 12).join(", ")}${changed.length > 12 ? ` (+${changed.length - 12} more)` : ""}.`);
    const coverage = await verify.coverageFor(root, changed).catch(() => undefined);
    const last = (await verify.readRecords(root).catch(() => []))[0];
    if (coverage?.covered) lines.push("Verification: the affected tests passed on these exact files.");
    else if (last?.verdict === "fail" && !(await verify.differingFiles(root, changed.filter(file => file in last.files), Object.fromEntries(Object.entries(last.files).map(([file, value]) => [file, typeof value === "string" ? value : value.hash])))).length) {
      const run = last.commands.find(item => item.exitCode !== 0 || item.timedOut || item.error);
      lines.push(`Verification: the last run FAILED on these files${run ? ` (\`${clip(run.command, 120)}\` exited ${run.exitCode})` : ""}. Fix it before finishing.`);
    } else lines.push("Verification: not verified yet; Stop runs the affected tests when you finish.");
    const { staleCallSites } = await import("./signature-guard.js");
    const { loadGraph } = await import("./edit-context.js");
    const graph = await loadGraph(root).catch(() => undefined);
    for (const file of changed.filter(item => /\.(?:[cm]?[jt]sx?|py)$/.test(item)).slice(0, 6)) {
      const note = await staleCallSites(root, file, graph as never).catch(() => undefined);
      if (note) lines.push(note);
    }
  }
  if (!lines.length) return undefined;
  return ["GraphWard task state, restored after the conversation was compacted (from GraphWard's records, not from memory):", ...lines].join("\n");
}
