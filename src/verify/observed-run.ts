/**
 * A test run the agent made itself, seen by the host's post-tool event, that can stand in for the
 * run Stop would start. Plain agents often run the covering tests right after their edit; Stop then
 * ran them again, which made small bug fixes and renames 60–105 s slower than without GraphWard.
 *
 * The output and exit status come from the host, not from the agent, so they are observed facts.
 * The rules are strict, because a run accepted here skips Stop's own run:
 * - the output must contain a test summary with passes and no failures (a `| tail` hides the exit
 *   status, the summary does not);
 * - commands are chained only with `&&`, so an earlier failing step stops the chain; a build step
 *   may not be piped, because a pipe hides its failure and the tests would then run old code;
 * - every non-lint step Stop would run is present: each build step as written, and the tests as
 *   either the required command itself or the same runner naming every selected test file;
 * - the files Stop would verify still have the bytes they had when the run finished.
 * Lint is not required: a lint-only failure is already a notice at Stop, never a block.
 */
import path from "node:path";

export interface ObservedRun {
  command: string;
  /** Changed source files and their content hashes when the run finished. */
  hashes: Record<string, string>;
  at: string;
}

const FAILURE = /(?:^|\s)#\s*fail\s+[1-9]|ℹ\s*fail\s+[1-9]|\b[1-9]\d*\s+(?:failed|failing|errors?)\b|^FAIL\b|^--- FAIL|test result: FAILED|npm ERR!|\berror TS\d+|Traceback \(most recent call last\)|AssertionError/m;
const PASS: RegExp[] = [
  /(?:^|\n)\s*(?:#|ℹ)\s*pass\s+[1-9]\d*[\s\S]*?(?:#|ℹ)\s*fail\s+0\b/, // node --test (TAP or spec reporter)
  /\bTests?\s+\d+\s+passed\b/, // vitest
  /\bTests:\s+\d+\s+passed\b/, // jest
  /=+[^=\n]*\b\d+\s+passed\b[^=\n]*=+/, // pytest
  /^ok\s+\S+/m, // go test
  /test result: ok\./, // cargo
  /\b\d+\s+passing\b/, // mocha
  /\bRan \d+ tests? in [\d.]+s\s+OK\b/, // unittest
];

/** True when `output` shows a test summary with passing tests and no failure marker. */
export function testSummaryPassed(output: string): boolean {
  if (!output || FAILURE.test(output)) return false;
  return PASS.some(pattern => pattern.test(output));
}

/** The text of a host tool response (stdout and stderr), or "" when it carries none. */
export function responseText(response: unknown): string {
  if (typeof response === "string") return response;
  if (!response || typeof response !== "object") return "";
  const value = response as Record<string, unknown>;
  return ["stdout", "stderr", "output", "result"].map(key => typeof value[key] === "string" ? value[key] as string : "").filter(Boolean).join("\n");
}

/** Whether the host says the command ran to completion in the foreground without failing. */
export function responseSucceeded(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const value = response as Record<string, unknown>;
  if (value.success === false || value.interrupted === true || value.is_error === true) return false;
  if (typeof value.exit_code === "number" && value.exit_code !== 0) return false;
  if (typeof value.exitCode === "number" && value.exitCode !== 0) return false;
  if (value.backgroundTaskId || value.background_task_id) return false;
  return true;
}

/**
 * Splits a shell command into `&&`-joined steps. Undefined for anything else at the top level
 * (`;`, `||`, a lone `&`, a newline, a subshell or command substitution): their failures do not stop
 * the chain, so the run proves nothing about the steps before them.
 */
export function andChain(command: string): Array<{ text: string; piped: boolean }> | undefined {
  const steps: Array<{ text: string; piped: boolean }> = [];
  let current = "";
  let piped = false;
  let quote: string | undefined;
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    const next = command[index + 1];
    if (quote) { current += char; if (char === quote) quote = undefined; else if (char === "\\" && quote === '"') current += command[++index] ?? ""; continue; }
    if (char === "'" || char === '"') { quote = char; current += char; continue; }
    if (char === "\\") { current += char + (command[++index] ?? ""); continue; }
    if (char === "`" || (char === "$" && next === "(") || char === "(" || char === ")") return undefined;
    if (char === "\n" || char === ";") { if (char === "\n" && !current.trim() && !steps.length) continue; return undefined; }
    if (char === "&" && next === "&") { steps.push({ text: current.trim(), piped }); current = ""; piped = false; index++; continue; }
    if (char === "&" && (command[index - 1] === ">" || next === ">")) { current += char; continue; } // 2>&1, &>
    if (char === "&") return undefined;
    if (char === "|" && next === "|") return undefined;
    if (char === "|") { piped = true; current += char; continue; }
    current += char;
  }
  if (quote) return undefined;
  steps.push({ text: current.trim(), piped });
  return steps.every(step => step.text) ? steps : undefined;
}

const words = (text: string) => (text.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map(word => word.replace(/^(['"])(.*)\1$/, "$2"));
/** A step without its output plumbing: what runs, not where its output goes. */
const command = (text: string) => text.split(/\s\|\s?|\|/)[0].replace(/\s+\d?>&\d\b|\s+&>\s*\S+|\s+\d?>\s*\/dev\/null\b/g, "").replace(/\s+/g, " ").trim();
const relative = (root: string, file: string) => (path.isAbsolute(file) ? path.relative(root, file) : file).replace(/\\/g, "/").replace(/^\.\//, "");

/** The runner part of a narrowed test step: its words before the first selected test file. */
function runnerOf(step: string, tests: Set<string>, root: string): string | undefined {
  const parts = words(step);
  const first = parts.findIndex(word => tests.has(relative(root, word)));
  return first > 0 ? parts.slice(0, first).join(" ") : undefined;
}

/**
 * Whether the agent's `observed` command ran everything Stop's plan would run.
 * `plan` is the planned commands; `required` the project's required checks; `replacements` maps a
 * required test command to the narrowed one that stands in for it; `tests` the selected test files.
 */
export function commandCovers(root: string, observed: string, plan: { commands: string[]; tests: string[]; replacements?: Record<string, string | null> }, required: string[], isLint: (command: string) => boolean): boolean {
  const chain = andChain(observed);
  if (!chain) return false;
  let steps = chain.map(step => ({ ...step, text: command(step.text) }));
  // A leading `cd <project root>` changes nothing; any other directory makes paths ambiguous.
  while (steps.length && /^cd\s/.test(steps[0].text)) {
    const target = words(steps[0].text)[1] ?? "";
    if (path.resolve(root, target) !== path.resolve(root)) return false;
    steps = steps.slice(1);
  }
  const tests = new Set(plan.tests);
  for (const planned of plan.commands.filter(item => !isLint(item))) {
    // The required test command itself runs every test, so it covers its narrowed stand-in.
    const original = Object.entries(plan.replacements ?? {}).find(([, narrowed]) => narrowed === planned)?.[0];
    if (original && steps.some(step => step.text === command(original))) continue;
    let position = -1;
    for (const part of planned.split(/\s*&&\s*/).map(command)) {
      const runner = runnerOf(part, tests, root);
      if (runner) {
        const needed = words(part).map(word => relative(root, word)).filter(word => tests.has(word));
        const index = steps.findIndex((step, at) => at > position && runnerOf(step.text, tests, root) === runner && needed.every(test => words(step.text).some(word => relative(root, word) === test)));
        if (index < 0) return false;
        position = index;
      } else {
        // A build or other non-test step: present as written, after the previous one, and not piped.
        const index = steps.findIndex((step, at) => at > position && step.text === part && !step.piped);
        if (index < 0) return false;
        position = index;
      }
    }
  }
  return required.length > 0;
}
