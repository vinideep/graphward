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
  return result;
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
