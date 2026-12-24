import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DependencyGraph } from "../graph/schema.js";
import type { CandidateQuestion, Evidence } from "./session.js";
import { asksForUnstatedMessage } from "../aidlc/triage.js";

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
      // Both used to be questions. Users always gave the same answer (2026-12-23: 0 of 8 told the agent
      // anything), so the usual choice is stated instead.
      answer: `${importers.length ? `Imported by ${list(importers)}: they keep today's behaviour unless the request changes it` : "No other module imports it"}; ${tests.length ? `covered by ${list(tests)}` : "no test covers it, so add tests with the change"}.`,
      evidence: [{ path: file, note: "dependency graph" }, ...tests.slice(0, 2).map(test => ({ path: test }))],
    });
  }
  result.suggested.push(...glossaryConflicts(graph, request));
  result.suggested.push(...await contractQuestions(root, request, files));
  return result;
}

const SURFACE = /\b(?:command|subcommand|cli|flag|option|endpoint|route|api)\b|`[a-z][\w-]*(?: [\w-]+){1,3}`|(?:^|\s)--[a-z][\w-]+/i;
const REMOVAL = /\b(?:remove|delete|purge|archive|prune|undo)\b|(?<!\bdrag(?:ging)?[\s-]*(?:and|&|'?n'?)?[\s-]*)\bdrop\b(?![\s-]?(?:down|zone|shadow|target|area|cap)s?\b)/i;
const LISTING = /\b(?:list|history|show|recent|report|audit)\b|\blog\b(?![\s-]?(?:in|out|on|off|into)\b)/i;
/** On a screen or in an endpoint, "show" and "log" say nothing about how many: only a noun for many does. */
const MANY = /\b(?:lists?|listing|history|recent|feed|timeline|leaderboard|search results|(?:audit|activity|change|event|error|access) logs?)\b/i;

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
  const { requestSurface } = await import("./surface.js");
  const surface = await requestSurface(root, request, files);
  if (surface === "command") return commandQuestions(root, request, files, options);
  // The shared questions below were written for commands; the ones that speak of them do not fit here.
  const shared = [...asksForUnstatedMessage(request) ? await messageQuestions(root, request, files) : [], ...await behaviourQuestions(root, request, files, { message: asksForUnstatedMessage(request) })]
    .filter(question => !COMMAND_WORDS.test([question.question, ...question.options ?? []].join("\n")));
  if (asksForUnstatedMessage(request) || (!options.always && !SURFACE.test(request))) return shared.slice(0, 5);
  return [...surfaceQuestions(surface, request), ...shared].slice(0, 6);
}

const COMMAND_WORDS = /\bcommands?\b|\bexit\b|\bstd(?:err|out)\b|\bflags?\b|--[a-z]/i;

/** What a request for a new screen, endpoint or function leaves open, and an agent otherwise guesses. */
function surfaceQuestions(surface: "service" | "screen" | "library", request: string): CandidateQuestion[] {
  const ask = (category: CandidateQuestion["category"], question: string, why: string, options: string[]): CandidateQuestion => ({ category, kind: "decision", question, why, options, recommended: 0 });
  const questions: CandidateQuestion[] = [];
  if (surface === "screen") {
    questions.push(
      ask("scope", "Where does it appear, and who can see or use it?", "The same element or data is often shown in more than one place.", ["Only in the place the request names, for every user", "Everywhere the same thing is shown", "Only for some users or roles (please say which)"]),
      ask("behaviour", "What does the user see while it is working, when there is nothing to show, and when it fails?", "These states are part of the feature and get guessed when nobody names them.", ["A loading state, an empty state and an error message, in the style of the existing screens", "Only the working state for now", "Something else (please describe it)"]),
    );
    if (REMEMBERED.test(request)) questions.push(ask("data", "Is the choice remembered, and where?", "It decides whether the choice survives a reload and follows the user to another device.", ["On this device", "With the user's account", "Not at all: it resets on reload"]));
    if (REMOVAL.test(request)) questions.push(ask("failure", "Does it ask first, and can it be undone?", "A wrong click must not lose data by surprise.", ["It asks first, then deletes for good", "It deletes at once and offers an undo", "It moves the item to an archive"]));
  } else if (surface === "service") {
    questions.push(
      ask("interfaces", "What does a successful response contain, and with which status code?", "Clients depend on the exact shape.", ["The created or changed item, in the shape of the existing responses", "Only an ID or a status", "No content (204)"]),
      ask("failure", "What happens on bad input, an unknown ID, and a caller who is not allowed?", "Clients tell these apart by status code and error shape.", ["400 or 422, 404, and 401 or 403, in the existing error shape", "One general error for all of them", "Something else (please list it)"]),
      ask("scope", "Who may call it?", "Access is easy to leave open by accident.", ["The same callers as the neighbouring endpoints", "Any signed-in user", "Anyone"]),
    );
    if (REPEATED.test(request)) questions.push(ask("behaviour", "What happens when the same request arrives twice?", "Clients retry after a timeout.", ["The second changes nothing and gets the same result", "The second is refused with a clear message", "Both take effect"]));
    if (REMOVAL.test(request)) questions.push(ask("data", "Is it deleted for good, or only marked as deleted?", "Other records may still point at it.", ["Marked and hidden, so it can be restored", "Deleted for good, with what depends on it", "Refused while something depends on it"]));
  } else {
    questions.push(
      ask("interfaces", "What does it return, and in what shape?", "Callers and tests depend on it.", ["The same kind of value as the neighbouring functions", "Something else (please describe it)"]),
      ask("failure", "What happens on bad input, or when nothing is found?", "Callers have to know which cases to handle.", ["It fails the way the neighbouring functions do", "It returns an empty value", "It throws or raises with a message that names the problem"]),
    );
  }
  if (MANY.test(request)) questions.push(ask("behaviour", "In what order, and how many at a time?", "Order and limits decide what a user sees first and what tests assert.", ["Newest first, a page at a time", "Newest first, everything", "Another order (please say which)"]));
  return questions;
}
const REMEMBERED = /\b(?:dark mode|theme|settings?|preferences?|toggle|switch|language|remember|filter|sort(?:ing)?|collapse)\b/i;
const REPEATED = /\b(?:create|cancel|pay|charge|refund|send|submit|book|import|check ?out)\b|\b(?:place|repeat|re-?order) (?:an? |the |their |new )?orders?\b|\b(?:make|take|process|collect|accept) (?:an? |the )?(?:payments?|bookings?|reservations?)\b/i;

async function commandQuestions(root: string, request: string, files: string[], options: { always?: boolean }): Promise<CandidateQuestion[]> {
  // Messages, settings and edits to existing records have their own triggers; a request about them
  // need not name a command.
  if (!options.always && !SURFACE.test(request)) return behaviourQuestions(root, request, files);
  // A request for a different message changes no success output and adds no arguments. An agent handed
  // the questions below for one ("what does --json return?") saw they did not fit and asked nothing.
  if (asksForUnstatedMessage(request)) return [...await messageQuestions(root, request, files), ...await behaviourQuestions(root, request, files, { message: true })].slice(0, 5);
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
  // "Separate exit codes" without saying which: scripts branch on the numbers.
  if (/\b(?:exit|return|status) (?:codes|statuses)\b/i.test(request) && (request.match(/\b(?:exits?|codes?|status)\s+(?:with\s+|code\s+)?\d/gi) ?? []).length < 2) {
    questions.unshift({
      category: "interfaces", kind: "decision",
      question: "Which exit code stands for which outcome, and what counts as each outcome?",
      why: "Scripts branch on the numbers; the request asks for several codes and does not list them.",
      options: ["0 success, 1 the checked thing failed, 2 wrong usage, 3 no result could be produced", "0 success, 1 any failure, 2 wrong usage", "Another list (please write it out)"],
      recommended: 0,
      evidence: usage ? [usage] : [],
    });
  }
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
  questions.push(...await proposedValueClashes(root, request, files));
  questions.push(...await behaviourQuestions(root, request, files));
  return questions;
}

/**
 * What a request for a different message leaves open ("print a clear error instead"): its exact text,
 * the commands it covers, where it goes, and the neighbouring cases that should read the same way.
 */
async function messageQuestions(root: string, request: string, files: string[]): Promise<CandidateQuestion[]> {
  const example = await firstUse(root, await projectSources(root, files), EMITS_REFUSAL);
  const named = [...new Set([...request.matchAll(/`([a-z][\w-]*(?: [a-z][\w-]*)+)[^`]*`/g)].map(match => match[1]))];
  return [{
    category: "behaviour", kind: "decision",
    question: "What is the exact text of the new message?",
    why: `Users and scripts read it word for word, and the request does not give it.${example ? ` Existing messages look like ${example.path}:${example.line}: ${example.note}` : ""}`,
    options: ["One line that says what is wrong and names the file or value, as the user typed it", "The same, plus the exact place of the problem (line, column or field)", "The same, plus what to do about it"],
    recommended: 0,
    evidence: example ? [example] : [],
  }, {
    category: "scope", kind: "decision",
    question: "Which commands should print it?",
    why: `${named.length ? `The request names ${named.map(name => `\`${name}\``).join(" and ")}; o` : "O"}ther commands can meet the same problem and would keep the old output.`,
    options: ["Every command that can meet this problem", "Only the ones the request names"],
    recommended: 0,
  }, {
    category: "failure", kind: "decision",
    question: "Where does it go, what is the exit status, and may the command have changed anything on disk by then?",
    why: "CI reads the stream and the status, and a command that fails halfway can leave files behind.",
    options: ["On stderr, exit 1, and nothing is created or changed", "On stderr, with today's exit status", "On stdout, exit 0"],
    recommended: 0,
  }, {
    category: "failure", kind: "decision",
    question: "Which similar problems should read the same way (wrong kind of file, no permission, empty)?",
    why: "They usually fail in the same place, with the same raw output.",
    options: ["The closest ones too, each with its own wording", "Only the problem the request describes"],
    recommended: 0,
  }];
}

const WARNING = /\b(?:warn(?:s|ed|ing|ings)?|notif(?:y|ies|ication)|feedback|complain\w*|alert)\b/i;
const REFUSAL = /\b(?:refus\w*|reject\w*|disallow\w*|forbid\w*|den(?:y|ied)|(?:should|must|would) (?:fail|error|stop|abort))\b/i;
// A setting named as such: "…in the config … default/value", "a default format", and (TKT-036) the forms
// that name only the place: "an option in the config", "a config key", "make it configurable", "in my rc file".
const SETTING = /\b(?:config(?:uration)?|settings?|preferences?)\b[^.?!]{0,120}\b(?:default|set|specify|choose|pick|key|value)\b|\bdefault (?:\w+ ){0,2}(?:format|value|mode|behaviou?r|output)\b|\b(?:option|setting|key|entry|field|flag|value) (?:in|to|for|inside) (?:the |my |your |our |a |its )?(?:config(?:uration)?|settings|preferences|\.?\w*rc)(?: file)?\b|\bconfig(?:uration)?(?: file)? (?:option|setting|key|entry|field)s?\b|\bconfigurable\b/i;
const EDIT_EXISTING = /\b(?:edit\w*|overwrit\w*|clobber\w*|in place|amend\w*|modif(?:y|ies|ied|ying))\b|\b(?:fix|change|correct|update)(?:s|es|ed|ing)? (?:a |the |its |their )?(?:typo|statement|title|name|text|description|message|label)\b|\balready (?:exists?|present|there|recorded|added)\b/i;
/** Fields that say whether a record was checked; editing the record usually makes them stale. */
const CHECK_FIELD = /^(?:confidence|status|state|verified\w*|checked\w*|reviewed\w*|approved\w*|validated\w*|valid)$/i;
const ID_FIELD = /^(?:id|uuid|key|slug|number)$/i;
/** A line that emits a warning or notice with literal text, and one that refuses with literal text. */
const EMITS_WARNING = /(?:console\.(?:warn|error)|stderr\.write|\blog(?:ger)?\.warn|warnings\.warn|eprintln!|log\.Print\w*)\s*\(\s*(?:[`'"]|f["'])/;
const EMITS_REFUSAL = /(?:throw new \w*Error|raise \w+(?:Error|Exception)|console\.error|stderr\.write|errors\.New|fmt\.Errorf|bail!|anyhow!)\s*\(\s*(?:[`'"]|f["'])/;
const VALIDATES_CHOICE = /must be one of|expected one of|allowed (?:values|choices)|(?:invalid|unknown|unsupported) (?:value|setting|option|format|mode)|is not (?:one of|a valid)/i;

/**
 * Source modules to scan for the code's conventions: the touched files, then modules under the same
 * top folder (the product's `src/`, not a benchmark script beside it), then the rest of the graph.
 */
async function projectSources(root: string, files: string[]): Promise<string[]> {
  const graph = await loadGraph(root);
  const all = (graph?.nodes ?? []).filter(node => node.kind === "module" && typeof node.path === "string").map(node => (node.path as string).replace(/\\/g, "/"));
  const tops = new Set(files.map(file => file.replace(/\\/g, "/").split("/")[0]).filter(top => top && !/\./.test(top)));
  const near = all.filter(file => tops.has(file.split("/")[0]));
  return [...new Set([...files, ...near, ...all])].filter(file => SOURCE_FILE.test(file) && !TEST_FILE.test(file)).slice(0, MAX_SCAN);
}

/** Where an emitting line sends its text, read from the line itself. */
function streamOf(line: string): string {
  if (/stderr|console\.(?:warn|error)|eprintln|warnings\.warn|log(?:ger)?\.warn/.test(line)) return "stderr";
  if (/stdout|console\.log|println!|print\(/.test(line)) return "stdout";
  return "the same place";
}

/**
 * Decisions about behaviour that the request states loosely and the code already has conventions for:
 * what a warning or refusal must say and where it goes, which commands show it, what an invalid
 * setting does, and what an edited record keeps. In the 2026-12 spec benchmark these were the
 * requirements no arm asked about (s7: the warning's line number and which commands show it; s9: an
 * invalid format value), while a plain agent told to ask first matched GraphWard's other questions.
 * Each question cites what the code does today, which is what an agent without the graph lacks.
 */
export async function behaviourQuestions(root: string, request: string, files: string[] = [], known: { message?: boolean } = {}): Promise<CandidateQuestion[]> {
  const warning = !known.message && WARNING.test(request), refusal = !known.message && REFUSAL.test(request), setting = SETTING.test(request), editing = EDIT_EXISTING.test(request);
  if (!warning && !refusal && !setting && !editing) return [];
  const sources = await projectSources(root, files);
  const questions: CandidateQuestion[] = [];
  if (warning || refusal) {
    const example = await firstUse(root, sources, warning ? EMITS_WARNING : EMITS_REFUSAL);
    const stream = example ? streamOf(example.note ?? "") : "stderr";
    const seen = example ? ` Existing ${warning ? "messages" : "refusals"} look like ${example.path}:${example.line}: ${example.note}` : "";
    questions.push(warning ? {
      category: "behaviour", kind: "decision",
      question: "What must the warning say, and where does it go?",
      why: `Users and tests rely on exactly what a message names.${seen}`,
      options: [`Name the item it is about and where it is (file and line number), on ${stream} like the existing messages`, `Name the item only, on ${stream}`, "A general notice with no details"],
      recommended: 0,
      evidence: example ? [example] : [],
    } : {
      category: "failure", kind: "decision",
      question: "When it refuses, what must the message say?",
      why: `The message is how the user learns what to do next.${seen}`,
      options: ["Name the conflicting item (its ID or name) and the flag or command that overrides it; exit 1", "Name the item only; exit 1", "A general error; exit 1"],
      recommended: 0,
      evidence: example ? [example] : [],
    });
  }
  if (warning) {
    const shared = await mostImported(root, files);
    questions.push({
      category: "scope", kind: "decision",
      question: "Which commands should show the warning?",
      why: shared ? `${shared.path} is imported by ${shared.importers.length} modules (${list(shared.importers, 3)}), so the warning could appear in all of them.` : "A warning shown in one command only is easy to miss; shown everywhere, it can be noisy.",
      options: [shared ? `Every command that loads it (everything that imports ${shared.path})` : "Every command that loads the affected file", "Only a check command (for example doctor or status)", "Only when the user asks for it with a flag"],
      recommended: 0,
      evidence: shared ? [{ path: shared.path, note: `imported by ${shared.importers.length} modules` }] : [],
    });
  }
  if (setting) {
    const validation = await firstUse(root, sources, VALIDATES_CHOICE);
    questions.push({
      category: "failure", kind: "decision",
      question: "What happens when the setting has a value it does not accept?",
      why: `An invalid value either stops the command or is quietly replaced; scripts depend on which.${validation ? ` The code already checks a value like this at ${validation.path}:${validation.line}: ${validation.note}` : ""}`,
      options: ["An error that names the setting and lists the allowed values; exit 1", "A warning on stderr, then the default is used", "Ignored: the default is used silently"],
      recommended: 0,
      evidence: validation ? [validation] : [],
    });
    const flag = request.match(/(?:^|[\s`(])(--[a-z][\w-]+)/i)?.[1];
    if (flag) {
      const readers = await filesUsing(root, sources, new RegExp(`["'\`]${flag.replace(/-/g, "\\-")}(?:[="'\`\\s]|$)`));
      if (readers.length > 1) questions.push({
        category: "scope", kind: "decision",
        question: `Which commands should the setting apply to? ${readers.length} files read ${flag} today.`,
        why: `A default that covers only some of the commands with ${flag} surprises users of the others.`,
        options: [`Every command that has ${flag}`, "Only the commands the request names", "Only one command, to start with"],
        recommended: 0,
        evidence: readers.slice(0, 2).map(file => ({ path: file, note: `reads ${flag}` })),
      });
    }
  }
  if (editing) {
    const record = await recordType(root, sources, request);
    if (record) {
      const id = record.fields.find(field => ID_FIELD.test(field)) ?? "identity";
      const check = record.fields.find(field => CHECK_FIELD.test(field));
      questions.push({
        category: "data", kind: "decision",
        question: `When an existing ${record.name} is changed, which of its fields stay as they are?`,
        why: `A ${record.name} has ${record.fields.join(", ")} (${record.path}:${record.line}). What stays decides what references, history and checks still point at.`,
        options: [
          ...(check ? [`It keeps its ${id} and every field the change does not name; ${check} is reset because the content changed`] : []),
          `It keeps its ${id} and every field the change does not name`,
          `It keeps its ${id}; every field the new input gives is replaced`,
          `It is replaced by a new ${record.name} with a new ${id}`,
        ],
        recommended: 0,
        evidence: [{ path: record.path, line: record.line, note: `${record.name}: ${record.fields.join(", ")}` }],
      });
    }
  }
  return questions.slice(0, 3);
}

/** The touched module most other modules import, when at least three do. */
async function mostImported(root: string, files: string[]): Promise<{ path: string; importers: string[] } | undefined> {
  const graph = await loadGraph(root);
  if (!graph || !files.length) return undefined;
  const { editNeighbourhood } = await import("../hooks/edit-context.js");
  let best: { path: string; importers: string[] } | undefined;
  for (const file of files.filter(file => SOURCE_FILE.test(file) && !TEST_FILE.test(file)).slice(0, 8)) {
    const { importers } = editNeighbourhood(graph, file, () => []);
    if (importers.length >= 3 && (!best || importers.length > best.importers.length)) best = { path: file, importers };
  }
  return best;
}

/** Files with at least one line matching the pattern. */
async function filesUsing(root: string, files: string[], pattern: RegExp): Promise<string[]> {
  const found: string[] = [];
  for (const file of files) {
    try { if (pattern.test(await readFile(path.join(root, file), "utf8"))) found.push(file); } catch { /* unreadable */ }
  }
  return found;
}

/**
 * The record type a request is about: a word in the request ("claims", "Order") that names an
 * interface, type, class or struct in the code, with its field names.
 */
async function recordType(root: string, files: string[], request: string): Promise<{ name: string; path: string; line: number; fields: string[] } | undefined> {
  const words = [...new Set((request.match(/[A-Za-z][A-Za-z0-9]{3,}/g) ?? []).map(word => word.replace(/(?:ies)$/, "y").replace(/(?<=[^s])s$/, "").toLowerCase()).filter(word => !STOP_WORDS.has(word)))];
  if (!words.length) return undefined;
  const declaration = new RegExp(`^\\s*(?:export\\s+)?(?:interface|type|class|struct|data class)\\s+(${words.map(word => `${word[0]}${word.slice(1)}`).join("|")})\\b`, "i");
  for (const file of files) {
    let lines: string[];
    try { lines = (await readFile(path.join(root, file), "utf8")).split("\n"); } catch { continue; }
    for (let index = 0; index < lines.length; index++) {
      const match = declaration.exec(lines[index]);
      if (!match || match[1][0] !== match[1][0].toUpperCase()) continue;
      const fields: string[] = [];
      // Multi-line declarations only: one field per line until the closing brace.
      for (let next = index + 1; next < Math.min(lines.length, index + 40); next++) {
        const line = lines[next];
        if (/^\s*[})]/.test(line)) break;
        const field = /^\s*(?:readonly\s+|public\s+|private\s+)?([a-z_][\w]*)\??\s*[:=]/i.exec(line);
        if (field && !fields.includes(field[1]) && !/^(?:export|interface|type|class|return|const|let|var)$/.test(field[1])) fields.push(field[1]);
      }
      if (fields.length >= 2) return { name: match[1], path: file, line: index + 1, fields: fields.slice(0, 10) };
    }
  }
  return undefined;
}

const MAX_SCAN = 800;

/**
 * Values the request proposes that the code already uses for something else. A request that says
 * "return exit code 2 when nothing could be verified" reads as settled, yet if 2 already means
 * "usage error" scripts can no longer tell the two apart (s11 in the spec benchmark: the agent
 * took the proposed 2 and failed). Exit codes 0 and 1 mean success and failure everywhere, so only
 * codes from 2 up are checked; a proposed `--flag` is checked against flags the code already reads.
 */
export async function proposedValueClashes(root: string, request: string, files: string[] = []): Promise<CandidateQuestion[]> {
  const codes = new Set<number>();
  for (const match of request.matchAll(/\b(?:exit(?:s|ing)?(?:\s+with)?(?:\s+(?:an?|the))?(?:\s+(?:code|status))?|(?:return|use)s?(?:\s+(?:an?|the))?\s+(?:exit\s+)?(?:code|status))\s+(\d{1,3})\b/gi)) {
    const code = Number(match[1]);
    if (code >= 2 && code < 256) codes.add(code);
  }
  const flags = new Set((request.match(/(?:^|[\s`(])(--[a-z][\w-]+)/gi) ?? []).map(flag => flag.replace(/^[\s`(]/, "")));
  if (!codes.size && !flags.size) return [];
  const graph = await loadGraph(root);
  const sources = [...new Set([...files, ...(graph?.nodes ?? []).filter(node => node.kind === "module" && typeof node.path === "string").map(node => node.path as string)])]
    .filter(file => SOURCE_FILE.test(file) && !TEST_FILE.test(file)).slice(0, MAX_SCAN);
  const questions: CandidateQuestion[] = [];
  for (const code of codes) {
    const pattern = new RegExp(`(?:exit(?:Code)?\\s*(?:=|\\()\\s*${code}\\b|\\bEXIT_\\w+\\s*[=:]\\s*${code}\\b|sys\\.exit\\(${code}\\)|os\\.Exit\\(${code}\\))`);
    const hit = await firstUse(root, sources, pattern);
    if (!hit) continue;
    questions.push({
      category: "failure", kind: "decision",
      question: `The request proposes exit code ${code}, but the code already exits with ${code} (${hit.path}:${hit.line}: ${hit.note}). Which code should the new case use?`,
      why: `Scripts tell outcomes apart by exit code; if ${code} keeps its current meaning too, they cannot.`,
      options: [`A code nothing else uses yet, documented next to the existing ones`, `${code}: it means the same thing as the existing use`],
      recommended: 0,
      evidence: [hit],
    });
  }
  for (const flag of flags) {
    const escaped = flag.replace(/[-]/g, "\\-");
    // Only in the code the request touches: --json and the like exist on many commands.
    const hit = await firstUse(root, files, new RegExp(`["'\`]${escaped}(?:[="'\`\\s]|$)`));
    if (!hit) continue;
    questions.push({
      category: "interfaces", kind: "decision",
      question: `The request names ${flag}, which the code already reads (${hit.path}:${hit.line}). Should the change extend that flag or use a new name?`,
      why: "Giving an existing flag a second meaning changes what current users get.",
      options: [`Extend ${flag}: the new behaviour fits what it already means`, "Use a new flag name"],
      recommended: 0,
      evidence: [hit],
    });
  }
  return questions.slice(0, 2);
}

/** First line matching the pattern, with the line before it when that says what the code means. */
async function firstUse(root: string, files: string[], pattern: RegExp): Promise<Evidence | undefined> {
  for (const file of files) {
    let text: string;
    try { text = await readFile(path.join(root, file), "utf8"); } catch { continue; }
    const lines = text.split("\n");
    const index = lines.findIndex(line => pattern.test(line));
    if (index < 0) continue;
    const before = index > 0 ? lines[index - 1].trim() : "";
    const note = (/[a-z]{3,}/i.test(before) && !/^[{}]/.test(before) ? `${before} ` : "") + lines[index].trim();
    return { path: file, line: index + 1, note: note.slice(0, 120) };
  }
  return undefined;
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
