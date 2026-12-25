import { requestIntent } from "../routing/catalog.js";
import { classifyRequest } from "../context/orchestrator.js";
import { ASK_IN_CHAT } from "../spec/ask.js";

/**
 * Per-request triage (hooks.promptTriage = "auto"). Six benchmark rounds showed one fixed workflow
 * is wrong for every request: a plain agent already handles concrete fixes well (GraphWard must stay
 * out of the way), "where is X" questions gain from retrieval, features need the user's approval,
 * and a vague change request should be clarified before anyone edits. Triage picks the lane from
 * the user's own words, deterministically, so the agent gets one short instruction instead of the
 * whole workflow.
 *
 *  answer  - a question or investigation: retrieval pack only.
 *  direct  - a concrete bug fix or chore: just make it; scope and verification are automatic.
 *  clarify - a change request without a concrete target or outcome: ask before editing.
 *  confirm - a concrete feature/refactor: propose the scope and get it approved in the same turn.
 *  plan    - planning/design: no gate instructions.
 *  spec    - a new feature the prompt does not fully specify: run a grounded question session
 *            (spec_session) before editing. Fully specified features stay direct.
 */
export type TriageLane = "answer" | "direct" | "clarify" | "confirm" | "plan" | "spec";
export interface TriageQuestion { question: string; options: string[] }
export interface TriagePointer { path: string; line: number; signature: string }
export interface Triage {
  lane: TriageLane;
  kind?: "fix" | "chore" | "feature" | "refactor";
  anchors: string[];
  vague: string[];
  reasons: string[];
  questions: TriageQuestion[];
  /** A small, fully specified chore that names its file: retrieval adds nothing. */
  trivial: boolean;
  /** A statement triage could not read as a question, defect or request: the agent decides, with one conditional line. */
  unclear?: boolean;
  /**
   * A feature/refactor the user's prompt specifies completely (a concrete target, stated behaviour
   * or a rename's identifiers, no vague goal, no security/database/API/architecture domain). Under
   * hooks.taskGate = "auto-low-risk" its prompt approves a narrow, non-sensitive scope.
   */
  concrete?: boolean;
  /** hooks.taskGate = "auto": the prompt approves a scope of any size (sensitive files excepted). */
  approvesAnyScope?: boolean;
  /** hooks.taskGate = "off": no gate exists. */
  ungated?: boolean;
}

const ANCHORS: Array<[RegExp, string]> = [
  [/(?:^|[\s`'"(])(?:\.{0,2}\/)?[\w.-]+\/[\w./-]+\.\w{1,5}\b|\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|rb|json|ya?ml|md|toml|sql|css|html|sh)\b/, "file path"],
  [/`[^`]{2,}`/, "code span"],
  [/["“'][^"”']{3,}["”']/, "quoted text"],
  [/(?:^|\s)--[a-z][\w-]{2,}/, "CLI flag"],
  [/\b[a-z]+[A-Z][A-Za-z0-9]+\b|\b[a-z]+_[a-z0-9_]+\b|\b[A-Z][a-z]+[A-Z][A-Za-z]+\b/, "identifier"],
  [/\b(?:error|exception|traceback|crash(?:es|ed)?|exit(?:s|ed)? with|status code|reports?|throws?|returns? (?:the |a |an )?\w+)\b/i, "observed behaviour"],
  [/\b(?:should|must|instead of|expected|so that|exit with|exits with)\b/i, "expected behaviour"],
];
const TARGET_ANCHORS = new Set(["file path", "code span", "quoted text", "CLI flag", "identifier"]);
const VAGUE_TERMS = /\b(?:improve|improvements?|better|enhance|optimi[sz]e|clean(?:\s|-)?up|tidy(?: up)?|polish|modernize|nicer|cleaner|faster|slicker|rework|revamp|overhaul|sort out|fix (?:the |all |some )?(?:issues|problems|bugs|stuff|things)|make (?:it|this|things) work|do something|refactor (?:the )?(?:code|codebase|project|module|everything))\b/gi;
/** The grounded question loop, shared by the spec and clarify lanes. */
/** The request adds a new command, endpoint, page or similar surface, which carries many decisions of its own. */
const NEW_SURFACE = /\b(?:add|create|build|implement|introduce|ship)\s+(?:(?:a|an|the|new|some)\s+)*(?:`[^`]+`\s+|[\w.-]+\s+){0,3}?(?:command|subcommand|endpoint|route|page|screen|view|api|tool|integration|report|dashboard|export|import|workflow|service|feature)s?\b/i;
/** A request for a new capability: "add a way to…", "let me filter…", "make it possible to…", "…so I can…". */
const CAPABILITY = /\b(?:add|build|create|introduce|provide|give me)\s+(?:a\s+|an\s+|some\s+)?(?:new\s+)?(?:way|option|ability|means|mode|support)\b|\bmake it possible\b|^(?:let|allow) (?:me|us|users?|people)\b(?! know\b)|\bso (?:that )?(?:i|we|users?) can\b|\b(?:be able to|the ability to)\s+(?:specify|set|choose|configure|pick|turn|switch|see|get)\b/i;
const WISH_FOR_SURFACE = /(?:^|[.!?;:]\s+|,\s+(?:but|so|and)\s+)(?:(?:so|and|but|also),?\s+)?(?:i'?d like|i would like|i'?d love|i want|we want|we'?d like|it would (?:also |really )?be (?:nice|great|good|useful|helpful))\b/i;

/**
 * How much observable behaviour the request pins down: numbers, quoted values, conditions and
 * obligations. A new surface named with no such detail ("add a `gw config check` command that
 * tells me what's wrong") leaves its real decisions (inputs, output, errors, limits) to a guess.
 */
function behaviourDetail(text: string): number {
  // A quoted bare identifier ("hooks", "displayFormat") names something; it does not state output.
  const quoted = (text.match(/"[^"]{1,80}"|“[^”]{1,80}”/g) ?? []).filter(quote => !/^["“][A-Za-z_][\w.-]*["”]$/.test(quote)).length;
  const numbers = (text.replace(/`[^`]*`/g, " ").match(/\b\d+(?:\.\d+)?\b/g) ?? []).length;
  const conditions = (text.match(/\b(?:when|whenever|if|unless|otherwise|instead of|only)\b/gi) ?? []).length;
  const obligations = (text.match(/\b(?:must|shall|should|never|always)\b/gi) ?? []).length;
  return quoted + numbers + conditions + obligations;
}

/*
 * Signals read from how real requests are written (benchmark/triage: 264 GitHub issues and 36 probe
 * prompts). A request often names no verb at all: an issue-style title states a defect ("X panics on
 * Y"), asks for a capability as a noun phrase ("Option to…", "Support for…") or as a question ("Is it
 * possible to have…?"). requestIntent only knows leading verbs and wish phrases, so these signals
 * decide what such a prompt asks for. They are deliberately generic English, not phrases of one project.
 */

/** Asks how to do something, or whether today's behaviour is intended: an answer, not a change. */
const ASKS_HOW_OR_WHY = /\bhow (?:do|can|could|should|would) (?:i|we|one)\b|\blet (?:me|us) know\b|\b(?:want|like|need|nice|good|great|helpful|useful) to (?:know|understand|learn|find out|see why|hear)\b|\byour (?:opinion|thoughts|view)\b|\bany (?:docs|documentation|examples?|guidance|pointers)\b|\bis (?:this|that|it) (?:by design|intended|intentional|expected|a bug|normal)\b|\bam i (?:missing|doing)\b|\bwhat(?:'s| is) the (?:best|right|recommended) way\b/i;

/**
 * Asks for help or information in ways that also look like a request: "Is there a way to…?",
 * "This is a question about…", "Clarification on…", a sentence that starts with "why", "any sample
 * code", "can someone help", "suggestions are welcome", "if my understanding is right". These count
 * only without an explicit ask (EXPLICIT_ASK) or a strong defect, which win over them.
 */
const OPEN_QUESTION = new RegExp([
  /\bis there (?:a|an|any) (?:\w+ )?(?:way|option|setting|flag|config\w*|method|command|equivalent)\b/.source,
  /\b(?:this is|i have|quick|just) (?:a )?question\b|^question\b|\bquestions? (?:about|regarding|on|to)\b/.source,
  /^clarification\b|\bclarif(?:y|ication) (?:re|on|about|regarding|of)\b/.source,
  /(?:^|[.?!]\s+)why (?:is|are|does|do|did|isn'?t|aren'?t|doesn'?t|don'?t|its|it'?s|not)\b/.source,
  /\bany (?:sample|example) (?:code|projects?|repos?|setups?)\b|\b(?:can|could) (?:someone|anyone|you) (?:please )?(?:guide|help|explain|point)\b|\bplease help\b/.source,
  /\b(?:any )?(?:\w+ )?suggestions? (?:are|is) welcome\b|\bwhat (?:should|can) (?:i|we) do\b|\bwhat (?:i|we) should do\b|\bnot clear how\b/.source,
  /\bif my understanding is (?:right|correct)\b|\bis my understanding\b/.source,
].join("|"), "i");

/** Asks outright for a change; wins over OPEN_QUESTION ("Is there a way to…? If not, please add one"). */
const EXPLICIT_ASK = /\bfeature (?:request|suggestion)\b|\bplease (?:add|support|consider|allow|provide|implement)\b|\b(?:would|'d|will)(?: also| really)? be (?:so |very |really )?(?:nice|great|useful|helpful|handy)\b|\b(?:i|we)(?: would|'d) (?:love|like) (?:to (?:have|see)|it if|an?|support)\b/i;

/** A change asked for as a question: "Can we get…?", "Is it possible to have…?", "Could you add…?". */
const REQUEST_AS_QUESTION = /^(?:so,?\s+)?(?:can|could|would|will) (?:we|you|it|this|there be)\s+(?:please\s+)?(?:get|have|add|support|make|create|implement|provide|include|allow|let|offer|expose|show|be made)\b|^(?:is|would) it (?:be )?possible (?:to|for)\b|^(?:any chance|how about|what about) (?:of |to |adding |supporting |having )/i;

/**
 * A request for a capability that does not exist yet, in the forms issue titles and chat requests
 * use when they do not start with "add"/"implement": a label ("Feature request:", "Proposal:"), a
 * capability verb ("Support…", "Allow…", "Let…"), a missing ability ("no way to", "does not support"),
 * a wish ("would be nice"), a need ("we need…") or "when X, do Y".
 */
const CAPABILITY_REQUEST = new RegExp([
  /^\[?(?:feature(?: request| suggestion)?|proposal|request|rfc|enhancement|idea|feat)\]?\s*[:\-–]/.source,
  /^(?:please\s+)?(?:add|create|build|implement|introduce|write|generate|support|allow|let|enable|expose|extend|provide|configure|parallel[iz]e|honou?r|respect|warn|notify|send|reload|indicate|manage|align|accept|avoid|prevent)\s/.source,
  /(?:^|[.!?;]\s+)(?:please\s+)?(?:warn|notify|tell|let|allow|show|ask|prompt)\s+(?:me|us|users?|the user|people)\b(?! know\b)(?!\s+(?:who|what|where|which|how|why|all|the|a list|everything)\b)/.source,
  /^make\b[^.?!]{1,60}\b(?:configurable|optional|customi[sz]able|possible|available|work with|ready|compatible)\b/.source,
  /^(?:an? )?(?:option|ability|way|setting|flag|mode|support) (?:to|for)\b/.source,
  /\b(?:would|'d|will)(?: also| really| definitely)? be (?:so |very |really )?(?:nice|great|good|useful|helpful|handy|cool)\b|\bwould be (?:more |much more )?(?:logical|preferable|consistent|intuitive|convenient)\b|\b(?:i|we)(?: would|'d) love\b/.source,
  /\bshould (?:also )?(?:be )?(?:displayed|shown|printed|offered|prompted|available|possible|optional|configurable)\b/.source,
  /^(?:we|i|users?) (?:really )?(?:need|want)\b|\busers? (?:keep |are )?ask(?:ing|s)? for\b|\bplease (?:add|support|consider|allow|provide|implement)\b/.source,
  /\b(?:there is|there's|has|have) no (?:way|option|setting|support|ability)\b|\bno way to\b|\b(?:does ?n[o']t|do not|don'?t|cannot|can'?t) (?:yet )?support\b|\bnot (?:yet )?supported\b|\b(?:can ?not|can'?t) be (?:configured|disabled|changed|customi[sz]ed|turned off)\b/.source,
  /\b(?:should|could|would) (?:also |optionally |now )?(?:support|allow|offer|provide|accept|warn|notify|let|be able to|have an? (?:option|way|setting|flag)|return|print|default to|include|check|detect|validate)\b/.source,
  /\b(?:a|an|the) (?:way|option|ability|setting) to\b|\bsupport for\b|\badd(?:ing)? support\b|\bmake (?:it|this|them) (?:configurable|optional|possible)\b|\bconfigurable\b/.source,
  // Issue titles that state the change (TKT-032): more change verbs ("Scrub…", "Highlight…", "Auto-detect…"),
  // "<thing> should <do>" in the title line, and a named new option ("A `--x` option to…"). Read verbs
  // (show, list, display, print) stay out: in chat they ask to see something.
  /^(?:please\s+)?(?:scrub|strip|redact|mask|highlight|offer|auto-?detect|preserve|reuse|treat|persist|hide)\s/.source,
  /^(?![^\n]*\?)(?!(?:what|where|when|which|who|whom|why|how|should|shall|is|are|can|could|do|does|did|would|will)\b)[^.?!;,\n]{2,80}?\bshould (?:not |only |just |also |always |never )?(?:be )?(?!work\b|working\b|crash|fail|panic|error|throw|happen)[a-z]{3,}/.source,
  /^(?:an? |the )?(?:[^\s.?!]+ ){1,3}(?:option|flag|setting|mode|subcommand|command) (?:to|for|that)\b/.source,
  /\bwould (?:really |greatly |also |definitely )?help\b(?! (?:me |us )?(?:to )?(?:know|understand|see|find|figure|learn|decide)\b)/.source,
  // Proposals in the body (TKT-036, tune half only): "I suggest adding…", "would be a valuable feature",
  // "Should we support…", "Need some toggling option", "we can make it preserve…", a "Supporting X" title,
  // and the benefit a change would bring ("would give clearer feedback").
  /\bi(?: would|'d)? (?:suggest|propose) (?:adding|to add|supporting|making|allowing|introducing|changing|exposing|an? (?:new |separate )?(?:option|flag|setting|way|mode|command)|that (?:\w+ ){1,4}(?:should|could|be|is)\b)/.source,
  /\bwould be (?:a |an )?(?:very |really |extremely |super )?(?:valuable|useful|nice|great|welcome|helpful|handy|good) (?:feature|addition|improvement|option|enhancement)\b/.source,
  /(?:^|[.!?]\s+|\n\s*)should we (?:also )?(?:support|allow|offer|add|provide|expose)\b(?![^?\n]*\b(?:already|or not|instead)\b)/.source,
  /\bneed (?:some|an?|the|another) (?:\w+ ){0,2}(?:option|setting|toggle|switch|flag|mode|button)\b/.source,
  /\b(?:we|you) (?:can|could) make (?:it|this|them) (?!work\b)[a-z]{4,}/.source,
  /^supporting\s/.source,
  /\bwould (?:give|provide|make for) (?:a |much )?(?:clearer|better|nicer|more useful|more helpful)\b/.source,
  // An output verb opening a title, then a description of what the program does today: a change to
  // what the program prints ("Report the number of X. Right now it simply lists…"), not a request to
  // show the agent's own findings. "Show me…" stays a read.
  /^(?:report|show|display|print|log|count|list|indicate|surface|mention|include)\s+(?!(?:me|us)\b)[^\n?]{3,140}?(?:[.!:]\s|\s{2,}|\n)[\s\S]{0,300}?\b(?:right now|currently|at the moment|at present|as of now|by default)\b/.source,
  /^(?:when|whenever|if|once|after|before)\b[^,.;]{3,},\s*(?:please\s+)?(?:warn|add|show|print|log|let|allow|support|send|notify|ask|prompt|skip|use|create|make|display|offer|fail|exit|refuse|stop|return|emit|raise|report|keep|retry|include|offer)\b/.source,
].join("|"), "i");

/** Unmistakable defect report: crashes, regressions, error types, reproduction steps. */
const STRONG_DEFECT = /\b(?:crash(?:es|ed|ing)?|panic(?:s|ked|king)?|segfault\w*|stack overflow|capacity overflow|deadlock\w*|infinite loop|spins? forever|out of memory|memory leak|regression|regressed|broken|\w+Error\b|exception|traceback|internal server error|bug report|steps to reproduce|what steps will reproduce|reproduc(?:e|es|ed|tion)\b|non-idempotent|not idempotent|corrupt(?:s|ed|ion)?|no longer|used to work|worked (?:fine |well )?(?:in|before|with)|since v?\d+\.\d)|\[bug\]|^bug\b/i;

/** Wrong behaviour described in plain words ("is written twice", "ignores the tsconfig", "doesn't retain…"). */
const WEAK_DEFECT = /\b(?:bug|wrong(?:ly)?|incorrect(?:ly)?|misleading|misread\w*|fail(?:s|ed|ing|ure|ures)?|error(?:s|ed)?|throws|silently|ignore[sd]|drop(?:s|ped)|loses|lost|omit(?:s|ted)|skip(?:s|ped)|twice|duplicated?|vanish\w*|disappear\w*|flicker\w*|stuck|hangs?|starve[sd]?|leaks?|leaking|unreadable|instead of|expected|actual(?:ly)?|lacks?|missing|has no|keeps? \w+ alive|(?:does ?n[o']t|don'?t|do not|did ?n[o']t|never|cannot|can'?t|won'?t|isn'?t|aren'?t|wasn'?t|is not|are not) (?:\w+ ){0,2}?(?:work|run|match|load|start|compile|build|close|open|save|show|reflow|resize|resolve|apply|respect|honou?r|trigger|reload|retain|ignore|exclude|include|escape|parse|handle|recogni[sz]e|render|update|invalidate|searchable|readable|recogni[sz]ed|shown|selected|found|close))\b|\b(?:exit(?:s|ed)?|aborts?) (?:with )?(?:status|code) \d+|\bHTTP \d{3}\b|\b[45]\d\d (?:error|status|response)\b/i;

/** Maintenance with a known result: dependency and version bumps, lockfile refreshes, removals, advisories, typos. */
const CHORE = /^(?:remove|drop|delete|deprecate|bump|upgrade|downgrade|pin|unpin)\b|\b(?:bump|upgrade|downgrade)\b[^.]{0,60}\b(?:to|from)\b|\bupdate\b[^.]{0,60}\bto (?:v?\d|the latest|a fixed)|\brefresh\b[^.]{0,40}\block\w*|\b(?:remove|delete|drop)\s+(?:the\s+)?(?:unused|dead|deprecated|stale|obsolete|leftover)\b|\bunused (?:import|variable|code|dependency|function)s?\b|\btypo\b|\bspelling\b|\bcve\b|\bcve-\d|\bghsa-|\brustsec-|\bsecurity (?:fix|patch|update|advisory)\b/i;

/**
 * Asks the program to print a different message and does not say which: "print a clear error instead",
 * "it should just say that the folder is missing". Users and scripts read that text, so it is theirs
 * to choose, even when the request also reads like a defect report.
 */
const MESSAGE_CHANGE = /(?:^|[.!?;,:]\s+|\b(?:should|must|to|and|please|just)\s+)(?:just |only |simply )?(?:report|print|show|say|display|output|emit|give|return)\s+(?!(?:me|us)\b)([^.?!\n]{0,160})/gi;
const MESSAGE_NOUN = /\b(?:clear|clearer|friendly|friendlier|short|single|one|one-line|helpful|useful|readable|better|proper|plain|nice|nicer|simple|meaningful|human[- ]readable)\s(?:[\w-]+\s){0,3}(?:errors?|messages?|lines?|warnings?|notices?|hints?)\b/i;
/** The text itself, in quotes: `print "Error: folder not found"`. A quoted command is not a message. */
const GIVEN_TEXT = /["“][^"”\n]*[A-Za-z]{2,}[^"”\n]*["”]|`[^`\n]*(?::\s|\s\w+\s\w+\s)[^`\n]*`/;

/**
 * "Add an opt-in `--detail` flag with separate exit codes": an explicit ask for a new option or command
 * is a feature, whatever failures the rest of the request describes.
 */
const ADDS_SURFACE = /(?:^|[.!?;:]\s+)(?:please\s+)?(?:add|introduce)\s+(?:an?\s+|the\s+)?(?:(?!to\b|in\b|for\b)[\w-]+\s+){0,3}(?:`?--?[a-z][\w-]*`?\s+)?(?:flag|option|switch|setting|command|subcommand|endpoint)\b/i;

export function asksForUnstatedMessage(text: string): boolean {
  for (const match of text.matchAll(MESSAGE_CHANGE)) if (MESSAGE_NOUN.test(match[1]) && !GIVEN_TEXT.test(match[1])) return true;
  return false;
}

/** A code name as people type it: `x`, src/a.ts, camelCase, snake_case or PascalCase. */
const CODE_NAME = /(?:`[^`\n]+`|[\w-]+(?:\/[\w.-]+)*\.[a-z]{1,5}|[a-z]+[A-Z]\w*|[a-z]+_\w+|[A-Z][a-z]+[A-Z]\w*)(?:\(\))?/.source;
/**
 * "Let `refund` take…", "Make parseQuery in src/q.js support…", "Extend `createPool`…": a sentence
 * anywhere in the request that gives existing code a new ability. Tickets open with the reason
 * ("Customers want to…") and name the change afterwards, so it is not tied to the first words.
 */
const NAMED_CHANGE = new RegExp(`(?:^|[.!?:]\\s+|\\n\\s*)(?:[Pp]lease\\s+)?(?:(?:[Ll]et|[Mm]ake|[Hh]ave)\\s+${CODE_NAME}(?:\\s+(?:in|from|of)\\s+[\\w./\`-]+)?\\s+(?:also |optionally |now )?(?:take|accept|support|understand|allow|offer)\\b|[Ll]et\\s+${CODE_NAME}\\s+[a-z]{3,}\\b|[Ee]xtend\\s+(?:the\\s+(?:[\\w-]+\\s+){1,3}(?:in|of)\\s+)?${CODE_NAME})`);

const EXTENDS = /(?:^|[.!?:]\s+|\n\s*)(?:please\s+)?extend\s/i;

/** Balanced-enough `{ … }` groups: the structured inputs people type into tickets. */
const SHAPE = /\{[^{}\n]*\}/g;

/** "`retries`, a `backoffMs` and `onGiveUp`": names in code marks, as a list. */
const NAMED_LIST = /(?:(?:an? |the |optional |new )*`[A-Za-z_][\w.]*`(?:(?:,? (?:and|or)|,)\s+)?)+/.source;
// The bare verb asks for it ("let a job take `retries`"); "takes", "reports" tell what happens today,
// and "doesn't accept" what goes wrong.
const ASKS_FOR_INPUTS = new RegExp(`(?<!n[o']t |never )\\b(?:take|taking|accept|support|carry|needs?|add|introduce)\\s+(${NAMED_LIST})`, "gi");
const ASKS_FOR_OUTPUTS = new RegExp(`(?<!n[o']t |never )\\b(?:return|report|expose|provide|give back)\\s+(${NAMED_LIST})`, "gi");

/** The names a request asks for outside braces: "take `a` and `b`" is `{ a, b }` in words. */
function askedNames(text: string, asks: RegExp): string[] {
  return [...new Set([...text.matchAll(asks)].flatMap(match => match[1].match(/`[^`]+`/g) ?? []))].map(name => name.slice(1, -1));
}

/** The request without code: signatures, shapes, paths and inline code name things; they state no rules. */
function prose(text: string): string {
  return text.replace(/`[^`\n]*`/g, " ").replace(SHAPE, " ").replace(/\b[\w.]+\([^()\n]*\)/g, " ").replace(/[\w-]+(?:\/[\w.-]+)+/g, " ");
}

/**
 * How many new things the request names: fields of structured inputs, inputs and outputs asked for by
 * name, functions with a signature and the items of its longest list ("priorities, retries and cancelling"). The verb does not matter:
 * tickets ask in too many ways ("needs", "has to", "Teach", "Turn X into") to list them.
 */
function breadth(text: string): number {
  const shapes = text.match(SHAPE) ?? [];
  const fields = shapes.flatMap(shape => shape.slice(1, -1).split(",")).map(field => /^\s*(?:\.\.\.)?([A-Za-z_]\w*)/.exec(field)?.[1]).filter(Boolean);
  const functions = (text.match(/\b[A-Za-z_]\w*\((?=[^()\n]*\))/g) ?? []);
  // Only a list in a sentence that asks for something: "X resets its size, font and alignment" tells what happens today.
  const listed = prose(text).split(/[.!?](?:\s|$)|\n/).filter(sentence => WANTS_CHANGE.test(sentence.trim())).map(sentence => {
    const commas = (sentence.match(/[\w)]\s*,\s/g) ?? []).length;
    return commas && /\b(?:and|or)\b/i.test(sentence) ? commas + 2 : commas >= 2 ? commas + 1 : 0;
  });
  // The longest list only: long reports are full of small ones that have nothing to do with the request.
  // Several structured inputs ("depot { id }, customer { id, window }") are several kinds of thing.
  return new Set([...fields, ...functions, ...askedNames(text, ASKS_FOR_INPUTS), ...askedNames(text, ASKS_FOR_OUTPUTS)]).size + Math.max(0, shapes.length - 1) + Math.max(0, ...listed);
}

/** How many rules the request states: a bullet list, or conditions, limits, numbers and quoted output in its prose. */
function statedRules(text: string): number {
  // Also in one line, as issue forms and chat boxes flatten them.
  const bullets = (text.match(/(?:^|\s)(?:[-*•]|\d+[.)])\s+(?=[`"'A-Za-z])/gm) ?? []).length;
  if (bullets >= 3) return Infinity;
  const plain = prose(text);
  const quoted = (plain.match(/"[^"\n]{1,80}"|“[^”\n]{1,80}”/g) ?? []).length;
  const numbers = (plain.match(/\b\d+(?:\.\d+)?\b/g) ?? []).length;
  const conditions = (plain.match(/\b(?:when|whenever|if|unless|otherwise|until|at most|at least|(?:no|not) (?:more|less|longer) than|never|always|exactly|by default|default(?:s|ing)? to|except)\b/gi) ?? []).length;
  return quoted + numbers + conditions;
}

/** Fewer than one stated rule for every two new things: whoever builds it has to guess the rest. */
const leavesRulesOpen = (text: string, atLeast: number) => statedRules(text) * 2 < Math.max(breadth(text), atLeast);

/**
 * A small request that says what should come out, so a question would only repeat it:
 * - its rules are a list introduced as such ("Expected behaviour: - empty lines get no number …");
 * - it states the new result against today's or against a case: "`toCsv` must quote … when …",
 *   "getProfile should return { id, name } instead of the id";
 * - it adds one flag and says what the flag does and what it leaves alone ("hides everything except errors").
 * Wide requests and vague goals never count, nor does a new message: its wording is what has to be asked.
 */
function saysTheResult(text: string): boolean {
  if (wideWithoutRules(text) || (text.match(VAGUE_TERMS) ?? []).length) return false;
  if (statedRules(text) === Infinity && /`[^`\n]+`/.test(text) && /\b(?:expected(?: behaviou?r| results?)?|as follows|rules?|should|must)\s*:/i.test(text)) return true;
  if (text.length > 400) return false; // a report with a request somewhere in it
  const result = new RegExp(`${CODE_NAME}(?:\\s+(?:in|from|of)\\s+\\S+)?\\s+(?:should|must|has to|needs to)\\s+(?!be able|(?:also |then )?(?:warn|tell|notify|show|print|say|report|display|explain|log|ask|mention)\\b)[a-z]+\\b[^.?!\\n]*\\b(?:instead of|rather than|when|if|unless|except|only)\\b`).test(text);
  const flag = /^(?:please\s+)?add\s+(?:an?\s+|the\s+)?`?--?[\w-]+`?[^\n]*\b(?:except|unless|only when|instead of|default(?:s|ing)? to)\b/i.test(text);
  return result || flag;
}

/** Says that something is to change: an instruction at the start of a sentence, or a need. */
const WANTS_CHANGE = /(?:^|[.!?:;]\s+|\n\s*)(?:please\s+)?(?:add|allow|bring|build|change|create|enable|extend|give|implement|introduce|let|make|provide|replace|support|teach|turn)\b(?![.(]\w)|\b(?<!\byou )(?:should|must|has to|have to|needs?(?: to)?|(?:we|i|they|users|customers)(?:'d| would)? (?:want|like|need)(?! to (?:use|know|understand|ask)\b))\b/i;
/** Work whose result is known although it lists many things: renames, moves, removals, version bumps, tests, documentation. */
const KNOWN_RESULT = /^(?:please\s+)?(?:rename|refactor|restructure|reorganize|move|extract|write|document|update|fix|explain|describe|review|test|remove|drop|delete|deprecate|bump|upgrade|downgrade|pin|unpin)\b/i;
const WIDE = 4;

/**
 * Asks for two or more new inputs without their rules. Tickets often open with what goes wrong today
 * ("our jobs die on the first hiccup, … let a job take `retries` and `backoffMs`"): the complaint is the
 * reason, not a defect to repair.
 */
function newInputsWithoutRules(text: string): boolean {
  return askedNames(text, ASKS_FOR_INPUTS).length >= 2 && !KNOWN_RESULT.test(text) && !STRONG_DEFECT.test(text.replace(SHAPE, " ")) && !/\?\s*$/.test(text) && leavesRulesOpen(text, 3);
}

/** Wide new work without its rules, however it is worded. */
function wideWithoutRules(text: string): boolean {
  // Words like "error" or "instead of" are in tickets as well as in bug reports; only a structured input
  // tells them apart. A report that merely lists what goes wrong stays a fix.
  const reportsDefect = WEAK_DEFECT.test(text) && (text.match(SHAPE) ?? []).length === 0;
  return !reportsDefect && breadth(text) >= WIDE && WANTS_CHANGE.test(text) && !KNOWN_RESULT.test(text) && !STRONG_DEFECT.test(text.replace(SHAPE, " ")) && !/\?\s*$/.test(text) && leavesRulesOpen(text, WIDE);
}

export interface RequestSignals {
  /** Asks how to do something or whether behaviour is intended. */
  asksHowOrWhy: boolean;
  /** Asks for a capability (in any of the forms CAPABILITY_REQUEST and REQUEST_AS_QUESTION know). */
  capability: boolean;
  /** "strong" for crashes, regressions and error types; "weak" for wrong behaviour in plain words. */
  defect?: "strong" | "weak";
  /** Maintenance with a known result. */
  chore: boolean;
  /** Asks for a different message without giving its text. */
  openMessage: boolean;
  /** Gives named existing code a new ability; "open" when it is wide and its rules are not stated. */
  namedChange?: "open" | "settled";
}

/** Reads the request signals from the user's words (the first sentence of a title weighs like the rest). */
export function requestSignals(prompt: string): RequestSignals {
  const text = prompt.trim();
  const asksHowOrWhy = ASKS_HOW_OR_WHY.test(text) || (OPEN_QUESTION.test(text) && !EXPLICIT_ASK.test(text) && !STRONG_DEFECT.test(text));
  // Issue titles often start with an area ("API: Expose…", "Actions: optional priority…"); the request follows it.
  const unprefixed = text.replace(/^[\w./@-]{1,25}(?: [\w./@-]{1,25})?:\s+/, "");
  // A named change is open already when it extends something as a whole or takes a structured input or a
  // list; without a known verb the request has to name more before it counts as wide.
  const namedChange = asksHowOrWhy ? undefined
    : wideWithoutRules(text) || newInputsWithoutRules(text) ? "open"
    : NAMED_CHANGE.test(text) ? ((EXTENDS.test(text) || breadth(text) >= 2) && leavesRulesOpen(text, 3) ? "open" : "settled")
    : undefined;
  const capability = Boolean(namedChange) || !asksHowOrWhy && [text, unprefixed].some(candidate => CAPABILITY_REQUEST.test(candidate) || REQUEST_AS_QUESTION.test(candidate));
  // A field called `exceptions` in a structured input is not a crash.
  const defect = STRONG_DEFECT.test(text.replace(SHAPE, " ")) ? "strong" : WEAK_DEFECT.test(text) ? "weak" : undefined;
  return { asksHowOrWhy, capability, defect, chore: CHORE.test(text), openMessage: !asksHowOrWhy && asksForUnstatedMessage(text), ...(namedChange ? { namedChange } : {}) };
}

const SPEC_SESSION_STEPS = "start (the request verbatim; it returns graph facts to use and suggested questions to add) → explore the code → add candidate questions, the rules the request leaves open first (start lists what to go through), marking each a fact (answer it yourself from the code and record it with resolve + file:line; never ask it) or a decision (2–4 options, recommended = what the code suggests) → next: ask its questions in ONE AskUserQuestion call as returned → answer (only what the user chose; never answer for them) → skip areas that do not apply, with a reason → when next says readyToConfirm, show the summary with the exact text of every new or changed output line quoted, get a final yes, then confirm. Keep it proportional: a small change settles most areas in one skip. " + ASK_IN_CHAT;

/** Agrees to, or points back at, something said earlier: "yes, go ahead…", "…as discussed", "do those things". */
export const FOLLOW_UP = /^(?:yes|yeah|yep|yup|ok(?:ay)?|sure|sounds good|great|perfect|alright|go ahead|goahead|please do|do it|agreed)\b|\b(?:as (?:discussed|suggested|planned|agreed|mentioned)|(?:the way|like|as) you (?:suggested|proposed|said|described|mentioned)|(?:those|these) (?:things|changes|steps|fixes|items)|(?:discussed|suggested|mentioned) (?:above|earlier|before))\b/i;
/** "Great.", "Ok," — said about the work before; what follows is a message of its own. */
const ACKNOWLEDGES = /^(?:(?:ok(?:ay)?|great|perfect|alright|nice|cool|awesome|excellent|good(?: job| work)?|sounds good|looks good|that works|it works|works|lgtm|thanks|thank you)\b[\s,.!;:–—-]*)+/i;
/** "Yes, …" agrees to what was offered, unless a new sentence starts something else. */
const AGREES = /^(?:yes|yeah|yep|yup|sure|agreed|please do|do it|go ahead|goahead)\b(?![\s,.!;:–—-]*(?:now|next|then|also|but|after that)\b)/i;
const AGREES_AND = /^(?:yes|yeah|yep|yup|sure|agreed|please do|do it|go ahead|goahead)\b[\s,.!;:–—-]*/i;
const POINTS_BACK = /\b(?:as (?:discussed|suggested|planned|agreed|mentioned)|(?:the way|like|as) you (?:suggested|proposed|said|described|mentioned)|(?:discussed|suggested|mentioned) (?:above|earlier|before)|(?:do|make|apply|implement|add|fix|finish|start|complete|continue|include|address|handle|build|with|on) (?:all (?:of )?)?(?:those|these) (?:things|changes|steps|fixes|items))\b/i;

const TURNS_TO = /^(?:(?:and|but|first|now|next|then|also|so|after that)\b[\s,:]*)+/i;
/** What turns away from open questions. "But let users choose the format" and "Now just build it" answer them. */
const TURNS_AWAY = /^(?:(?:(?:and|but|so|ok(?:ay)?)\b[\s,]*)?(?:next(?! to\b)|after that|something else|(?:a )?(?:new|separate|different|unrelated) (?:request|task|topic|feature|thing))\b[\s,.:;–—-]*)+/i;

const ASKS_FOR = String.raw`^(?:(?:please|can you|could you|would you|let's|let us|you can|now|also|then|just|i want you to|we should|we need to|i'd like you to)\s+)*`;
/** The people a product is for. "The user", said while building, mostly means the interface at hand. */
const PEOPLE = String.raw`(?:(?:our|all|the|other|two|new|logged[- ]in|both) )*(?:users|customers|admins?|administrators|people|visitors|members|teams|teammates|guests|shoppers|owners|managers|editors|authors|students|teachers|clients|buyers|sellers|readers|subscribers|staff|employees|operators|everyone|anyone|players|patients|drivers|companies|shops)`;
/** "Build it", "just add it to the orders page". */
const ABOUT_IT = ASKS_FOR + String.raw`(?!let|allow|give|help|send|show|offer)[a-z]+ (?:it|them)\b(?! (?:so|possible|easier?|as an? (?:new|separate))\b)`;
/** Steps of the work at hand: "implement option 2", "add it to the README", "like in the users table", "the button you just made". */
const CONTINUES = new RegExp([
  ABOUT_IT,
  String.raw`\b(?:to|in|into) (?:the |our )?(?:read-?me|docs|change-?log|pr description|config(?:uration)?)\b`,
  String.raw`\b(?:options?|steps?|phases?|parts?|milestones?|items?|points?|tasks?|variants?) (?:#?\d+|one|two|three|four|five)(?=\s*$|[.,!;:]|\s+(?:of|from|in|and|now|first|with|instead)\b)`,
  String.raw`\b(?:options?|variants?) [a-e][\s.!]*$`,
  String.raw`\bthe (?:first|second|third|last|other|remaining) (?:ones?|options?|steps?|phases?|parts?|approach|variants?|suggestions?|items?|tasks?)\b`,
  String.raw`\b(?:do|apply|make|add|use|with) the same\b`, String.raw`\b(?:like|as) (?:in|on|we|you|with) (?:the|have|did|has)\b`,
  String.raw`\b(?:(?:you|we) (?:just |already )?(?:made|added|wrote|left|created|repeated|built|mentioned|suggested|talked about|discussed|have)|i (?:mentioned|described|asked for))\b`,
  String.raw`\b(?:the missing|the todo|this (?:change|feature|branch|component|function|file|endpoint)|undo it)\b`,
].join("|"), "i");
/** Parts of a change rather than something for people: tests, comments, types, docs, a commit, a check in the code. */
const CODE_LEVEL = new RegExp(ASKS_FOR + String.raw`(?:add|write|create|make|include|put|update|open|raise|generate|prepare|draft|commit|push|build|implement)\s+(?:(?!(?:for|to|in|into|on|at|of|from|with|that|which|and|so|around|when|where|because)\b)[\w'${"`"}./-]+\s+){0,5}?(?:` + [
  String.raw`tests?|test (?:cases?|coverage|files?)|specs?|types?|hints?|annotations?|typings|comments?(?! to (?:\w+ )?(?:posts?|articles?|pages?|tickets?|orders?|photos?|videos?)\b)|docs?|documentation|docstrings?|js-?docs?|readme|change-?log|release notes|error[- ]handling|(?<!(?:audit|activity) )logging(?! (?:in|on) (?:with|via|through|using|by)\b)|(?<!(?:audit|activity|access|change) )logs?(?! of\b)|commit|prs?|pull requests?|migrations?(?! from\b)`,
  String.raw`checks?|guards?|index(?:es)?|constants?|helpers?|functions?|hooks?|classes|class|props?|parameters?|arguments?|columns?|fields?|clause|retry|retries|fallbacks?|timeouts?|debounce|cach(?:e|ing)(?: layer)?|validation|import(?! from (?:excel|csv|json|google|notion|trello|spreadsheets?|sheets?|another|other)\b)|await|returns?|try\/catch|semicolon|newline|lines?|spacing|border|styles?|css|flag|label|messages?|states?|spinners?|tooltips?|animation|key|ids?|defaults?|values?|files?|script|branch|screenshot|variables?|env(?:ironment)? vars?|dependenc(?:y|ies)|packages?|header row|rows?`,
].join("|") + String.raw`)(?=\s*(?:$|[.,!;:?]|(?:entry|entries|section|note|for|to|in|into|on|of|about|at|around|between|explaining|describing|covering|that|which|with|and|when|where|so|as|from|if|before|after|by|while|there|too|again|back)\b))`, "i");
/** A new thing people will use, named as one of several possible ("a CSV export", "push notifications"), not as one both sides know ("the export"). */
const PRODUCT = new RegExp(String.raw`\b(?:add|build|create|implement|introduce|support(?: for)?|provide|make|set up|want|need|have|is|offer|send|show|write)\s+(?:support for\s+)?(?:(?:me|them|us|${PEOPLE})\s+)?(?!the\b|that\b|this\b|it\b)(?:an?\s+|another\s+|some\s+|new\s+|more\s+)*(?:(?!(?:for|to|in|into|on|at|of|from|with|that|which|and|the|an?|so|around|when|this)\b)[\w&'${"`"}/-]+\s+){0,4}?(?:` + [
  String.raw`pages?|screens?|dashboards?|views?|reports?|digests?|newsletters?|exports?|imports?|uploads?|downloads?|integrations?|notifications?(?: cent(?:er|re))?|reminders?|emails?|alerts?|authentication|auth|2fa|sso|logins?|logging in|sign(?:ing)?[- ]?(?:in|up)|registration|onboarding|search|filters?|filtering|sorting|pagination|comments|reviews|ratings|chat|messaging|payments?|checkout|subscriptions?|billing|invoices?|coupons?|discounts?|gift cards?|wish-?lists?|favou?rites|bookmarks|profiles?|settings|preferences|dark mode|themes?`,
  String.raw`(?:audit|activity|access|change) (?:logs?|logging|trails?|history)|history|roles|permissions|invitations?|invites?|sharing|calendar|map|portal|program(?:me)?|features?|mode|apis?(?: routes?| endpoints?)?|endpoints?|webhooks?|commands?|subcommands?|plugins?|widgets?|leaderboards?|feeds?|backups?|sync|offline (?:mode|support)|templates?|languages?|translations?|wizard|marketplace|currenc(?:y|ies)|referrals?|surveys?|polls?|badges|tags|folders|workspaces|way|ability|option|possibility`,
].join("|") + String.raw`)(?=\s*(?:$|[.,!;:?]|(?:for|to|in|into|on|at|of|from|with|that|which|where|when|so|and|or|via|by|after|before|per|the|each|every|showing|listing|called|between|using|as|too|center|feature)\b))`, "i");
/** Says what people get to do: that is a feature, however it is worded. */
const FOR_PEOPLE = new RegExp([
  String.raw`\b(?:lets?|allows?|allowing|enables?|letting|give|offer) ${PEOPLE}\b`, String.raw`\bso (?:that )?${PEOPLE}\b`,
  String.raw`\b${PEOPLE} (?:can|could|may|must|should(?: also)? be able|to be able|will be able|want to|get to)\b`,
  String.raw`\b(?:way|ability|option|possible|easy|documentation|changelog) for ${PEOPLE}\b`, String.raw`\bthe (?:ability|option|possibility) to\b`,
  String.raw`\bmake (?:this|the|our|my) (?:app|site|website|shop|store|tool|product)\b`,
].join("|"), "i");

/** The same, strict enough for "documentation that customers can download" next to "a test that covers the users list". */
const PEOPLE_GET = new RegExp(String.raw`\bso (?:that )?${PEOPLE}\b|\b(?:that|which|where) ${PEOPLE} (?:can|could|may)\b|\b(?:change-?log|documentation|docs|release notes) for ${PEOPLE}\b`, "i");

/**
 * The new feature a message in the middle of a conversation asks for, without its "Great." in front;
 * undefined for anything else. By then nearly every message goes on with the work at hand ("add a null
 * check there", "now implement option 2"); questions about those, and an edit refused until they are
 * answered, are only in the way. So the message has to say that people get something new. While
 * questions are open ("Ok, one page is enough"), it also has to say that it turns to something else.
 */
export function newFeatureIn(message: string, options: TriageOptions = {}, whileAsking = false): string | undefined {
  const text = message.trim().replace(ACKNOWLEDGES, "");
  if (AGREES.test(text) || POINTS_BACK.test(text)) return undefined;
  const rest = text.replace(AGREES_AND, ""), request = rest.replace(whileAsking ? TURNS_AWAY : TURNS_TO, "");
  if (!request || whileAsking && request === rest) return undefined;
  const isNew = (sentence: string) => !CONTINUES.test(sentence)
    && (CODE_LEVEL.test(sentence) ? PEOPLE_GET.test(sentence) : FOR_PEOPLE.test(sentence) || PRODUCT.test(sentence));
  // "Commit this. Now let users archive a project."
  const sentences = request.split(/(?<=[.!?])\s+(?=[A-Z])/).map(sentence => sentence.replace(TURNS_TO, "")), first = sentences.findIndex(isNew);
  if (first < 0) return undefined;
  return [request, sentences.slice(first).join(" ")].find(part => triageRequest(part, [], options).lane === "spec");
}

/** "You decide", "use the defaults and build it", "go with the first". */
const DELEGATES = /\b(?:(?:use|trust) your (?:own )?(?:best )?(?:judge?ment|defaults?)|(?:use|take|go with|pick|stick (?:to|with)|keep) (?:all )?(?:the |your )?(?:defaults?|first|second|third|last|recommend(?:ed|ations?)|suggest(?:ed|ions?))|you (?:decide|choose|pick)|up to you|your (?:call|choice)|whatever you (?:think|prefer|recommend|like)|as you (?:think|like|prefer)|just (?:build|implement|do|make|start|go|continue))\b/i;
const GOES_ON = /^(?:and|also|but|so|plus|(?:the )?(?:first|second|third|last) (?:one|option|choice)|both|either|neither)\b/i;
/** Opens like a request of its own; an answer opens with the answer ("Comma separated, and add a header row"). */
const OPENS_A_REQUEST = /^(?:(?:please|can|could|would|will|you|we|i|want|need|should|like|to|now|then)\s+)*(?:add|build|create|implement|make|fix|support|introduce|provide|write|update|change|remove|delete|show|send|replace|rename|refactor|move|investigate|explain|why|how|what)\b/i;

/** Whether a message sent while questions are open answers them, though it reads like a request: "But let users pick the columns". */
export function answersOpenQuestions(message: string, lane: TriageLane): boolean {
  const text = message.trim().replace(ACKNOWLEDGES, "") || message.trim();
  // "Make it nicer" says too little to be an answer; "Just add it to the orders page" is one.
  const own = OPENS_A_REQUEST.test(text) && (lane === "clarify" || !new RegExp(ABOUT_IT, "i").test(text));
  if (DELEGATES.test(text) && !own) return true;
  return (lane === "spec" || lane === "clarify") && (GOES_ON.test(text) || !own);
}
const RENAME_OR_REFACTOR = /\b(?:rename|refactor|restructure|extract|move|split|merge|reorganize)\b/i;

export interface TriageOptions {
  /** hooks.taskGate = "auto-low-risk": concrete features/refactors are approved by the prompt. */
  autoApproveConcrete?: boolean;
  /** hooks.taskGate = "auto": every concrete change request is approved by the prompt (no "confirm" lane). */
  autoApproveAll?: boolean;
  /** hooks.taskGate = "off": there is no gate, so instructions mention no scope or approval at all. */
  gateOff?: boolean;
}

/**
 * Whether the user's own words specify a feature or refactor completely enough that the prompt
 * itself approves a narrow scope. Shared by triage (which lane) and the task gate (whether a
 * prompt-derived confirmation is valid), so the two can never disagree.
 */
export function concreteChangeKind(prompt: string): "feature" | "refactor" | undefined {
  const text = prompt.trim();
  if (requestIntent(text) !== "mutate") return undefined;
  if ((text.match(VAGUE_TERMS) ?? []).length) return undefined;
  const anchors = ANCHORS.filter(([pattern]) => pattern.test(text)).map(([, label]) => label);
  const targets = anchors.filter(anchor => TARGET_ANCHORS.has(anchor));
  if (!targets.length) return undefined;
  const classification = classifyRequest(text);
  // Security, database, API and architecture changes always get an explicit approval.
  if (classification.kind !== "feature" && classification.kind !== "bug") return undefined;
  const refactor = RENAME_OR_REFACTOR.test(text) && classification.kind !== "bug";
  if (refactor) {
    // A rename/move names what it changes: two identifiers/paths or a target plus its destination.
    const named = (text.match(/`[^`]{2,}`|\b[a-z]+[A-Z][A-Za-z0-9]+\b|\b[a-z]+_[a-z0-9_]+\b|\b[A-Z][a-z]+[A-Z][A-Za-z]+\b|[\w.-]+\/[\w./-]+\.\w{1,5}\b/g) ?? []).length;
    return named >= 2 || /\b(?:to|into)\b/i.test(text) ? "refactor" : undefined;
  }
  if (classification.kind === "bug") return undefined; // a fix, handled by the fix path
  const statesOutput = /\b(?:prints?|shows?|outputs?|writes?|logs?|lists?|accepts?|displays?|emits?|adds?|skips?|ignores?|fails?|defaults? to)\b/i.test(text.replace(/^\s*add\b/i, "").replace(/`[^`]*`|["“'][^"”']*["”']|(?:^|\s)--[\w-]+|[\w.-]+\/[\w./-]+/g, " "));
  return anchors.some(anchor => !TARGET_ANCHORS.has(anchor)) || statesOutput || targets.length >= 2 ? "feature" : undefined;
}

/**
 * `/graphward feature <request>`: the user says outright that this is a new feature to specify
 * before building, so triage does not have to guess from the wording. Returns the request without
 * the command, or undefined when the prompt is not that command.
 */
/** `/graphward audit [area]`: the area ("" for changed files, "all", or a path prefix), else undefined. */
export function explicitAudit(prompt: string): string | undefined {
  const match = /^\s*\/(?:graphward:)?graphward\s+audit\b[ \t]*([^\s]*)/i.exec(prompt);
  return match ? match[1] ?? "" : undefined;
}

export function explicitFeature(prompt: string): string | undefined {
  const match = /^\s*\/(?:graphward:)?graphward\s+feature\b[\s:,-]*/i.exec(prompt);
  const request = match ? prompt.slice(match[0].length).trim() : "";
  return request || undefined;
}

/** The request forbids changing anything ("Do not modify any files", "Before I do, tell me…"). */
const FORBIDS_CHANGES = /\b(?:do not|don't|dont|without) (?:modify|modifying|change|changing|edit|editing|touch|touching|write to|writing to) (?:any(?:thing| files?| code)?|the (?:code|files?|repo(?:sitory)?)|files?|code)\b|\b(?:do not|don't) make (?:any )?(?:changes|edits)\b|\bbefore (?:i|we) (?:do|change|make|start)(?: (?:it|this|that|the change))?, (?:tell|show|list|explain)\b|\bread[- ]only (?:question|analysis|review)\b/i;

export function triageRequest(prompt: string, pointers: TriagePointer[] = [], options: TriageOptions = {}): Triage {
  // `/graphward audit …` reads and reports; its own intent questions go through the audit tool.
  if (explicitAudit(prompt) !== undefined) return { anchors: [], vague: [], questions: [], trivial: false, lane: "answer", reasons: ["audit request (/graphward audit): no change is asked for"] };
  const explicit = explicitFeature(prompt);
  if (explicit !== undefined && options.gateOff) {
    return { anchors: [], vague: [], questions: [], trivial: false, lane: "spec", kind: "feature", concrete: false, reasons: ["the user asked to specify this feature first (/graphward feature)"] };
  }
  const text = (explicit ?? prompt).trim();
  const intent = requestIntent(text);
  const anchors = ANCHORS.filter(([pattern]) => pattern.test(text)).map(([, label]) => label);
  const vague = [...new Set((text.match(VAGUE_TERMS) ?? []).map(term => term.toLowerCase()))];
  const reasons: string[] = [];
  const base = { anchors, vague, questions: [] as TriageQuestion[], trivial: false };
  const signals = requestSignals(text);

  if (intent === "plan") return { ...base, lane: "plan", reasons: ["planning or design request"] };
  // "Before I change X, tell me what would break. Do not modify any files.": the user forbids the
  // change in so many words, so whatever verbs the request uses, it asks for an answer.
  if (FORBIDS_CHANGES.test(text)) return { ...base, lane: "answer", reasons: ["the request says not to change anything yet"] };
  // "Is it possible to have…?", "When the graph is stale, warn…": a request that reads like a question.
  if ((intent === "read" || intent === "discuss") && !signals.capability) return { ...base, lane: "answer", reasons: [`${intent} request: no change is asked for`] };
  if (signals.asksHowOrWhy && !signals.capability && intent !== "mutate") return { ...base, lane: "answer", reasons: ["asks how to do something or whether it is intended"] };

  const targets = anchors.filter(anchor => TARGET_ANCHORS.has(anchor));
  const behaviour = anchors.filter(anchor => !TARGET_ANCHORS.has(anchor));
  // Underspecified: no concrete target and either a vague goal or no stated behaviour at all.
  // Without a task gate the bar is higher: a described change ("fix the bug where X repeats") is
  // enough for the agent to find the code itself, and every clarify round costs the user a turn.
  // Only a vague goal or a bare few-word request with no target is worth asking about.
  // A short capability request with no vague goal ("Add multi-repo support.") is a feature to
  // specify, not a request to clarify.
  const underspecified = options.gateOff
    ? !targets.length && (vague.length > 0 || (!behaviour.length && text.split(/\s+/).length < 5 && !signals.capability))
    : !targets.length && (vague.length > 0 || !behaviour.length);
  // "Yes, go ahead and clean it up the way you suggested": the earlier turns define "it", so asking
  // again would only cost the user a round trip. Triage sees one prompt, not the conversation.
  if (underspecified && FOLLOW_UP.test(text)) return { ...base, lane: "answer", reasons: ["follow-up that refers to the earlier conversation"] };
  if (underspecified) {
    reasons.push(vague.length ? `vague goal (${vague.join(", ")}) with no concrete target` : "no concrete target or expected behaviour");
    return { ...base, lane: "clarify", reasons, questions: clarifyingQuestions(text, vague, pointers) };
  }
  // A statement with no request, no defect and no capability ("Each file is opened twice…" aside):
  // nothing to act on, so retrieval only. Defect statements and capability requests go on.
  if (intent === "ambiguous" && !signals.capability && !signals.defect && !signals.chore) {
    return { ...base, lane: "answer", reasons: ["no change is clearly requested"], unclear: true };
  }

  const classification = classifyRequest(text);
  // A defect report is a fix even when it names no fix verb ("X panics on Y"), unless it asks for a
  // capability ("…would be nice", "should warn"); a crash or regression is a fix either way. Without a
  // gate, a security/API/database defect is a fix too: there is no approval to route it to.
  const ordinaryKind = classification.kind === "feature" || classification.kind === "bug" || classification.kind === "simple";
  const addsSurface = ADDS_SURFACE.test(text);
  const defectFix = !addsSurface && (signals.defect === "strong" || (signals.defect === "weak" && !signals.capability)) && (ordinaryKind || Boolean(options.gateOff));
  const chore = signals.chore && !signals.capability && (ordinaryKind || Boolean(options.gateOff));
  const kind: Triage["kind"] = RENAME_OR_REFACTOR.test(text) && classification.kind !== "bug" && !defectFix && !chore && !signals.capability ? "refactor"
    : (classification.kind === "bug" && !addsSurface) || defectFix ? "fix"
    : chore || (classification.kind === "simple" && !CAPABILITY.test(text) && !signals.capability) ? "chore"
    : "feature";
  const ungated = options.gateOff ? { ungated: true } : {};
  // Only without a gate, like the spec lane below.
  if (signals.openMessage && options.gateOff && kind !== "refactor") {
    return { ...base, lane: "spec", kind: "feature", reasons: ["asks for a different message without giving its text"], concrete: false };
  }
  // Before the fix and chore lanes: a ticket for new work often mentions an error or an exception.
  if (signals.namedChange === "open" && options.gateOff && signals.defect !== "strong") {
    return { ...base, lane: "spec", kind: "feature", reasons: ["names what the code should take or support, but not the rules it should follow"], concrete: false };
  }
  if (kind === "fix" || kind === "chore") {
    reasons.push(`concrete ${kind}: ${[...targets, ...behaviour].join(", ")}`);
    return { ...base, lane: "direct", kind, reasons, trivial: kind === "chore" && anchors.includes("file path"), ...ungated };
  }
  // Without a gate a named change with its rules stated (or only one new input) is ready to build.
  const concrete = concreteChangeKind(text) !== undefined || (signals.namedChange === "settled" && Boolean(options.gateOff));
  // A new feature with no concrete target or stated behaviour leaves its real decisions open
  // (who, limits, failure handling, compatibility). Without a task gate nothing else asks them.
  // A bare "I want…" counts only when it names a command or flag ("I'd like `gw verify --history`…");
  // "I want to bump the version in package.json to 2.0.0" is a chore.
  const namesSurface = /`[^`]+`|(?:^|\s)--[a-z][\w-]*/i.test(text);
  const settledValue = targets.length > 0 && /\b(?:to|=)\s*(?:`[^`]+`|"[^"]+"|'[^']+'|v?\d[\w.-]*)/i.test(text);
  // A wish names a surface only with a command or flag, or when it leaves the value open:
  // "I want to bump the version in package.json to 2.0.0" settles it and is a plain change.
  const wishSurface = WISH_FOR_SURFACE.test(text) && (namesSurface || !settledValue);
  const openSurface = (NEW_SURFACE.test(text) || CAPABILITY.test(text) || wishSurface) && behaviourDetail(text) < 3;
  // Only without a gate: under hooks.taskGate = "auto" the user chose "my request approves it".
  // "Update the version in package.json to 2.0.0": a named file and the value it should end up with (settledValue).
  // A wish ("it would be good to warn me when…") says what the user wants, not how it behaves; the
  // file it names is where the change goes. Only a settled value makes it a plain change.
  if (kind === "feature" && options.gateOff && signals.namedChange !== "open" && saysTheResult(text)) {
    return { ...base, lane: "direct", kind, reasons: ["small feature whose result the request states"], concrete: true, approvesAnyScope: true, ...ungated };
  }
  if (kind === "feature" && (((!concrete || wishSurface) && !settledValue) || openSurface) && options.gateOff) {
    reasons.push(openSurface && concrete ? "new command or surface whose behaviour the request does not describe" : "new feature that the request does not fully specify");
    return { ...base, lane: "spec", kind, reasons, concrete };
  }
  if (options.autoApproveAll) {
    reasons.push(options.gateOff ? `concrete ${kind}` : `concrete ${kind}: the request approves it (hooks.taskGate=auto); only sensitive files still ask`);
    return { ...base, lane: "direct", kind, reasons, concrete, approvesAnyScope: true, ...ungated };
  }
  if (concrete && options.autoApproveConcrete) {
    reasons.push(`fully specified ${kind}: the prompt approves a narrow, non-sensitive scope`);
    return { ...base, lane: "direct", kind, reasons, concrete };
  }
  reasons.push(`concrete ${kind} (${classification.kind}, risk ${classification.risk}): scope needs the user's approval`);
  return { ...base, lane: "confirm", kind, reasons, concrete };
}

/** Questions specific to the request and grounded in the code retrieval found; never a generic "confirm scope". */
function clarifyingQuestions(text: string, vague: string[], pointers: TriagePointer[]): TriageQuestion[] {
  const questions: TriageQuestion[] = [];
  const files = [...new Map(pointers.map(pointer => [pointer.path, pointer])).values()].slice(0, 3);
  if (files.length) {
    questions.push({
      question: "Which part should change?",
      options: [...files.map(pointer => `${pointer.path} (${pointer.signature.replace(/\s*[{(].*$/, "").slice(0, 60)})`), "Something else (describe it)"],
    });
  } else {
    questions.push({ question: "Which file, command or component should change?", options: ["Name the file or command", "Describe the user-visible behaviour instead"] });
  }
  const speed = vague.some(term => /faster|optimi/.test(term));
  questions.push({
    question: "What outcome counts as done?",
    options: speed
      ? ["A measurable speed-up (give the target and how to measure it)", "Less resource use (memory, tokens, I/O)", "Something else"]
      : ["Fix a specific incorrect behaviour (describe what happens and what should)", "Change or add user-visible behaviour (describe it)", "Restructure the code without changing behaviour", "Something else"],
  });
  if (!/\b(?:test|tests|breaking|compatib|api)\b/i.test(text)) {
    questions.push({ question: "May existing behaviour or output change for users?", options: ["Yes, if the result is clearly better", "No, keep it backward compatible"] });
  }
  return questions.slice(0, 3);
}

/** The instruction the prompt hook adds for a lane, or undefined when the lane needs none. */
export function triageInstruction(triage: Triage, session: { host: string; sessionId: string }): string | undefined {
  switch (triage.lane) {
    case "direct":
      if (triage.ungated) {
        return `GraphWard triage: concrete ${triage.kind}${triage.anchors.length ? ` (${triage.anchors.slice(0, 3).join(", ")})` : ""}. Make the change directly. Run only the specific tests you need (not the whole suite).`;
      }
      if ((triage.kind === "feature" || triage.kind === "refactor") && triage.approvesAnyScope) {
        return `GraphWard triage: concrete ${triage.kind}${triage.anchors.length ? ` (${triage.anchors.slice(0, 3).join(", ")})` : ""}. Your request approves it: make the change directly, no proposal or approval question needed. GraphWard records the scope from the files you edit; only sensitive files (.claude, .github, auth, secrets, migrations, gw.config, lockfiles) stop for approval. Run only the specific tests you need (not the whole suite); Stop runs the affected tests.`;
      }
      if (triage.kind === "feature" || triage.kind === "refactor") {
        return `GraphWard triage: fully specified ${triage.kind} (${triage.anchors.slice(0, 3).join(", ")}). Your request approves it: make the change directly, no proposal or approval question needed. GraphWard records the scope from the files you edit while it stays within 6 non-sensitive files (a wider or sensitive change stops for approval). Run only the specific tests you need (not the whole suite); Stop runs the affected tests.`;
      }
      return `GraphWard triage: concrete ${triage.kind}${triage.anchors.length ? ` (${triage.anchors.slice(0, 3).join(", ")})` : ""}. Make the change directly; GraphWard scopes it from this request and verifies the affected tests when you finish. No proposal or verification command is needed: run only the specific tests you need (not the whole suite); Stop runs the affected tests.`;
    case "spec":
      return [
        `GraphWard triage: do not edit files yet. This is a new feature the request does not fully specify (${triage.reasons.join("; ")}). The user has not said how it should behave (inputs, output, errors, limits, edge cases); guessing those is how a feature gets built twice. Settle them with the user through the spec_session tool:`,
        SPEC_SESSION_STEPS,
        "Only after the user's final yes, build it from the confirmed decisions in this same turn. Skip the questions only if the user said not to ask.",
      ].join("\n");
    case "clarify":
      return [
        `GraphWard triage: this change request is underspecified (${triage.reasons.join("; ")}). Before editing, settle it with the spec_session tool, starting from these decisions (adjust the options to what you find; drop any the repository answers):`,
        ...triage.questions.map((question, index) => `${index + 1}. ${question.question} Options: ${question.options.join(" | ")}`),
        `Loop: ${SPEC_SESSION_STEPS}`,
        triage.ungated
          ? "Then proceed with the confirmed decisions in this same turn."
          : "Then proceed with the confirmed decisions in this same turn: they settle the scope, so no separate approval question is needed unless GraphWard blocks a sensitive file.",
      ].join("\n");
    case "confirm":
      return `GraphWard triage: concrete ${triage.kind}; its scope needs the user's approval. Inspect only what you need to define the scope, call propose_task_contract (host ${session.host}, sessionId ${session.sessionId}), then in this same turn call AskUserQuestion with the returned challenge in the question text and an "Approve scope" option, and continue implementing once approved. Do not end your turn to ask for approval. Include every file the change needs (GraphWard suggests missing ones); directly linked files can be added later automatically. Run only the specific tests you need; Stop runs the affected tests.`;
    case "answer":
      // Issue-style statements ("Each file is opened twice on Windows…") name no request; without a
      // line the agent never considers specifying first, and with "do not edit" it would stall fixes.
      return triage.unclear
        ? "GraphWard triage: this reads as a statement, not a clear request. If it reports wrong behaviour, fix it directly. If it asks for new behaviour it does not spell out (inputs, output, errors, limits), settle that with the spec_session tool before editing. If it is a question, answer it."
        : undefined;
    default:
      return undefined;
  }
}
