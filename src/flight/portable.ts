/**
 * A session handoff that leaves this checkout (TKT-025). The packet in `.graphward/flight/` names
 * the changed files but holds none of the changes and never reaches another clone. This one is a
 * file: the commit the work started from, the uncommitted changes as a git patch, what the user
 * asked and answered, and each recorded check with the commit and file contents it ran on. The
 * receiver sees a check as recorded only when their files are the ones it ran on.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hostEnv } from "../process/host-env.js";
import { runProcess } from "../process/index.js";
import { scanContent } from "../manifest/secrets-scan.js";
import { TracePrivacyPolicy } from "../runtime/privacy-policy.js";
import { readUserWords } from "../spec/answers.js";
import { changedFiles, describeUncovered, hashContent, hashFiles, isGitWorkTree, readRecords } from "../verify/index.js";

export interface HandoffCheck {
  verdict: "pass" | "fail";
  commands: string[];
  ranAt: string;
  /** HEAD when the check ran. */
  commit: string | null;
  /** The files that differed from that commit, with the sha256 of the bytes that were checked. */
  files: Record<string, string>;
  /** Set when the check passed for part of the change only: what it says nothing about. */
  notCovered?: string;
}

export interface PortableHandoff {
  kind: "graphward-handoff";
  schemaVersion: 2;
  id: string;
  createdAt: string;
  base: { commit: string; branch?: string };
  note?: string;
  intent?: string;
  /** What the user wrote in the session, secrets and email addresses removed. */
  request?: string[];
  answers?: Array<{ question: string; answer: string }>;
  changes: { files: string[]; patch?: string; encoding?: "utf8" | "base64"; sha256?: string };
  /** Changed files that are not in the patch, with the reason. */
  leftOut: Array<{ path: string; reason: string }>;
  checks: HandoffCheck[];
}

/** A check as it stands in this checkout: `recorded` when its files are the ones here now. */
export interface CheckStatus extends HandoffCheck { status: "recorded" | "stale"; reason?: string }

export interface PortableOptions {
  note?: string;
  intent?: string;
  /** Only these changed files. */
  files?: string[];
  /** The packet's own path, never part of its patch. */
  out?: string;
  /** Leave out what the user wrote and answered. */
  withoutRequest?: boolean;
  /** Include files whose changes look like they hold a secret. Files named like secrets stay out. */
  force?: boolean;
}

const RECEIVED = ".graphward/flight/received-handoff.json";
const MAX_CHECKS = 5;
const MAX_PATCH_BYTES = 20 * 1024 * 1024;
const MAX_BUFFER = 64 * 1024 * 1024;
const SECRET_FILE = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[^/]*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials(?:\.[^/]*)?|secrets?(?:\.(?:json|ya?ml|toml|env|txt))?)$|\.(?:pem|key|p12|pfx|keystore)$/i;
/** Files that change what an agent, a git hook or an install runs: worth a look before starting one. */
const RUNS_ON_ITS_OWN = /^(?:\.claude|\.cursor|\.codex|\.gemini|\.husky|\.githooks|\.vscode|\.github\/(?:workflows|hooks))\/|(?:^|\/)(?:\.mcp\.json|package\.json|\.envrc)$/;

const slash = (file: string) => file.replace(/\\/g, "/").replace(/^\.\//, "");
const clip = (text: string, max: number) => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };
const sha256 = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");

async function git(root: string, args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ ok: boolean; out: string; err: string }> {
  const result = await runProcess({ command: "git", args, cwd: root, timeoutMs: 60_000, maxBuffer: MAX_BUFFER, input: options.input, env: options.env ? { ...hostEnv(), ...options.env } : undefined });
  return { ok: result.exitCode === 0, out: result.stdout, err: result.stderr };
}

/** The last session's messages and answers, without the secrets and addresses a person may paste. */
async function userWords(root: string): Promise<{ request: string[]; answers: Array<{ question: string; answer: string }> }> {
  const all = await readUserWords(root).catch(() => undefined) ?? [];
  const session = all[all.length - 1]?.session;
  const words = all.filter(entry => entry.session === session);
  const policy = new TracePrivacyPolicy({ maxPayloadBytes: 8_000 });
  const clean = (text: string) => String(policy.sanitizeValue(text));
  return {
    request: words.flatMap(entry => entry.kind === "prompt" ? [clean(entry.text)] : []).slice(-10),
    answers: words.flatMap(entry => entry.kind === "ask" ? [{ question: clean(entry.question), answer: clean(entry.answer) }] : []).slice(-20),
  };
}

/**
 * The uncommitted changes to `files` as one patch, built in a temporary index and object store so
 * neither the user's staged changes nor the repository's objects are touched. Prefixes are fixed
 * because `diff.noprefix` in a user's config makes a patch `git apply` cannot read.
 */
async function patchOf(root: string, files: string[]): Promise<Buffer> {
  if (!files.length) return Buffer.alloc(0);
  const scratch = await mkdtemp(path.join(os.tmpdir(), "gw-handoff-"));
  try {
    const objects = path.resolve(root, (await git(root, ["rev-parse", "--git-path", "objects"])).out.trim());
    await mkdir(path.join(scratch, "objects"));
    const env = { GIT_INDEX_FILE: path.join(scratch, "index"), GIT_OBJECT_DIRECTORY: path.join(scratch, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    const run = async (args: string[], input?: string) => {
      const result = await git(root, args, { env, input });
      if (!result.ok) throw new Error(`git ${args[0]} failed while packing the changes: ${clip(result.err, 300)}`);
      return result.out;
    };
    await run(["read-tree", "HEAD"]);
    const known = new Set((await run(["ls-files", "-z", "--full-name"])).split("\0"));
    // Staged as new and deleted since: in neither HEAD nor the working tree, so nothing to pack.
    const present: string[] = [];
    for (const file of files) if (known.has(file) || await lstat(path.join(root, file)).then(() => true, () => false)) present.push(file);
    if (!present.length) return Buffer.alloc(0);
    await run(["--literal-pathspecs", "add", "-A", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], present.join("\0"));
    const output = path.join(scratch, "changes.patch");
    await run(["diff", "--cached", "--binary", "--full-index", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", `--output=${output}`, "HEAD"]);
    return await readFile(output);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** Why a changed file must not travel, or undefined when it may. */
async function reasonToLeaveOut(root: string, file: string, force: boolean): Promise<string | undefined> {
  if (file.endsWith("/")) return "a separate git repository";
  if (SECRET_FILE.test(file)) return "named like a file that holds secrets";
  if (force) return undefined;
  const content = await readFile(path.join(root, file), "utf8").catch(() => "");
  const found = scanContent(content, file).findings.find(item => item.severity !== "medium");
  return found ? `line ${found.line} looks like a secret (${found.pattern}); --force includes it` : undefined;
}

export async function createPortableHandoff(root: string, options: PortableOptions = {}): Promise<PortableHandoff> {
  if (!await isGitWorkTree(root)) throw new Error("A portable handoff needs a git repository.");
  const head = (await git(root, ["rev-parse", "--verify", "HEAD"])).out.trim();
  if (!head) throw new Error("A portable handoff needs a first commit to start from.");
  // Paths below are relative to `root`, git's own to the repository's top directory.
  if ((await git(root, ["rev-parse", "--show-prefix"])).out.trim()) throw new Error("Run the handoff from the repository's top directory.");
  const branch = (await git(root, ["symbolic-ref", "--short", "-q", "HEAD"])).out.trim();

  const only = options.files?.length ? new Set(options.files.map(slash)) : undefined;
  const own = options.out ? slash(path.relative(root, path.resolve(root, options.out))) : undefined;
  const changed = (await changedFiles(root)).map(slash).filter(file => file !== own && (!only || only.has(file))).sort();
  const files: string[] = [];
  const leftOut: PortableHandoff["leftOut"] = [];
  for (const file of changed) {
    const reason = await reasonToLeaveOut(root, file, options.force ?? false);
    if (reason) leftOut.push({ path: file, reason }); else files.push(file);
  }
  const patch = await patchOf(root, files);
  if (patch.length > MAX_PATCH_BYTES) throw new Error(`The uncommitted changes are ${Math.round(patch.length / 1024 / 1024)} MB; commit them, or name the files to hand over with --files.`);
  const text = patch.toString("utf8");
  const readable = Buffer.from(text, "utf8").equals(patch);

  const words = options.withoutRequest ? undefined : await userWords(root);
  const checks = (await readRecords(root)).slice(0, MAX_CHECKS).map(record => ({
    verdict: record.verdict,
    commands: record.commands.map(item => clip(item.command, 300)),
    ranAt: record.createdAt,
    commit: record.head,
    files: Object.fromEntries(Object.entries(record.files).map(([file, value]) => [file, typeof value === "string" ? value : value.hash])),
    ...(record.affectedSelection?.uncovered ? { notCovered: clip(describeUncovered(record.affectedSelection.uncovered), 400) } : {}),
  }));
  const createdAt = new Date().toISOString();
  return {
    kind: "graphward-handoff",
    schemaVersion: 2,
    id: `handoff-${sha256(`${createdAt}${head}${text}`).slice(0, 12)}`,
    createdAt,
    base: { commit: head, ...(branch ? { branch } : {}) },
    ...(options.note ? { note: options.note } : {}),
    ...(options.intent ? { intent: options.intent } : {}),
    ...(words?.request.length ? { request: words.request } : {}),
    ...(words?.answers.length ? { answers: words.answers } : {}),
    changes: { files, ...(patch.length ? { patch: readable ? text : patch.toString("base64"), encoding: readable ? "utf8" as const : "base64" as const, sha256: sha256(patch) } : {}) },
    leftOut,
    checks,
  };
}

/** Writes the packet as JSON, or as Markdown when the path ends in .md. */
export async function writePortableHandoff(root: string, handoff: PortableHandoff, out: string): Promise<string> {
  const target = path.resolve(root, out);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, /\.md$/i.test(target) ? renderHandoffMarkdown(handoff) : `${JSON.stringify(handoff, null, 2)}\n`, "utf8");
  return target;
}

const isText = (value: unknown): value is string => typeof value === "string";
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

/** Reads a version 2 packet, or a version 1 one, which holds no changes, commit or file hashes. */
export async function readPortableHandoff(file: string): Promise<PortableHandoff | { version1: Record<string, unknown> }> {
  let value: Record<string, unknown>;
  try { value = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>; } catch (error) {
    throw new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? `No handoff at ${file}.` : `${file} is not a handoff packet (a Markdown handoff is for people; load the JSON one).`);
  }
  if (value?.schemaVersion === 1 && isText(value.sessionId)) return { version1: value };
  const packet = value as unknown as PortableHandoff;
  const valid = packet?.kind === "graphward-handoff" && packet.schemaVersion === 2 && isText(packet.id) && isText(packet.createdAt)
    && isText(packet.base?.commit) && /^[0-9a-f]{40,64}$/.test(packet.base.commit)
    && [packet.note, packet.intent, packet.base.branch].every(item => item === undefined || isText(item))
    && isTextList(packet.changes?.files) && (packet.changes.patch === undefined || isText(packet.changes.patch))
    && (packet.request === undefined || isTextList(packet.request))
    && (packet.answers === undefined || (Array.isArray(packet.answers) && packet.answers.every(item => isText(item?.question) && isText(item?.answer))))
    && Array.isArray(packet.leftOut) && packet.leftOut.every(item => isText(item?.path) && isText(item?.reason))
    && Array.isArray(packet.checks) && packet.checks.every(check => isTextList(check?.commands) && isText(check.ranAt) && (check.verdict === "pass" || check.verdict === "fail") && (check.commit === null || isText(check.commit)) && !!check.files && typeof check.files === "object");
  if (!valid) throw new Error(`${file} is not a handoff packet this version of GraphWard can read.`);
  return packet;
}

/** Whether a file has the checked text with other line endings: git writes CRLF on one machine and LF on another. */
async function sameButLineEndings(root: string, file: string, hash: string): Promise<boolean> {
  try {
    const lf = (await readFile(path.join(root, file), "latin1")).replace(/\r\n/g, "\n");
    return [lf, lf.replace(/\n/g, "\r\n")].some(text => hashContent(Buffer.from(text, "latin1")) === hash);
  } catch { return false; }
}

/**
 * Each check against this checkout. It counts as recorded when the files here are exactly the ones
 * it ran on: the commit's own files plus the changed ones with the same bytes. So a check survives
 * a commit of the changes it covered, and never survives any other change.
 */
export async function checkStatuses(root: string, checks: HandoffCheck[], ownPath?: string): Promise<CheckStatus[]> {
  const own = ownPath ? slash(path.relative(root, path.resolve(root, ownPath))) : undefined;
  const untracked = (await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).out.split("\0").filter(Boolean);
  const out: CheckStatus[] = [];
  for (const check of checks) {
    const stale = (reason: string) => out.push({ ...check, status: "stale", reason });
    if (!check.commit || !/^[0-9a-f]{40,64}$/.test(check.commit)) { stale("it was recorded without a commit"); continue; }
    const short = check.commit.slice(0, 7);
    const diff = await git(root, ["diff", "--name-only", "--no-renames", "-z", check.commit, "--"]);
    if (!diff.ok) { stale(`it ran on commit ${short}, which this clone does not have`); continue; }
    const differs = [...new Set([...diff.out.split("\0").filter(Boolean), ...untracked])].filter(file => file !== own && !file.startsWith(".graphward/"));
    const here = await hashFiles(root, Object.keys(check.files).filter(file => !path.isAbsolute(file) && !slash(file).split("/").includes(".."))).catch(() => ({} as Record<string, string>));
    const other: string[] = [];
    for (const [file, hash] of Object.entries(check.files)) if (here[file] !== hash && !(here[file] && await sameButLineEndings(root, file, hash))) other.push(file);
    const changed = [...new Set([...differs.filter(file => !(file in check.files)), ...other])].sort();
    if (changed.length) stale(`it ran on commit ${short} with other contents of ${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ` and ${changed.length - 3} more` : ""}`);
    else out.push({ ...check, status: "recorded" });
  }
  return out;
}

export interface LoadedHandoff { handoff: PortableHandoff; applied: string[]; checks: CheckStatus[]; review: string[] }

/**
 * Applies the packet's changes and keeps it for the next agent session. Nothing is written when any
 * of its files has local changes or the patch does not fit: the message says which, and what to do.
 */
export async function loadPortableHandoff(root: string, file: string): Promise<LoadedHandoff> {
  const source = path.resolve(root, file);
  const handoff = await readPortableHandoff(source);
  if ("version1" in handoff) throw new Error("This is a version 1 handoff: it names files but holds no changes. Read it with `graphward handoff get`, or ask for one made with `graphward handoff create --out <file>`.");
  if (!await isGitWorkTree(root) || (await git(root, ["rev-parse", "--show-prefix"])).out.trim()) throw new Error("Load the handoff from the top directory of a clone of the same repository.");
  let applied: string[] = [];
  if (handoff.changes.patch) {
    const patch = Buffer.from(handoff.changes.patch, handoff.changes.encoding === "base64" ? "base64" : "utf8");
    if (sha256(patch) !== handoff.changes.sha256) throw new Error("The changes in this handoff do not match their checksum; the file was edited or cut short. Ask for a new one.");
    const scratch = await mkdtemp(path.join(os.tmpdir(), "gw-handoff-"));
    try {
      const patchFile = path.join(scratch, "changes.patch");
      await writeFile(patchFile, patch);
      // What the patch really touches, not what the packet says it does.
      const listed = await git(root, ["apply", "--numstat", "-z", patchFile]);
      if (!listed.ok) throw new Error(`The changes in this handoff are not a readable patch: ${clip(listed.err, 200)}`);
      applied = listed.out.split("\0").filter(Boolean).map(line => line.split("\t").slice(2).join("\t")).sort();
      const secret = applied.filter(item => SECRET_FILE.test(item) || /^\.graphward\//i.test(item));
      if (secret.length) throw new Error(`Nothing was applied: a handoff may not write ${secret.join(", ")}.`);
      const local = new Set(await changedFiles(root));
      const clash = applied.filter(item => local.has(item));
      if (clash.length) throw new Error(`Nothing was applied: ${clash.join(", ")} ${clash.length === 1 ? "has" : "have"} uncommitted changes here. Commit or stash them, then load the handoff again.`);
      const fits = await git(root, ["apply", "--check", "--whitespace=nowarn", patchFile]);
      if (!fits.ok) {
        const known = (await git(root, ["cat-file", "-e", `${handoff.base.commit}^{commit}`])).ok;
        const short = handoff.base.commit.slice(0, 7);
        throw new Error(`Nothing was applied: the changes start from commit ${short}${handoff.base.branch ? ` on ${handoff.base.branch}` : ""} and do not fit the files here. ${known ? `Check out ${short} (or a branch that has it)` : `This clone does not have ${short}: fetch it first, or ask the sender to push it`}, then load the handoff again.`);
      }
      const done = await git(root, ["apply", "--whitespace=nowarn", patchFile]);
      if (!done.ok) throw new Error(`git could not apply the changes: ${clip(done.err, 300)}`);
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }
  const { patch: _patch, ...changes } = handoff.changes;
  await mkdir(path.dirname(path.join(root, RECEIVED)), { recursive: true });
  await writeFile(path.join(root, RECEIVED), `${JSON.stringify({ ...handoff, changes, applied, source: slash(path.relative(root, source)) }, null, 2)}\n`, "utf8");
  return { handoff, applied, checks: await checkStatuses(root, handoff.checks, source), review: applied.filter(item => RUNS_ON_ITS_OWN.test(item)) };
}

const checkLine = (check: HandoffCheck & Partial<CheckStatus>) => `${check.verdict !== "pass" ? "FAILED" : check.notCovered ? `passed for part of the change (not covered: ${clip(check.notCovered, 400)})` : "passed"}: \`${clip(check.commands.join(" && "), 300) || "no command"}\`${check.commit ? ` on ${check.commit.slice(0, 7)}` : ""}${check.status === "stale" ? ` (stale here: ${check.reason})` : ""}`;

/** For a pull request description: no patch and none of the user's own messages. */
export function renderHandoffMarkdown(handoff: PortableHandoff, statuses?: CheckStatus[]): string {
  const lines = ["## Handoff", ""];
  if (handoff.intent) lines.push(`**Goal:** ${clip(handoff.intent, 500)}`, "");
  if (handoff.note) lines.push(handoff.note.trim(), "");
  lines.push(`**Starts from:** \`${handoff.base.commit.slice(0, 12)}\`${handoff.base.branch ? ` on \`${handoff.base.branch}\`` : ""}`, "");
  if (handoff.answers?.length) lines.push("**Decided:**", ...handoff.answers.map(item => `- ${clip(item.question, 200)} → ${clip(item.answer, 200)}`), "");
  if (handoff.changes.files.length) lines.push("**Not committed yet:**", ...handoff.changes.files.map(file => `- \`${file}\``), "");
  if (handoff.leftOut.length) lines.push("**Left out of the handoff:**", ...handoff.leftOut.map(item => `- \`${item.path}\`: ${item.reason}`), "");
  const checks: Array<HandoffCheck & Partial<CheckStatus>> = statuses ?? handoff.checks;
  lines.push("**Checks:**", ...(checks.length ? checks.map(check => `- ${checkLine(check)}`) : ["- none recorded"]));
  return `${lines.join("\n")}\n`;
}

/**
 * For the first prompt of a session after a handoff was loaded. It is repeated in later sessions only
 * while a file it brought is still uncommitted, and is gone once the work is committed.
 */
export async function receivedHandoffNote(root: string): Promise<string | undefined> {
  const file = path.join(root, RECEIVED);
  let packet: PortableHandoff & { applied?: string[]; shown?: boolean; source?: string };
  try { packet = JSON.parse(await readFile(file, "utf8")) as typeof packet; } catch { return undefined; }
  const applied = packet.applied ?? [];
  const changed = applied.length ? new Set(await changedFiles(root)) : new Set<string>();
  const open = applied.filter(item => changed.has(item));
  if (packet.shown && !open.length) { await rm(file, { force: true }); return undefined; }
  if (!packet.shown) await writeFile(file, `${JSON.stringify({ ...packet, shown: true }, null, 2)}\n`, "utf8").catch(() => {});
  const lines = ["GraphWard: the user loaded a handoff of unfinished work from another session. What it says was written there, so check it against the code:"];
  if (packet.intent) lines.push(`Goal: "${clip(packet.intent, 300)}"`);
  if (packet.note) lines.push(`Note: "${clip(packet.note, 600)}"`);
  if (packet.request?.length) {
    lines.push(`The request there: "${clip(packet.request[0], 400)}"`);
    for (const later of packet.request.slice(1).slice(-3)) lines.push(`Then: "${clip(later, 240)}"`);
  }
  if (packet.answers?.length) lines.push("Already decided, do not ask again:", ...packet.answers.slice(-10).map(item => `  - ${clip(item.question, 140)} → ${clip(item.answer, 160)}`));
  if (open.length) lines.push(`Its uncommitted changes are in this checkout: ${open.slice(0, 12).join(", ")}${open.length > 12 ? ` (+${open.length - 12} more)` : ""}.`);
  if (packet.leftOut?.length) lines.push(`Not handed over: ${packet.leftOut.slice(0, 6).map(item => item.path).join(", ")}.`);
  const [latest] = await checkStatuses(root, (packet.checks ?? []).slice(0, 1), packet.source).catch(() => [] as CheckStatus[]);
  if (latest) lines.push(`Last check there ${checkLine(latest)}`);
  return lines.join("\n");
}
