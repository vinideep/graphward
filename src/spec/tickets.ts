import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../process/replace-file.js";
import type { DependencyGraph } from "../graph/schema.js";
import { parseRequirements } from "./check.js";
import { SPEC_DIR, loadSession } from "./session.js";

/**
 * Traceable tickets (Phase 4). The agent slices the spec into tracer-bullet tickets (preparatory
 * refactors first) and names the requirements each covers; GraphWard adds what the graph knows:
 * the files each ticket likely touches, the tests that cover them, a complexity score, the order,
 * and whether it can run in parallel with the others. Written to docs/specs/<slug>/tickets.json and
 * tickets.md with a requirement → ticket → test matrix that `check` keeps honest.
 */

export interface TicketInput { id?: string; title: string; requirements?: string[]; blockedBy?: string[]; files?: string[]; description?: string; kind?: "slice" | "refactor" }
export interface Ticket {
  id: string; title: string; kind: "slice" | "refactor"; description?: string;
  requirements: string[]; blockedBy: string[];
  files: string[]; tests: string[];
  /** 1–10 from the number of files, how many modules import them, and missing tests. */
  complexity: number;
  /** No blocking link either way and no file shared with another ticket. */
  parallelSafe: boolean;
  order: number;
}

const TEST_FILE = /(?:\.test\.|\.spec\.|(?:^|\/)(?:tests?|__tests__)\/)/;

export async function writeTickets(root: string, slug: string, inputs: TicketInput[], findFiles?: (text: string) => Promise<string[]>): Promise<{ tickets: Ticket[]; warnings: string[] }> {
  const session = await loadSession(root, slug);
  if (!session.confirmedAt) throw new Error("Confirm the spec session before writing tickets.");
  let spec: string;
  try { spec = await readFile(path.join(root, SPEC_DIR, slug, "spec.md"), "utf8"); } catch { throw new Error(`Write ${SPEC_DIR}/${slug}/spec.md before the tickets.`); }
  const known = new Set(parseRequirements(spec).map(requirement => requirement.id));
  if (!inputs.length) throw new Error("No tickets given.");
  const warnings: string[] = [];

  const ids = inputs.map((input, index) => input.id && /^[A-Za-z0-9-]{1,20}$/.test(input.id) ? input.id : `T${index + 1}`);
  if (new Set(ids).size !== ids.length) throw new Error("Ticket ids must be unique.");
  const byId = new Map(ids.map((id, index) => [id, inputs[index]]));
  for (const [id, input] of byId) {
    if (!input.title?.trim()) throw new Error(`Ticket ${id} needs a title.`);
    const kind = input.kind ?? "slice";
    const unknown = (input.requirements ?? []).filter(requirement => !known.has(requirement));
    if (unknown.length) throw new Error(`Ticket ${id} names ${unknown.join(", ")}, which ${SPEC_DIR}/${slug}/spec.md does not define.`);
    if (kind === "slice" && !(input.requirements ?? []).length) throw new Error(`Ticket ${id} covers no requirement. Name the REQ ids it delivers (only a preparatory refactor may have none).`);
    const missing = (input.blockedBy ?? []).filter(blocker => !byId.has(blocker));
    if (missing.length) throw new Error(`Ticket ${id} is blocked by unknown ticket(s): ${missing.join(", ")}.`);
  }
  const refactorsFirst = [...ids].sort((a, b) => Number(byId.get(a)!.kind !== "refactor") - Number(byId.get(b)!.kind !== "refactor"));
  const order = topologicalOrder(refactorsFirst, id => byId.get(id)!.blockedBy ?? []);
  if (!order) throw new Error("Ticket blocking links form a cycle.");

  let graph: DependencyGraph | undefined;
  try { graph = JSON.parse(await readFile(path.join(root, ".graphward/graph/dependency-graph.json"), "utf8")) as DependencyGraph; } catch { graph = undefined; }
  const { editNeighbourhood } = await import("../hooks/edit-context.js");
  const { selectAffectedTests } = await import("../verify/impact.js");

  const tickets: Ticket[] = [];
  for (const id of order) {
    const input = byId.get(id)!;
    let files = [...new Set((input.files ?? []).map(file => file.replace(/\\/g, "/").replace(/^\.\//, "")))];
    if (!files.length && findFiles) files = (await findFiles(`${input.title} ${input.description ?? ""}`).catch(() => [])).filter(file => !TEST_FILE.test(file)).slice(0, 3);
    let tests: string[] = [];
    let fanIn = 0;
    let untested = 0;
    if (graph) {
      for (const file of files) {
        const { importers, tests: covering } = editNeighbourhood(graph, file, rel => selectAffectedTests([rel], graph!, { maxDepth: 2 }).tests.filter(test => test !== rel));
        fanIn += importers.length;
        if (!covering.length) untested += 1;
        tests.push(...covering);
      }
      tests = [...new Set(tests)].sort();
    }
    const complexity = Math.max(1, Math.min(10, 1 + Math.min(4, files.length) + Math.min(3, Math.floor(fanIn / 5)) + Math.min(2, untested)));
    if (complexity >= 8) warnings.push(`${id} scores ${complexity}/10: consider splitting it so one agent context can hold it.`);
    tickets.push({ id, title: input.title.trim(), kind: input.kind ?? "slice", description: input.description?.trim() || undefined, requirements: input.requirements ?? [], blockedBy: input.blockedBy ?? [], files, tests, complexity, parallelSafe: false, order: tickets.length + 1 });
  }
  for (const ticket of tickets) {
    const linked = ticket.blockedBy.length > 0 || tickets.some(other => other.blockedBy.includes(ticket.id));
    const overlaps = tickets.some(other => other.id !== ticket.id && other.files.some(file => ticket.files.includes(file)));
    ticket.parallelSafe = !linked && !overlaps;
  }
  const uncovered = [...known].filter(requirement => !tickets.some(ticket => ticket.requirements.includes(requirement)));
  if (uncovered.length) warnings.push(`No ticket covers ${uncovered.join(", ")}.`);

  const dir = path.join(root, SPEC_DIR, slug);
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, "tickets.json");
  await writeFile(`${target}.tmp-${process.pid}`, `${JSON.stringify({ schemaVersion: 1, slug, writtenAt: new Date().toISOString(), tickets }, null, 2)}\n`, "utf8");
  await replaceFile(`${target}.tmp-${process.pid}`, target);
  await writeFile(path.join(dir, "tickets.md"), renderTickets(slug, tickets, [...known]), "utf8");
  return { tickets, warnings };
}

function topologicalOrder(ids: string[], blockers: (id: string) => string[]): string[] | undefined {
  const done = new Set<string>();
  const visiting = new Set<string>();
  const out: string[] = [];
  const visit = (id: string): boolean => {
    if (done.has(id)) return true;
    if (visiting.has(id)) return false;
    visiting.add(id);
    for (const blocker of blockers(id)) if (!visit(blocker)) return false;
    visiting.delete(id);
    done.add(id);
    out.push(id);
    return true;
  };
  // Preparatory refactors are visited first so they lead when nothing else orders them.
  for (const id of ids) if (!visit(id)) return undefined;
  return out;
}

function renderTickets(slug: string, tickets: Ticket[], requirements: string[]): string {
  const cell = (text: string) => text.replace(/\|/g, "\\|");
  const lines = [
    `# Tickets: ${slug}`, "",
    "Generated by GraphWard's `spec_session` (action `tickets`) from `spec.md`. Files and tests come from the dependency graph.", "",
    "| # | Ticket | Requirements | Blocked by | Files | Existing tests | Complexity | Parallel-safe |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const ticket of tickets) {
    lines.push(`| ${ticket.order} | ${ticket.id}: ${cell(ticket.title)}${ticket.kind === "refactor" ? " (refactor)" : ""} | ${ticket.requirements.join(", ") || "—"} | ${ticket.blockedBy.join(", ") || "—"} | ${ticket.files.map(file => `\`${file}\``).join(", ") || "—"} | ${ticket.tests.map(test => `\`${test}\``).join(", ") || "none"} | ${ticket.complexity}/10 | ${ticket.parallelSafe ? "yes" : "no"} |`);
  }
  lines.push("", "## Traceability", "", "| Requirement | Tickets | Tests |", "|---|---|---|");
  for (const requirement of requirements) {
    const covering = tickets.filter(ticket => ticket.requirements.includes(requirement));
    const tests = [...new Set(covering.flatMap(ticket => ticket.tests))];
    lines.push(`| ${requirement} | ${covering.map(ticket => ticket.id).join(", ") || "**none**"} | ${tests.map(test => `\`${test}\``).join(", ") || "to be added"} |`);
  }
  for (const ticket of tickets.filter(item => item.description)) lines.push("", `### ${ticket.id}: ${ticket.title}`, "", ticket.description!);
  return `${lines.join("\n")}\n`;
}
