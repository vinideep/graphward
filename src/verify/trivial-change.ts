/**
 * Comment- and blank-line-only changes cannot change behaviour, so the Stop hook does not build and
 * run tests for them (a one-word typo fix in a comment cost ~100 s of build and tests).
 *
 * A file counts as trivially changed only when two independent checks agree:
 *  1. every added or removed line (git diff -U0) is blank or starts with a comment marker, and
 *  2. the file equals its HEAD version once comments and insignificant whitespace are removed by a
 *     string-aware scanner.
 * Check 2 catches a comment marker that changes code (`/*` and `*` + `/` wrapped around code); check 1
 * guards against scanner mistakes on syntax it does not model (e.g. `//` inside a regex literal).
 * Anything unsure (new, deleted or binary files, unknown languages, no git) counts as a real change.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { runProcess } from "../process/index.js";

interface Syntax {
  line: string[];
  block?: [string, string];
  quotes: string[];
  /** Indentation is significant (Python): keep leading whitespace. */
  indent: boolean;
}

const C_LIKE: Syntax = { line: ["//"], block: ["/*", "*/"], quotes: ['"', "'", "`"], indent: false };
const HASH: Syntax = { line: ["#"], quotes: ['"', "'"], indent: false };
const SYNTAX: Record<string, Syntax> = {
  ".ts": C_LIKE, ".tsx": C_LIKE, ".mts": C_LIKE, ".cts": C_LIKE, ".js": C_LIKE, ".jsx": C_LIKE, ".mjs": C_LIKE, ".cjs": C_LIKE,
  ".java": C_LIKE, ".kt": C_LIKE, ".go": C_LIKE, ".rs": C_LIKE, ".c": C_LIKE, ".h": C_LIKE, ".cc": C_LIKE, ".cpp": C_LIKE,
  ".hpp": C_LIKE, ".cs": C_LIKE, ".swift": C_LIKE, ".scala": C_LIKE,
  ".py": { line: ["#"], quotes: ['"""', "'''", '"', "'"], indent: true },
  ".rb": HASH, ".sh": HASH,
};

/** Removes comments outside string literals, then normalises whitespace. */
export function stripComments(source: string, syntax: Syntax): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const quote = syntax.quotes.find(q => source.startsWith(q, i));
    if (quote) {
      let j = i + quote.length;
      while (j < source.length && !source.startsWith(quote, j)) j += source[j] === "\\" ? 2 : 1;
      j = Math.min(source.length, j + quote.length);
      out += source.slice(i, j);
      i = j;
      continue;
    }
    if (syntax.line.some(marker => source.startsWith(marker, i))) {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (syntax.block && source.startsWith(syntax.block[0], i)) {
      const end = source.indexOf(syntax.block[1], i + syntax.block[0].length);
      // Keep a separator so `a/* x */b` does not become `ab`.
      out += " ";
      i = end < 0 ? source.length : end + syntax.block[1].length;
      continue;
    }
    out += source[i++];
  }
  return out.split("\n")
    .map(line => syntax.indent ? line.replace(/\s+$/, "") : line.trim().replace(/\s+/g, " "))
    .filter(line => line.trim() !== "")
    .join("\n");
}

const COMMENT_LINE = /^\s*(?:$|\/\/|\/\*|\*|#)/;

async function git(root: string, args: string[]): Promise<string | null> {
  const result = await runProcess({ command: "git", args, cwd: root, maxBuffer: 20 * 1024 * 1024 });
  return result.exitCode === 0 ? result.stdout : null;
}

export async function isCommentOnlyChange(root: string, file: string): Promise<boolean> {
  const syntax = SYNTAX[path.extname(file).toLowerCase()];
  if (!syntax) return false;
  const diff = await git(root, ["diff", "-U0", "--no-color", "--no-ext-diff", "HEAD", "--", file]);
  if (!diff) return false; // untracked, unchanged against HEAD or no git: not provably trivial
  const changed = diff.split("\n").filter(line => /^[+-]/.test(line) && !/^(?:\+\+\+|---) /.test(line));
  if (!changed.length || /^Binary files/m.test(diff)) return false;
  if (!changed.every(line => COMMENT_LINE.test(line.slice(1)))) return false;
  const before = await git(root, ["show", `HEAD:./${file.replace(/\\/g, "/")}`]);
  if (before === null) return false;
  let after: string;
  try { after = await readFile(path.join(root, file), "utf8"); } catch { return false; }
  return stripComments(before, syntax) === stripComments(after, syntax);
}

/** The subset of `files` whose changes are comments or blank lines only. */
export async function commentOnlyChanges(root: string, files: string[]): Promise<Set<string>> {
  const results = await Promise.all(files.map(async file => [file, await isCommentOnlyChange(root, file).catch(() => false)] as const));
  return new Set(results.filter(([, trivial]) => trivial).map(([file]) => file));
}

/**
 * Whether a proposed Edit/MultiEdit (old → new replacements on `file`) changes only comments or
 * whitespace. Applied in memory before the edit happens, so PreToolUse can skip the edit context
 * for a typo fix in a comment. Any doubt (missing or ambiguous text, unknown syntax) is false.
 */
export async function proposedEditIsCommentOnly(root: string, file: string, edits: Array<{ old_string?: unknown; new_string?: unknown; replace_all?: unknown }>): Promise<boolean> {
  const syntax = SYNTAX[path.extname(file).toLowerCase()];
  if (!syntax || !edits.length) return false;
  let before: string;
  try { before = await readFile(path.join(root, file), "utf8"); } catch { return false; }
  let after = before;
  for (const edit of edits) {
    if (typeof edit.old_string !== "string" || typeof edit.new_string !== "string" || !edit.old_string) return false;
    const at = after.indexOf(edit.old_string);
    if (at < 0) return false;
    after = edit.replace_all === true ? after.split(edit.old_string).join(edit.new_string) : after.slice(0, at) + edit.new_string + after.slice(at + edit.old_string.length);
  }
  return after !== before && stripComments(before, syntax) === stripComments(after, syntax);
}
