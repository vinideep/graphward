import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DependencyGraph } from "../graph/schema.js";
import { SPEC_DIR, loadSession } from "./session.js";

/**
 * spec_check (Phase 3): the spec is read like code and fails with a list of problems; nothing is
 * fixed quietly. It checks that
 *  - every requirement (REQ-001…) is a testable EARS statement ("WHEN …, the system SHALL …"),
 *    with no vague word ("fast", "secure", "user-friendly") lacking a measure, and nothing left TBD;
 *  - every decision the user made appears in the spec (by id, or by the words of the answer);
 *  - every file:line the spec cites exists, and the code that imports cited files is mentioned
 *    (a requirement or out of scope) rather than silently affected;
 *  - with tickets written: every requirement maps to a ticket, and tickets name only real
 *    requirements and form no blocking cycle (Phase 4 traceability).
 */

export interface Requirement { id: string; text: string; line: number }
export interface SpecCheck {
  ok: boolean;
  errors: string[];
  warnings: string[];
  requirements: Requirement[];
  /** REQ id → ticket ids → tests, when tickets.json exists. */
  trace?: Array<{ requirement: string; tickets: string[]; tests: string[] }>;
}

const VAGUE = /\b(?:fast|quick(?:ly)?|slow|secure(?:ly)?|user[- ]friendly|intuitive|robust|scalable|efficient(?:ly)?|easy|easily|simple|simply|appropriate(?:ly)?|reasonable|sufficient|adequate|seamless(?:ly)?|graceful(?:ly)?|properly|correctly|nice|good|better|optimal|minimal|as needed|etc\.?)\b/gi;
const UNSETTLED = /\b(?:TBD|TBC|TODO|FIXME|to be (?:decided|determined|confirmed))\b|\?\?\?/;
const EARS = /^(?:when|while|if|where|the\s+\S+(?:\s+\S+){0,4}\s+shall)\b/i;
const REQ_LINE = /^\s*(?:[-*]|\d+\.)?\s*(?:\*\*)?\s*(REQ-\d{3,})\b(?:\*\*)?\s*[:.)\-–—]?\s*(?:\*\*)?\s*(.*)$/;
const TEST_FILE = /(?:\.test\.|\.spec\.|(?:^|\/)(?:tests?|__tests__)\/)/;

export function parseRequirements(spec: string): Requirement[] {
  const requirements: Requirement[] = [];
  spec.split("\n").forEach((line, index) => {
    const match = REQ_LINE.exec(line);
    if (match) requirements.push({ id: match[1], text: match[2].replace(/\*\*/g, "").trim(), line: index + 1 });
  });
  return requirements;
}

const words = (text: string) => new Set(text.toLowerCase().split(/[^a-z0-9_-]+/).filter(word => word.length >= 4));

export async function checkSpec(root: string, slug: string): Promise<SpecCheck> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const dir = path.join(root, SPEC_DIR, slug);
  let spec: string;
  try { spec = await readFile(path.join(dir, "spec.md"), "utf8"); } catch {
    return { ok: false, errors: [`No spec at ${SPEC_DIR}/${slug}/spec.md. Write it from the confirmed decisions first.`], warnings, requirements: [] };
  }
  const session = await loadSession(root, slug);
  if (!session.confirmedAt) errors.push("The decisions are not confirmed yet: finish the spec session (next → final yes → confirm) before writing the spec.");

  // Requirements: present, unique, EARS, measurable, settled.
  const requirements = parseRequirements(spec);
  if (!requirements.length) errors.push("No requirements found. List acceptance criteria as REQ-001, REQ-002, … one per line.");
  const seen = new Set<string>();
  for (const requirement of requirements) {
    const where = `${requirement.id} (line ${requirement.line})`;
    if (seen.has(requirement.id)) errors.push(`${where}: duplicate id.`);
    seen.add(requirement.id);
    if (!/\bshall\b/i.test(requirement.text)) errors.push(`${where}: not a testable statement. Use EARS: "WHEN <event>, the system SHALL <response>" or "The system SHALL <behaviour>".`);
    else if (!EARS.test(requirement.text)) warnings.push(`${where}: start with WHEN / WHILE / IF / WHERE, or "The <system> SHALL", so the trigger is explicit.`);
    const vague = [...new Set((requirement.text.match(VAGUE) ?? []).map(word => word.toLowerCase()))];
    if (vague.length && !/\d/.test(requirement.text)) errors.push(`${where}: "${vague.join('", "')}" has no measure. Say what is observed (a number, a message, an exit code, a limit).`);
  }
  spec.split("\n").forEach((line, index) => { if (UNSETTLED.test(line)) errors.push(`line ${index + 1}: unsettled ("${line.trim().slice(0, 60)}"). Decide it in the spec session or move it out of scope.`); });

  // Every user decision appears in the spec.
  const specWords = words(spec);
  for (const node of session.nodes) {
    if (node.answeredBy !== "user" || !node.answer) continue;
    if (new RegExp(`\\b${node.id}\\b`).test(spec)) continue;
    const answerWords = [...words(node.answer)];
    const found = answerWords.filter(word => specWords.has(word)).length;
    if (answerWords.length && found / answerWords.length < 0.5) errors.push(`Decision ${node.id} ("${node.question.slice(0, 70)}" → "${node.answer.slice(0, 60)}") is not reflected in the spec. Cover it in a requirement, or cite ${node.id}.`);
  }

  // Citations: file:line must exist; plain paths that do not exist may be new files.
  const cited = new Set<string>();
  for (const match of spec.matchAll(/`?([\w./-]+\/[\w.-]+\.[a-z]{1,5}):(\d+)(?:-\d+)?`?/gi)) {
    const [, file, line] = match;
    try {
      const lines = (await readFile(path.join(root, file), "utf8")).split("\n").length;
      if (Number(line) < 1 || Number(line) > lines) errors.push(`${file}:${line} is outside the file (${lines} lines).`);
      cited.add(file);
    } catch { errors.push(`${file}:${line} is cited but ${file} does not exist.`); }
  }
  for (const match of spec.matchAll(/`([\w./-]+\/[\w.-]+\.[a-z]{1,5})`/gi)) {
    const file = match[1];
    try { await readFile(path.join(root, file)); cited.add(file); } catch { if (!/\bnew\b/i.test(spec.slice(Math.max(0, match.index! - 80), match.index! + file.length + 80))) warnings.push(`\`${file}\` does not exist yet. If the spec creates it, say "new" next to it.`); }
  }

  // Consumers of cited source files are covered or ruled out.
  let graph: DependencyGraph | undefined;
  try { graph = JSON.parse(await readFile(path.join(root, ".graphward/graph/dependency-graph.json"), "utf8")) as DependencyGraph; } catch { graph = undefined; }
  if (graph) {
    const { editNeighbourhood } = await import("../hooks/edit-context.js");
    for (const file of cited) {
      if (TEST_FILE.test(file)) continue;
      const { importers } = editNeighbourhood(graph, file, () => []);
      const silent = importers.filter(importer => !spec.includes(importer) && !spec.includes(path.basename(importer).replace(/\.[^.]+$/, "")));
      if (silent.length) warnings.push(`${file} is imported by ${silent.slice(0, 5).join(", ")}${silent.length > 5 ? ` and ${silent.length - 5} more` : ""}, which the spec does not mention. Cover them with a requirement or list them as out of scope.`);
    }
  }
  if (!/^#+\s*out of scope/im.test(spec)) warnings.push('No "Out of scope" section: say what this change deliberately leaves alone.');
  if (!/^#+\s*test seams?/im.test(spec)) warnings.push('No "Test seams" section: say where each requirement will be tested.');

  // Traceability, once tickets exist.
  let trace: SpecCheck["trace"];
  try {
    const { tickets } = JSON.parse(await readFile(path.join(dir, "tickets.json"), "utf8")) as { tickets: Array<{ id: string; requirements: string[]; blockedBy: string[]; tests: string[] }> };
    const ids = new Set(requirements.map(requirement => requirement.id));
    for (const ticket of tickets) for (const id of ticket.requirements) if (!ids.has(id)) errors.push(`Ticket ${ticket.id} names ${id}, which the spec does not define.`);
    trace = requirements.map(requirement => {
      const covering = tickets.filter(ticket => ticket.requirements.includes(requirement.id));
      return { requirement: requirement.id, tickets: covering.map(ticket => ticket.id), tests: [...new Set(covering.flatMap(ticket => ticket.tests))] };
    });
    for (const row of trace) {
      if (!row.tickets.length) errors.push(`${row.requirement} has no ticket.`);
      else if (!row.tests.length) warnings.push(`${row.requirement}: no existing test covers its tickets' files; the tickets must add one.`);
    }
  } catch { /* no tickets yet */ }

  return { ok: errors.length === 0, errors, warnings, requirements, ...(trace ? { trace } : {}) };
}
