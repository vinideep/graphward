import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DependencyGraph } from "../graph/schema.js";
import type { CandidateQuestion, Evidence } from "./session.js";

/**
 * Questions only the code graph can raise (Phase 2 of docs/plans/2026-12-specs-and-clarification.md).
 * Generic interview skills ask about scope and edge cases; they cannot see that the code being
 * changed has eight importers, no covering test, or two different things called `Order`. Given the
 * files retrieval finds for a request, this returns:
 *
 *  - facts the agent can record straight away (who imports the code, which tests cover it), with
 *    evidence, so neither is ever asked;
 *  - suggested decisions with evidence and a recommended answer: blast radius (may callers see a
 *    change?), untested code (add tests or accept the risk?) and glossary conflicts (which `X`?).
 *
 * Suggestions are not added to the session: the agent adds the ones that apply with action "add".
 */

const GRAPH = ".graphward/graph/dependency-graph.json";
const TEST_FILE = /(?:\.test\.|\.spec\.|(?:^|\/)(?:tests?|__tests__)\/)/;
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|cs|php|swift)$/;
const MAX_FILES = 3;
const STOP_WORDS = new Set(["that", "this", "with", "from", "into", "when", "what", "have", "make", "like", "want", "need", "should", "would", "could", "added", "show", "command", "file", "files", "code", "more", "some", "them", "they", "their", "there", "which", "about", "mistake", "past"]);

export interface RepoFact { question: string; answer: string; evidence: Evidence[] }
export interface FileNeighbourhood { path: string; importers: string[]; tests: string[] }
export interface Grounding { files: FileNeighbourhood[]; facts: RepoFact[]; suggested: CandidateQuestion[] }

async function loadGraph(root: string): Promise<DependencyGraph | undefined> {
  try { return JSON.parse(await readFile(path.join(root, GRAPH), "utf8")) as DependencyGraph; } catch { return undefined; }
}

const list = (items: string[], max = 5) => `${items.slice(0, max).join(", ")}${items.length > max ? ` and ${items.length - max} more` : ""}`;

export async function groundRequest(root: string, request: string, candidatePaths: string[]): Promise<Grounding> {
  const graph = await loadGraph(root);
  const result: Grounding = { files: [], facts: [], suggested: [] };
  if (!graph) return result;
  const { editNeighbourhood } = await import("../hooks/edit-context.js");
  const { selectAffectedTests } = await import("../verify/impact.js");
  const files = [...new Set(candidatePaths.map(file => file.replace(/\\/g, "/")))].filter(file => SOURCE_FILE.test(file) && !TEST_FILE.test(file)).slice(0, MAX_FILES);
  for (const file of files) {
    const { importers, tests } = editNeighbourhood(graph, file, rel => selectAffectedTests([rel], graph, { maxDepth: 2 }).tests.filter(test => test !== rel));
    result.files.push({ path: file, importers, tests });
    result.facts.push({
      question: `Which modules import ${file}, and which tests cover it?`,
      answer: `${importers.length ? `Imported by ${list(importers)}` : "No other module imports it"}; ${tests.length ? `covered by ${list(tests)}` : "no test covers it"}.`,
      evidence: [{ path: file, note: "dependency graph" }, ...tests.slice(0, 2).map(test => ({ path: test }))],
    });
    if (importers.length) {
      result.suggested.push({
        category: "interfaces", kind: "decision",
        question: `May code that uses ${file} see a change in behaviour?`,
        why: `${importers.length} module(s) import it: ${list(importers)}.`,
        options: ["No: existing callers keep today's behaviour", "Yes: update the callers to match", "Only additions: new behaviour, nothing existing changes"],
        recommended: 0,
        evidence: importers.slice(0, 2).map(importer => ({ path: importer, note: `imports ${file}` })),
      });
    }
    if (!tests.length) {
      result.suggested.push({
        category: "done", kind: "decision",
        question: `No test covers ${file}. Should the change add tests there?`,
        why: "Without one, nothing checks this behaviour later.",
        options: ["Add tests for the new behaviour", "Accept the risk: no new tests"],
        recommended: 0,
        evidence: [{ path: file, note: "no covering test in the dependency graph" }],
      });
    }
  }
  result.suggested.push(...glossaryConflicts(graph, request));
  result.suggested.push(...await contractQuestions(root, request, files));
  return result;
}

const SURFACE = /\b(?:command|subcommand|cli|flag|option|endpoint|route|api)\b|`[a-z][\w-]*(?: [\w-]+){1,3}`|(?:^|\s)--[a-z][\w-]+/i;
const REMOVAL = /\b(?:remove|delete|drop|purge|archive|prune|undo)\b/i;
const LISTING = /\b(?:list|history|log|show|recent|report|audit)\b/i;

/** First line in the candidate files that matches, as evidence for a convention the code already has. */
async function firstMatch(root: string, files: string[], pattern: RegExp): Promise<Evidence | undefined> {
  for (const file of files) {
    let text: string;
    try { text = await readFile(path.join(root, file), "utf8"); } catch { continue; }
    const index = text.split("\n").findIndex(line => pattern.test(line));
    if (index >= 0) return { path: file, line: index + 1, note: text.split("\n")[index].trim().slice(0, 80) };
  }
  return undefined;
}

/**
 * Contracts a request for a new command or endpoint leaves open, which scripts and tests depend on
 * and which an agent otherwise guesses: the exact output (and --json shape), exit codes for bad
 * input, whether removed IDs come back, all-or-nothing for several items, and ordering and limits
 * for lists. Where the touched code already has a convention, it is cited as evidence.
 */
export async function contractQuestions(root: string, request: string, files: string[], options: { always?: boolean } = {}): Promise<CandidateQuestion[]> {
  if (!options.always && !SURFACE.test(request)) return [];
  const questions: CandidateQuestion[] = [];
  const json = await firstMatch(root, files, /--json|\bjson\b.*(?:flag|option)|JSON\.stringify/);
  questions.push({
    category: "interfaces", kind: "decision",
    question: "What exactly does it print on success, and what does --json return?",
    why: "Scripts and tests depend on the exact text and JSON shape; an unstated format gets guessed.",
    options: ["One line per item (e.g. \"Removed X\"), and --json prints one object whose keys the spec names", "Human-readable text only, no --json", "JSON only"],
    recommended: 0,
    evidence: json ? [json] : [],
  });
  const usage = await firstMatch(root, files, /exit(?:Code)?\s*[=(]\s*2\b|process\.exit\(2\)|usage/i);
  questions.push({
    category: "failure", kind: "decision",
    question: "What happens on bad input: a missing argument, or a name or ID that does not exist?",
    why: "Exit codes and messages are part of the interface.",
    options: ["Missing argument: usage and exit 2; unknown name or ID: a message naming it and exit 1", "Exit 1 with a message for both", "Print a warning and exit 0"],
    recommended: 0,
    evidence: usage ? [usage] : [],
  });
  if (REMOVAL.test(request)) {
    questions.push({
      category: "data", kind: "decision",
      question: "After an item is removed, may its ID be given to a new item later?",
      why: "Reused IDs make old references (logs, links, commits) point at the wrong item.",
      options: ["Never: new IDs keep counting up from the highest ever used", "Yes: a freed ID can be reused"],
      recommended: 0,
    });
    questions.push({
      category: "failure", kind: "decision",
      question: "When several items are given and one cannot be removed (unknown, or not allowed), what happens to the others?",
      why: "Partial changes are hard to undo.",
      options: ["Nothing is removed (all or nothing), and the problem items are named", "The others are removed and the failures are reported"],
      recommended: 0,
    });
  }
  if (LISTING.test(request)) {
    questions.push({
      category: "behaviour", kind: "decision",
      question: "In what order, and how many entries by default?",
      why: "Order and limits decide what a user sees first and what tests assert.",
      options: ["Newest first, a default limit with a --limit flag", "Oldest first, everything", "Newest first, everything"],
      recommended: 0,
    });
  }
  return questions;
}

/** A word in the request that names two or more different exported symbols ("Order" the model and "Order" the UI type). */
function glossaryConflicts(graph: DependencyGraph, request: string): CandidateQuestion[] {
  const terms = new Set<string>();
  for (const raw of request.match(/`[^`]+`|[A-Za-z][A-Za-z0-9_]{3,}/g) ?? []) {
    for (const word of raw.replace(/`/g, "").split(/[^A-Za-z0-9_]+/)) {
      const lower = word.toLowerCase();
      if (lower.length >= 4 && !STOP_WORDS.has(lower)) terms.add(lower);
    }
  }
  const bySymbol = new Map<string, Array<{ name: string; file: string; line?: number; kind?: string }>>();
  for (const node of graph.nodes) {
    if (node.kind !== "symbol" || node.metadata?.exported !== true) continue;
    const file = String(node.metadata.sourcePath ?? node.path ?? "");
    if (!file || TEST_FILE.test(file)) continue;
    const lower = node.label.toLowerCase();
    for (const term of terms) {
      if (lower !== term && lower !== term.replace(/s$/, "") && `${lower}s` !== term) continue;
      const entries = bySymbol.get(term) ?? [];
      if (!entries.some(entry => entry.file === file)) entries.push({ name: node.label, file, line: node.metadata.line as number | undefined, kind: node.metadata.symbolKind as string | undefined });
      bySymbol.set(term, entries);
    }
  }
  const questions: CandidateQuestion[] = [];
  for (const [term, entries] of bySymbol) {
    if (entries.length < 2) continue;
    const shown = entries.slice(0, 3);
    questions.push({
      category: "terminology", kind: "decision",
      question: `"${term}" names ${entries.length} different things in the code. Which one does this request mean?`,
      why: "Building on the wrong one is a silent misunderstanding.",
      options: [...shown.map(entry => `${entry.name} in ${entry.file}${entry.kind ? ` (${entry.kind})` : ""}`), "Something new"].slice(0, 4),
      evidence: shown.slice(0, 2).map(entry => ({ path: entry.file, line: entry.line })),
    });
  }
  return questions.slice(0, 2);
}
