/**
 * Which of many affected tests to run first. A change to a module half the project imports selects
 * dozens of test files (38–46 for a rename or a signature change in this repository). Stop ran them
 * all, hit its time budget and reported "not verified": a minute's wait that proved nothing.
 *
 * With more than FOCUS_ABOVE test files, Stop runs the ones that name what changed, at least one for
 * every changed file, and the rest run in the background (startWiderRun in hooks/index.ts), where a
 * failure is reported at the next prompt or Stop.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { runProcess } from "../process/index.js";

/** Up to this many selected test files all run at once. */
export const FOCUS_ABOVE = 8;
/** At most this many of the tests that name the change, per changed source file. */
const PER_FILE = 3;

const DECLARED = /\b(?:function\*?|class|interface|type|enum|const|let|var|def|fn|func|struct|trait)\s+([A-Za-z_$][\w$]*)/g;
const FLAG = /(?:^|[\s"'`(,[])(--[a-z][\w-]{2,})/g;
/** Names distinctive enough that a test containing one is about it: camelCase, snake_case, digits or 8+ letters. */
const distinctive = (name: string) => name.startsWith("--") || /[a-z][A-Z]|_|\d/.test(name) || name.length >= 8;

export interface ChangedNames {
  /** Declared, or flags written, on a changed line. */
  changed: Set<string>;
  /** Changed source file -> the top-level declarations its changed lines sit in. */
  enclosing: Map<string, Set<string>>;
}

function collect(text: string, pattern: RegExp, into: Set<string>): void {
  for (const match of text.matchAll(pattern)) if (distinctive(match[1])) into.add(match[1]);
}

/** The names a change touches, from `git diff HEAD`; a new file counts as changed throughout. */
export async function changedNames(root: string, files: string[]): Promise<ChangedNames> {
  const names: ChangedNames = { changed: new Set(), enclosing: new Map() };
  await Promise.all(files.map(async file => {
    const enclosing = new Set<string>();
    names.enclosing.set(file, enclosing);
    const diff = await runProcess({ command: "git", args: ["diff", "-U0", "--no-color", "--no-ext-diff", "HEAD", "--", file], cwd: root, maxBuffer: 20 * 1024 * 1024 });
    if (diff.exitCode !== 0 || !diff.stdout) {
      const text = await readFile(path.join(root, file), "utf8").catch(() => "");
      collect(text, DECLARED, names.changed);
      return;
    }
    for (const line of diff.stdout.split("\n")) {
      if (/^(?:\+\+\+|---) /.test(line)) continue;
      if (line.startsWith("@@")) collect(line.replace(/^@@.*?@@/, ""), DECLARED, enclosing);
      else if (/^[+-]/.test(line)) { collect(line.slice(1), DECLARED, names.changed); collect(line.slice(1), FLAG, names.changed); }
    }
  }));
  return names;
}

/** How often `text` contains one of the names as a whole word. */
function mentions(text: string, names: Iterable<string>): number {
  let count = 0;
  for (const name of names) {
    for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
      if (!/[\w$]/.test(text[at + name.length] ?? "") && !/[\w$]/.test(text[at - 1] ?? "")) count++;
    }
  }
  return count;
}

/** Words of a path that say what it is about ("src/verify/index.ts" -> verify). */
const topic = (file: string) => new Set(file.toLowerCase().replace(/\.[^/]*$/, "").split(/[^a-z0-9]+/).filter(word => word.length > 2 && !["src", "lib", "app", "test", "tests", "spec", "index"].includes(word)));

/**
 * The tests to run first. `perFile` maps each changed source file to the tests that reach it, nearest
 * ones only where it has any; `changedFiles` may include tests, which always run. Every key of
 * `perFile` keeps at least one test.
 */
export async function focusTests(root: string, perFile: Record<string, string[]>, changedFiles: string[]): Promise<string[]> {
  const all = [...new Set(Object.values(perFile).flat())];
  const names = await changedNames(root, Object.keys(perFile));
  const texts = new Map(await Promise.all(all.map(async test => [test, await readFile(path.join(root, test), "utf8").catch(() => "")] as const)));
  const direct = new Map(all.map(test => [test, mentions(texts.get(test)!, names.changed)]));
  const chosen = new Set(all.filter(test => changedFiles.includes(test)));
  // Files with the fewest tests choose first, so a shared test can serve the files with many.
  for (const [file, tests] of Object.entries(perFile).sort((a, b) => a[1].length - b[1].length || a[0].localeCompare(b[0]))) {
    if (tests.includes(file)) continue; // a changed test: already in
    const words = topic(file);
    const near = (test: string) => [...topic(test)].filter(word => words.has(word)).length;
    const enclosing = new Map(tests.map(test => [test, mentions(texts.get(test)!, names.enclosing.get(file) ?? [])]));
    const ranked = [...tests].sort((a, b) => direct.get(b)! - direct.get(a)! || near(b) - near(a) || enclosing.get(b)! - enclosing.get(a)! || a.localeCompare(b));
    const about = ranked.filter(test => direct.get(test)! > 0).slice(0, PER_FILE);
    if (about.length) about.forEach(test => chosen.add(test));
    else if (!tests.some(test => chosen.has(test))) chosen.add(ranked[0]);
  }
  return [...chosen].sort();
}
