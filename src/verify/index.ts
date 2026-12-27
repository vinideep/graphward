/**
 * Verification receipts.
 *
 * The Stop hook previously decided "was this change validated?" by regex-matching
 * the agent's shell history. That was defeatable to the point of being theatre:
 * `rm -rf build`, `ls build`, `cat x.test.mjs` and `git commit -m "add tests"`
 * all matched, so an agent satisfied the gate within its first few tool calls,
 * permanently, for the whole session. It also credited FAILING commands, because
 * the host's Bash payload carries no success flag.
 *
 * A receipt replaces belief with evidence. `runVerification` actually executes
 * the project's own check commands, records their real exit codes, and binds the
 * result to the exact bytes it verified — a sha256 per changed file. A receipt
 * only satisfies the gate while every one of those files still hashes the same,
 * so editing a file after validating it invalidates the receipt automatically.
 *
 * Changed files come from `git status --porcelain` rather than the hook's own
 * bookkeeping, so edits made via `sed -i`, `patch`, a subagent, or any tool the
 * PostToolUse matcher never saw are still covered.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, readFile, writeFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { readSharedFile } from "../process/replace-file.js";
import { runProcess } from "../process/index.js";
import { hostEnv } from "../process/host-env.js";
import { parseGitStatusPaths } from "./git-paths.js";
import { quoteFileArguments, resolveRuntimeInvocation } from "../runtime/invocation.js";
import { narrowableCommand, scriptTemplate, type NarrowableCommand } from "./test-commands.js";
import { clearProgress, markRunning, passedChecks, savePassedCheck } from "./progress.js";
import { isTestFile } from "./impact.js";
import { buildsBefore, delegatesToPackages, hasPythonTests, isPlaceholderTest, projectPackages, type PackageManifest, type ProjectPackage } from "../workspaces.js";
export { runningVerification } from "./progress.js";

export const RECEIPT_SCHEMA_VERSION = 3;
const MISSING_FILE_HASH = "missing";
const RECEIPT_DIR = ".graphward/.verify";
const RECORD_FILE = "verification-records.json";
const LEGACY_RECEIPT_FILE = "receipts.json";
const MAX_RECEIPTS = 20;
/** Set for check commands: the project whose verification they are part of. */
export const VERIFYING_ENV = "GRAPHWARD_VERIFYING";
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

export interface CommandRun {
  command: string;
  exitCode: number;
  durationMs: number;
  /** Tail of combined output, for the failure message. Truncated. */
  outputTail?: string;
  timedOut?: boolean;
  error?: string;
  executable?: string;
  args?: string[];
  /** Set when this pass was reused from an interrupted run on identical bytes, configuration and runtime. */
  passedAt?: string;
}

export interface VerificationRecord {
  schemaVersion: number;
  createdAt: string;
  /** git HEAD at verification time, or null outside a repo. */
  head: string | null;
  commands: CommandRun[];
  /** relative path -> sha256 of the bytes that were verified. */
  files: Record<string, { hash: string; provenance?: 'human' | 'agent' | 'unknown' } | string>; // updated in task 5 later, keep compat string
  /**
   * False when git could not enumerate the change set, so `files` is not a
   * Git change set. Non-Git projects bind receipts to enumerated product files.
   */
  gitAvailable: boolean;
  verdict: "pass" | "fail";
  verificationHash?: string;
  provenance?: 'human' | 'agent' | 'unknown';
  provenanceAssurance?: "declared";
  mode?: "baseline" | "impact";
  plannedCommands?: string[];
  skippedCommands?: string[];
  selectionReason?: string;
  changedDuringChecks?: string[];
  projectRoot?: string;
  checkSpecificationHash?: string;
  runtimeGeneration?: string;
  requiredCommands?: string[];
  requiredChecksSatisfied?: boolean;
  executionSpecification?: { plannedCommands: string[]; timeoutMs: number; mode: "baseline" | "impact"; selectedArgs?: string[]; affectedTests?: string[]; affectedDepth?: number };
  /** Present when an affected-scope selection replaced the full test command. */
  affectedSelection?: { tests: string[]; perFile: Record<string, string[]>; maxDepth: number; testCommand: string; excluded?: string[];
    /** Set when only the tests closest to the change ran: how many test files the full selection has. */
    focusedFrom?: number;
    /** Changed files these tests say nothing about. A run with any of them is never a full pass. */
    uncovered?: UncoveredChange;
    /** Selected test files left out because the agent's own run had just passed them on the same bytes. */
    agentPassed?: string[];
    /** Required test command -> the narrowed command that stood in for it, or null when it has no affected test. */
    replacements?: Record<string, string | null>;
    /** Outside Git: the passing record this change was measured against, so the chain covers every file. */
    baseline?: string };
  executionSpecificationHash?: string;
  /** "background": the wider affected run the Stop hook started after the direct tests passed. */
  origin?: "background" | "early";
}

/** Set on the detached `gw verify` the Stop hook starts for the wider affected tests. */
export const VERIFY_ORIGIN_ENV = "GRAPHWARD_VERIFY_ORIGIN";

/** @deprecated Use VerificationRecord instead */
export type Receipt = VerificationRecord;

export interface VerifyOptions {
  /** Explicit commands to run. Overrides detection. */
  commands?: string[];
  timeoutMs?: number;
  mode?: "baseline" | "impact";
  impactOnly?: boolean;
  /**
   * hooks.verifyScope = "affected": replace the project test command with only the graph-selected
   * tests when the selection provably covers every changed source file; otherwise run the full
   * baseline. Unlike explicit `mode: "impact"`, an incomplete selection never fails or skips.
   */
  affected?: boolean;
  /** With `affected`: refuse (throw) instead of falling back to the full baseline. Used inside hooks. */
  affectedOnly?: boolean;
  changedFiles?: string[];
  provenance?: 'human' | 'agent' | 'unknown';
  /** Total time for all commands together; `timeoutMs` still bounds each one. */
  budgetMs?: number;
  /** Reuse checks an interrupted run already passed on identical inputs (default true). */
  resume?: boolean;
  /** Stops the running check and its child processes. */
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  /** With `affected`: import depth for test selection (default hooks.affectedTestDepth, else 2). */
  affectedDepth?: number;
  /** With `affected`: when many tests are selected, run the ones that name the change (see focus.ts). */
  affectedFocus?: boolean;
  /** With `affected`: selected test files not to run again (see observed-run.ts testsAlreadyPassed). */
  affectedSkip?: string[];
  /** Run the tests that can be found even when some changed files have none, and record those as uncovered. */
  affectedPartial?: boolean;
  origin?: "background" | "early";
}

// ---------------------------------------------------------------------------
// Hashing and change detection
// ---------------------------------------------------------------------------

export function hashContent(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

async function hashFile(root: string, relPath: string): Promise<string | null> {
  try {
    const canonicalRoot = await realpath(root);
    const target = await realpath(path.resolve(root, relPath));
    const relative = path.relative(canonicalRoot, target);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) throw new Error(`Verification file resolves outside the project: ${relPath}`);
    return hashContent(await readFile(target));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function git(root: string, args: string[]): Promise<string | null> {
  const result = await runProcess({ command: "git", args, cwd: root, maxBuffer: 10 * 1024 * 1024 });
  return result.exitCode === 0 ? result.stdout : null;
}

/**
 * Files modified relative to HEAD, including untracked. NUL porcelain preserves
 * literal path bytes and includes both names in a rename.
 *
 * `-uall` is essential: the default collapses an untracked directory to a single
 * `src/` entry, so a brand-new source file would never be seen — and the gate
 * would pass a change it never verified.
 */
/** True when `root` is inside a Git work tree, so an empty change set means "clean", not "unknown". */
export async function isGitWorkTree(root: string): Promise<boolean> {
  return (await git(root, ["rev-parse", "--is-inside-work-tree"]))?.trim() === "true";
}

/** Files changed since HEAD, relative to `root`, which may be a folder inside its repository. */
export async function changedFiles(root: string): Promise<string[]> {
  // Git names files from the top of the repository.
  const prefix = existsSync(path.join(root, ".git")) ? "" : (await git(root, ["rev-parse", "--show-prefix"]))?.trim() ?? "";
  const porcelain = await git(root, ["status", "--porcelain=v1", "-z", "-uall", ...(prefix ? ["--", "."] : [])]);
  if (porcelain === null) return [];
  return parseGitStatusPaths(porcelain).filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length))
    .filter((file) => file !== ".graphward" && !file.startsWith(".graphward/"));
}

// ---------------------------------------------------------------------------
// Command discovery
// ---------------------------------------------------------------------------

/**
 * pytest from the project's own virtual environment when it has one. Coding agents are usually
 * started outside it, where a bare `pytest` is missing or belongs to another environment.
 */
function projectPytest(root: string): string {
  return environmentPytest(root) ?? "pytest";
}

function environmentPytest(root: string): string | undefined {
  for (const environment of [".venv", "venv"]) {
    const at = (file: string) => path.join(root, environment, file);
    if (process.platform === "win32") {
      if (existsSync(at("Scripts/pytest.exe")) && existsSync(at("Scripts/python.exe"))) return `${environment}\\Scripts\\pytest`;
      continue;
    }
    // A moved, copied or half-deleted environment still has the script, but not the Python it names.
    if (!existsSync(at("bin/pytest")) || !existsSync(at("bin/python"))) continue;
    try {
      const [first, second = ""] = readFileSync(at("bin/pytest"), "utf8").split("\n", 2);
      const interpreters = [/^#!\s*(\/\S+)/.exec(first)?.[1], /^'{3}exec' (?:"([^"]+)"|(\S+))/.exec(second)?.slice(1).find(Boolean)];
      if (interpreters.every(file => !file || existsSync(file))) return `${environment}/bin/pytest`;
    } catch { /* unreadable: not usable either */ }
  }
  return undefined;
}

/** pytest for a package: from its own environment, else from the project's. */
function packagePytest(root: string, dir: string): string {
  const own = environmentPytest(path.join(root, dir)), shared = own ? undefined : environmentPytest(root);
  return own ?? (shared ? path.join(path.relative(path.join(root, dir), root), shared) : "pytest");
}

/** Each package's own test command, run in its folder. */
export async function packageTestCommands(root: string, packages?: ProjectPackage[]): Promise<string[]> {
  const commands: string[] = [];
  for (const { dir, manifest, markers } of packages ?? await projectPackages(root)) {
    // A folder name the shell would read as something else is left alone.
    if (!/^[\w@.+/-]+$/.test(dir) || dir.startsWith("-")) continue;
    const add = (command: string) => commands.push(`cd ${dir} && ${command}`);
    const test = manifest?.scripts?.test;
    if (typeof test === "string" && test && !isPlaceholderTest(test)) add("npm test");
    if (markers.some(name => /\.(?:toml|py|cfg|txt|ini)$/.test(name) && name !== "Cargo.toml") && await hasPythonTests(path.join(root, dir))) add(packagePytest(root, dir));
    if (markers.includes("Cargo.toml")) add("cargo test");
    if (markers.includes("go.mod")) add("go test ./...");
    if (markers.includes("Gemfile") && existsSync(path.join(root, dir, "spec"))) add("bundle exec rspec");
  }
  return commands;
}

/** The project's own check commands, in the order they should run. */
export async function detectCheckCommands(root: string): Promise<string[]> {
  const commands: string[] = [];
  try {
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    // Prefer a single aggregate check when the project defines one.
    for (const key of ["check", "ci"]) {
      if (scripts[key]) return [`npm run ${key}`];
    }
    for (const key of ["typecheck", "type-check", "lint", "test"]) {
      if (scripts[key] && !(key === "test" && isPlaceholderTest(scripts[key]))) commands.push(key === "test" ? "npm test" : `npm run ${key}`);
    }
    // A root that only lints or type-checks leaves the tests to its packages.
    if (commands.length > 0) return commands.includes("npm test") ? commands : [...commands, ...await packageTestCommands(root)];
  } catch { /* not a node project */ }

  for (const [marker, cmd] of [
    ["pyproject.toml", projectPytest(root)],
    ["setup.cfg", projectPytest(root)],
    ["tox.ini", projectPytest(root)],
    ["Cargo.toml", "cargo test"],
    ["go.mod", "go test ./..."],
    ["Gemfile", "bundle exec rspec"],
  ] as const) {
    try { await readFile(path.join(root, marker), "utf8"); return [cmd]; } catch { /* next */ }
  }
  return packageTestCommands(root);
}

/**
 * A `{files}` command template that runs only the given test files, from configuration
 * (`hooks.affectedTestCommand`) or a recognised single-runner `test` script. Undefined means
 * affected-scope verification is unavailable and the full baseline runs.
 */
export async function affectedTestCommand(root: string): Promise<string | undefined> {
  try {
    const { loadGwConfig } = await import("../config/index.js");
    const configured = (await loadGwConfig(root)).hooks?.affectedTestCommand;
    if (typeof configured === "string" && configured.includes("{files}")) return configured;
  } catch { /* fall through to detection */ }
  try {
    const script = (JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts?.test ?? "";
    return scriptTemplate(script);
  } catch { /* not a node project */ }
  return undefined;
}

/** Includes every auto-detection input and configured checks, even when commands were explicit. */
export async function checkSpecificationHash(root: string): Promise<string> {
  const inputs: Record<string, string> = {};
  for (const file of ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", ".graphward/gw.config.json", "pyproject.toml", "setup.cfg", "tox.ini", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum", "Gemfile", "Gemfile.lock"]) inputs[file] = (await hashFile(root, file)) ?? MISSING_FILE_HASH;
  return hashContent(JSON.stringify({ inputs, detectedCommands: await detectCheckCommands(root), runtimeGeneration: resolveRuntimeInvocation().generation }));
}

export async function requiredCheckCommands(root: string): Promise<string[]> {
  const { loadGwConfig } = await import("../config/index.js");
  const configured = (await loadGwConfig(root)).hooks?.verifyCommands;
  return Array.isArray(configured) && configured.length && configured.every(command => typeof command === "string") ? configured as string[] : detectCheckCommands(root);
}

export async function verificationScopeIdentity(root: string, files: string[]): Promise<string> {
  const hashes: Record<string, string> = {};
  for (const file of [...new Set(files)].sort()) hashes[file] = (await hashFile(root, file)) ?? MISSING_FILE_HASH;
  return hashContent(JSON.stringify({projectRoot:await realpath(root),head:(await git(root,["rev-parse","HEAD"]))?.trim() ?? null,files:hashes,checkSpecificationHash:await checkSpecificationHash(root)}));
}

// ---------------------------------------------------------------------------
// Receipt storage
// ---------------------------------------------------------------------------

function recordPath(root: string): string {
  return path.join(root, RECEIPT_DIR, RECORD_FILE);
}

function legacyReceiptPath(root: string): string {
  return path.join(root, RECEIPT_DIR, LEGACY_RECEIPT_FILE);
}

function validRecord(value: unknown): value is VerificationRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as VerificationRecord;
  if (record.schemaVersion === 2 || record.schemaVersion === RECEIPT_SCHEMA_VERSION) {
    const { verificationHash, ...payload } = record;
    if (typeof verificationHash !== "string" || verificationHash !== hashContent(JSON.stringify(payload))) return false;
    if (typeof record.projectRoot !== "string") return false;
    if (record.schemaVersion === RECEIPT_SCHEMA_VERSION && (typeof record.checkSpecificationHash !== "string" || typeof record.runtimeGeneration !== "string")) return false;
    if (record.schemaVersion === RECEIPT_SCHEMA_VERSION && (!Array.isArray(record.requiredCommands) || typeof record.requiredChecksSatisfied !== "boolean" || !record.executionSpecification || record.executionSpecificationHash !== hashContent(JSON.stringify(record.executionSpecification)))) return false;
  }
  return ([1, 2, RECEIPT_SCHEMA_VERSION].includes(record.schemaVersion))
    && (record.verdict === "pass" || record.verdict === "fail")
    && typeof record.createdAt === "string" && Number.isFinite(Date.parse(record.createdAt))
    && record.files !== null && typeof record.files === "object" && !Array.isArray(record.files)
    && Array.isArray(record.commands) && record.commands.every((run) => run && typeof run.command === "string" && Number.isInteger(run.exitCode))
    && (record.verdict !== "pass" || (record.commands.length > 0 && record.commands.every((run) => run.exitCode === 0 && !run.timedOut && !run.error)));
}

export async function readRecords(root: string): Promise<VerificationRecord[]> {
  try {
    const parsed = JSON.parse(await readSharedFile(recordPath(root))) as unknown;
    return Array.isArray(parsed) ? parsed.filter(validRecord) : [];
  } catch {
    try {
      const parsed = JSON.parse(await readFile(legacyReceiptPath(root), "utf8")) as unknown;
      return Array.isArray(parsed) ? parsed.filter(validRecord) : [];
    } catch {
      return [];
    }
  }
}

/** @deprecated Use readRecords instead */
export const readReceipts = readRecords;

async function ensureGitignored(root: string): Promise<void> {
  const gitignorePath = path.join(root, ".graphward", ".gitignore");
  let existing = "";
  try { existing = await readFile(gitignorePath, "utf8"); } catch { /* new file */ }
  if (!existing.includes(".verify/")) {
    await mkdir(path.dirname(gitignorePath), { recursive: true });
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    await writeFile(gitignorePath, `${existing}${prefix}.verify/\n`, "utf8");
  }
}

export async function writeRecord(root: string, record: VerificationRecord): Promise<void> {
  await ensureGitignored(root);
  const all = [record, ...(await readRecords(root))].slice(0, MAX_RECEIPTS);
  const { writeProtectedFile } = await import("../manifest/lock.js");
  await writeProtectedFile(root, recordPath(root), JSON.stringify(all, null, 2));
}

/** @deprecated Use writeRecord instead */
export const writeReceipt = writeRecord;

// ---------------------------------------------------------------------------
// Coverage check — the question the Stop gate actually asks
// ---------------------------------------------------------------------------

export interface CoverageResult {
  covered: boolean;
  /** Files with no passing receipt matching their current bytes. */
  uncovered: string[];
  agentOnly?: boolean;
  record?: VerificationRecord;
  /** @deprecated Use record instead */
  receipt?: VerificationRecord;
}

/**
 * Is there a passing receipt whose recorded digests still match the CURRENT bytes
 * of every file in `files`? Hash equality is the whole point: a receipt earned
 * before an edit cannot vouch for the file after it.
 */
export async function coverageFor(root: string, files: string[]): Promise<CoverageResult> {
  if (files.length === 0) return { covered: true, uncovered: [] };
  const current = new Map<string, string>();
  for (const file of files) current.set(file, (await hashFile(root, file)) ?? MISSING_FILE_HASH);
  const records = await readRecords(root);
  const canonicalRoot = await realpath(root);
  const currentHead = (await git(root, ["rev-parse", "HEAD"]))?.trim() ?? null;
  const specification = await checkSpecificationHash(root);
  const runtimeGeneration = resolveRuntimeInvocation().generation;
  const matches = (record: VerificationRecord) => record.verdict === "pass"
    && record.schemaVersion === RECEIPT_SCHEMA_VERSION && record.projectRoot === canonicalRoot && record.head === currentHead
    && record.requiredChecksSatisfied === true
    && record.checkSpecificationHash === specification && record.runtimeGeneration === runtimeGeneration
    && [...current].every(([file, hash]) => {
    const value = record.files[file];
    return (typeof value === "string" ? value : value?.hash) === hash;
  });
  const covering = records.filter(matches);
  if (covering.length) {
    const record = covering[0];
    return { covered: true, uncovered: [], agentOnly: !covering.some((r) => r.provenance === "human"), record, receipt: record };
  }
  const latest = records.find((record) => record.verdict === "pass" && !record.affectedSelection?.uncovered);
  const uncovered = [...current].filter(([file, hash]) => {
    const value = latest?.files[file];
    return (typeof value === "string" ? value : value?.hash) !== hash;
  }).map(([file]) => file);
  return { covered: false, uncovered };
}

/**
 * Whether running `record`'s checks again would see exactly what they saw: the same commit, checks and
 * GraphWard build, every file it recorded unchanged (one put back since then is a change too), and
 * `files`, today's changed files, all among them.
 */
export async function sameInputs(root: string, record: VerificationRecord, files: string[], matters: (file: string) => boolean = () => true): Promise<boolean> {
  if (record.schemaVersion !== RECEIPT_SCHEMA_VERSION || record.projectRoot !== await realpath(root) || record.head !== ((await git(root, ["rev-parse", "HEAD"]))?.trim() ?? null)
    || record.checkSpecificationHash !== await checkSpecificationHash(root) || record.runtimeGeneration !== resolveRuntimeInvocation().generation) return false;
  const hashes = Object.fromEntries(Object.entries(record.files).map(([file, value]) => [file, typeof value === "string" ? value : value.hash]));
  return !(await differingFiles(root, [...new Set([...files, ...Object.keys(hashes)])].filter(matters), hashes)).length;
}

/**
 * The latest run (background runs that failed aside), when it passed for part of the change
 * (`affectedSelection.uncovered`) and would see the same again. It vouches for nothing; it only saves running it again.
 */
export async function currentPartialPass(root: string, files: string[]): Promise<VerificationRecord | undefined> {
  for (const record of await readRecords(root)) {
    if (record.verdict === "pass" && record.affectedSelection?.uncovered && await sameInputs(root, record, files)) return record;
    // A wider background run that failed is reported on its own; the direct tests still passed.
    if (record.origin !== "background") return undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Running verification
// ---------------------------------------------------------------------------

/** Any sign that tests ran: then a missing program is something a test called, and the failure is real. */
const TESTS_RAN = /^\s*(?:not )?ok \d+\b|^# (?:tests|pass|fail) \d|\b\d+ (?:passed|failed|passing|failing|errors?)\b|\b\d+ (?:examples?|failures?)\b|AssertionError|^\s*\d+\) |^Failing tests:|^FAILED\b|^={3,}|^\s*(?:✓|✔|✕|✖|×|PASS|FAIL)\s/m;

/**
 * The programs a shell line needs before its tests can run, and what a wrapper starts:
 * `cd a && X=1 uv run pytest -q` needs cd, uv and pytest. Whatever follows `;`, `||` or `|` runs
 * after the tests, also when they failed, so its absence explains nothing.
 */
function programsOf(line: string): string[] {
  return line.split(/\|\||[;|]/)[0].split("&&").flatMap(step => {
    const words = step.trim().split(/\s+/).map(word => word.replace(/^["']|["']$/g, ""));
    while (words.length && (/^\w+=/.test(words[0]) || /^(?:cross-env|env|exec|time)$/.test(words[0]))) words.shift();
    const wrapped = /^(?:uv|poetry|pipenv|pdm|hatch|rye)$/.test(words[0] ?? "") && words[1] === "run" ? words[2]
      : /(?:^|[\\/])python[\d.]*$/.test(words[0] ?? "") && words[1] === "-m" ? words[2]
      : /^(?:bundle|npx)$/.test(words[0] ?? "") ? words.slice(1).find(word => word !== "exec" && !word.startsWith("-")) : undefined;
    return [words[0], wrapped].filter((word): word is string => !!word);
  });
}

/**
 * The program a check needed and this machine does not have, when that is why the check failed. Such
 * a run says nothing about the code. Hiding a real failure would be worse than reporting a missing
 * tool as one, so it must be the check's own program (in the command, or in the package script the
 * package manager printed before it), and nothing may show that tests ran.
 */
export function missingRunner(run: Pick<CommandRun, "command" | "exitCode" | "outputTail">): string | undefined {
  if (run.exitCode === 0 || !run.outputTail || TESTS_RAN.test(run.outputTail)) return undefined;
  const PROGRAM = "((?:\\.?venv\\/bin\\/)?[\\w.@+-]+)";
  const SHELL = "^(?:[^\\s:]*sh: )?(?:line \\d+: |\\d+: )?";
  const forms: Array<[pattern: RegExp, anyExitCode?: true]> = [
    [new RegExp(`${SHELL}${PROGRAM}: (?:command )?not found\\s*$`)],
    [new RegExp(`${SHELL}${PROGRAM}: .*bad interpreter`)],
    [new RegExp(`${SHELL}${PROGRAM}: cannot execute: required file not found`)],
    [/^(?:bundler: |zsh: )?command not found: ([\w.@+-]+)\s*$/],
    // These report a missing program with an ordinary exit code.
    [/^Command not found: ([\w.@+-]+)\s*$/, true],
    [/^'([\w.@+-]+)' is not recognized as an internal or external command/, true],
    [/^error: Failed to spawn: `([\w.@+-]+)`/, true],
    [/npx canceled due to missing packages and no YES option: \["([\w.-]+)@/, true],
    [/python[\d.]*(?:\.exe)?: No module named ([\w-]+)\s*$/, true],
  ];
  const started = new Set(programsOf(run.command));
  const packageManager = /(?:^|&&\s*)(?:npm|pnpm|yarn|bun)\s/.test(run.command);
  for (const raw of run.outputTail.split("\n")) {
    const line = raw.trimEnd();
    for (const [pattern, anyExitCode] of forms) {
      const name = pattern.exec(line)?.[1];
      if (name && started.has(name) && (anyExitCode || run.exitCode === 127 || run.exitCode === 126)) return name;
    }
    // npm and pnpm print the script as "> vitest run", yarn as "$ vitest run".
    const script = packageManager ? /^[>$] (.+)$/.exec(line)?.[1] : undefined;
    if (script) for (const program of programsOf(script)) started.add(program);
  }
  return undefined;
}

async function runOne(root: string, command: string, timeoutMs: number, args?: string[], signal?: AbortSignal): Promise<CommandRun> {
  const started = Date.now();
  // Verification commands are explicitly configured project commands. Invoke
  // the platform shell as an argument-array process so all subprocesses still
  // flow through the shared timeout/output/error contract.
  const shell = process.platform === "win32"
    // With /s cmd.exe drops the first and the last quote: the outer pair, not the command's own.
    ? { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], windowsVerbatimArguments: true }
    : { command: "/bin/sh", args: ["-c", command] };
  const request = args ? { command: process.execPath, args } : shell;
  // A verification launched from inside a Node test process inherits NODE_TEST_CONTEXT, and a
  // nested `node --test` then skips every file and exits 0: a "pass" that ran nothing.
  // Variables Claude Code sets for hooks only are dropped too: at Stop they made a project's test
  // fail that passes in every shell (a tool under test took this project for its own).
  const { NODE_TEST_CONTEXT: _nestedTestContext, CLAUDE_PROJECT_DIR: _hookProject, CLAUDE_ENV_FILE: _hookEnvFile, CLAUDE_PLUGIN_ROOT: _hookPlugin, ...env } = hostEnv();
  // GraphWard writes `npx vitest run <files>` itself. Without the project's node_modules, npx would
  // download the newest version unasked and run the tests with that.
  const ownNpx = /(?:^|&&\s*)npx (?:vitest run|jest --runTestsByPath)\s/.test(command) ? { npm_config_yes: "false" } : {};
  // A check that itself verifies this project must not wait for the run it belongs to.
  const result = await runProcess({ ...request, cwd: root, timeoutMs, maxBuffer: 20 * 1024 * 1024, env: { ...env, ...ownNpx, [VERIFYING_ENV]: await realpath(root) }, signal });
  return {
    command,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    error: result.error,
    executable: result.command,
    args: result.args,
    durationMs: Date.now() - started,
    outputTail: outputTail(`${result.stdout}${result.stderr}`, result.exitCode),
  };
}

/**
 * The end of a command's output, followed by the names of any failing tests. Reports show only
 * the last lines, and for a long run that is the summary ("# fail 1"), not which test failed, so a
 * flaky failure could not be identified afterwards.
 */
export function outputTail(output: string, exitCode: number): string | undefined {
  const tail = output.slice(-800);
  if (exitCode === 0) return tail || undefined;
  const lines = output.split("\n");
  const failing: string[] = [];
  for (let index = 0; index < lines.length && failing.length < 5; index += 1) {
    const line = lines[index];
    // node --test (TAP), vitest/jest, pytest.
    const name = /^\s*not ok \d+ - (.+)$/.exec(line)?.[1] ?? /^\s*(?:FAIL|✕|×)\s+(.+)$/.exec(line)?.[1] ?? /^FAILED\s+(.+)$/.exec(line)?.[1];
    if (!name || /^test\/.*\.test\.\w+$/.test(name.trim()) && failing.length) continue;
    const at = lines.slice(index + 1, index + 12).findIndex(item => /^\s*(?:error|Error|AssertionError|expected|Expected)\b/.test(item.trim()));
    let error = at < 0 ? undefined : lines[index + 1 + at].trim();
    // TAP writes a multi-line message as a YAML block: "error: |-" and the text indented below it.
    if (error && /^error: [|>][-+]?$/.test(error)) {
      const indent = lines[index + 1 + at].search(/\S/);
      const text: string[] = [];
      for (const line of lines.slice(index + 2 + at, index + 32 + at)) {
        if (line.trim() && line.search(/\S/) <= indent) break;
        if (line.trim()) text.push(line.trim());
      }
      error = `error: ${text.slice(0, 6).join(" ")}`;
    }
    failing.push(`- ${name.trim().slice(0, 160)}${error ? `\n    ${error.slice(0, 300)}` : ""}`);
  }
  if (!failing.length) return tail || undefined;
  const summary = `Failing tests:\n${[...new Set(failing)].join("\n")}`;
  return `${tail.trimEnd()}\n${summary}`;
}

export interface VerifyResult {
  record: VerificationRecord;
  /** @deprecated Use record instead */
  receipt: VerificationRecord;
  /** True when there was nothing to verify (no commands discovered). */
  noCommands: boolean;
}

// Directory names never walked outside Git: dependencies, build output and caches.
const NON_GIT_IGNORED_DIRS = new Set([".git", ".graphward", "node_modules", "dist", "build", "coverage", ".venv", "__pycache__", ".next"]);

/** True for a directory holding its own Git repository (`.git` dir, or a `.git` file for worktrees/submodules). */
async function hasOwnGit(dir: string): Promise<boolean> {
  try { await lstat(path.join(dir, ".git")); return true; } catch { return false; }
}

/** The Git repositories up to two folders below `root`, for a project folder that holds several. */
export async function nestedRepositories(root: string, relative = "", depth = 2): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || NON_GIT_IGNORED_DIRS.has(entry.name)) continue;
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (await hasOwnGit(path.join(root, rel))) found.push(rel);
    else if (depth > 1) found.push(...await nestedRepositories(root, rel, depth - 1));
  }
  return found;
}

/**
 * Files Git considers part of a nested repository: tracked (including deleted
 * from the worktree) plus untracked-but-not-ignored, so that repo's own
 * .gitignore applies. Null when Git cannot enumerate it.
 */
async function nestedRepoFiles(root: string, relative: string): Promise<string[] | null> {
  const result = await runProcess({
    command: "git", args: ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    cwd: path.join(root, relative), maxBuffer: 64 * 1024 * 1024,
  });
  if (result.exitCode !== 0) return null;
  const out: string[] = [];
  for (const file of new Set(result.stdout.split("\0").filter(Boolean))) {
    const rel = `${relative}/${file}`;
    try {
      // Regular files only: symlinks may resolve outside the project and gitlinks are directories.
      if (!(await lstat(path.join(root, rel))).isFile()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Tracked but deleted: keep it so the deletion is bound as "missing".
    }
    out.push(rel);
  }
  return out;
}

async function walkNonGitFiles(root: string, relative: string, out: string[]): Promise<void> {
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    // Dirents come from lstat, so symlinks are neither files nor directories here.
    if (entry.isDirectory() && !NON_GIT_IGNORED_DIRS.has(entry.name)) {
      const nested = await hasOwnGit(path.join(root, rel)) ? await nestedRepoFiles(root, rel) : null;
      if (nested) out.push(...nested);
      else await walkNonGitFiles(root, rel, out);
    } else if (entry.isFile()) out.push(rel);
  }
}

/**
 * The file universe a receipt binds when `root` is not a Git work tree: every
 * regular file outside ignored directories, except that each nested Git
 * repository contributes `git ls-files` output so its .gitignore is honoured
 * (otherwise build output such as `.next/` rewritten by the checks themselves
 * would fail every run).
 */
export async function nonGitProjectFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  await walkNonGitFiles(root, "", out);
  return out;
}

/**
 * Restrict hook-tracked paths to the files a non-Git receipt can bind, so the
 * Stop gate never demands coverage for a file `runVerification` excludes.
 */
export async function withinNonGitScope(root: string, files: string[]): Promise<string[]> {
  const universe = new Set(await nonGitProjectFiles(root));
  return files.filter((file) => universe.has(file));
}

/** Changed files the affected tests cannot vouch for: `global` ones can affect every test, `untested` ones no test imports or starts. */
export interface UncoveredChange { global: string[]; untested: string[]; /** Tests reach these only through more imports than the selection follows. */ distant?: string[]; deleted?: string[]; /** Affected tests whose package has no test command that takes single files. */ unrunnable?: string[] }

/** What a partial run says nothing about, for a person: "src/a.js (found no test that imports or starts it); package.json (can affect every test)". */
export function describeUncovered(uncovered: UncoveredChange): string {
  const part = (files: string[] | undefined, why: (one: boolean) => string) => files?.length ? `${files.slice(0, 4).join(", ")}${files.length > 4 ? ` (+${files.length - 4} more)` : ""} (${why(files.length === 1)})` : "";
  return [
    part(uncovered.untested, one => `found no test that imports or starts ${one ? "it" : "them"}`),
    part(uncovered.distant, one => `only tests several imports away reach ${one ? "it" : "them"}`),
    part(uncovered.deleted, () => "deleted"),
    part(uncovered.unrunnable, one => `affected, but ${one ? "its" : "their"} test command cannot run single files`),
    part(uncovered.global, () => "can affect every test"),
  ].filter(Boolean).join("; ");
}

export type AffectedRunPlan =
  | { ok: true; commands: string[]; selection: NonNullable<VerificationRecord["affectedSelection"]>; reason: string }
  | { ok: false; reason: string };

/**
 * The narrowed command for each required test command. Every selected test must belong to one of
 * them; a test command none of the selected tests belongs to maps to null (nothing to run).
 */
/** A leading build step in an affected-test template (`npm run build && node --test {files}`). */
const LEADING_BUILD = /^\s*(?:npm run build|pnpm(?: run)? build|yarn(?: run)? build|npx tsc|tsc)(?:\s+[^&|;]*)?\s*&&\s*/;
const BUILD_STEP = /^\s*(?:npm run build|pnpm(?: run)? build|yarn(?: run)? build|(?:npx )?tsc)\b(?!.*--noEmit)/;
/** Files a TypeScript build compiles; tests in .mjs/.js/.py read the existing output. */
const COMPILED_SOURCE = /\.(?:ts|tsx|mts|cts)$/;
/**
 * Drops a template's leading build step when no changed file is compiled source: rebuilding for a
 * test-only or docs-only change cost minutes per Stop. Assumes the build output matches HEAD's
 * sources, as it does after any earlier build in the same checkout.
 */
export function skipBuildWhenUnneeded(template: string, changed: string[] | undefined): string {
  if (!changed?.length || changed.some(file => COMPILED_SOURCE.test(file) && !file.endsWith(".d.ts"))) return template;
  return template.replace(LEADING_BUILD, "");
}

/** With `unrunnable`, tests that no command can run on their own are added to it instead of refusing the run. */
async function narrowCommands(root: string, commands: string[], tests: string[], changed?: string[], unrunnable?: string[]): Promise<Record<string, string | null>> {
  const found = await affectedTestCommand(root);
  const configured = found === undefined ? undefined : skipBuildWhenUnneeded(found, changed);
  const rootTest = commands.find(command => /^(?:npm test|npm run test|pnpm test|pnpm run test|yarn test|yarn run test)$/.test(command));
  if (configured && rootTest) return { [rootTest]: configured.replace("{files}", () => quoteFileArguments(tests)) };
  // `command` is the required check, `runner` what runs its tests: a root script that hands over to
  // the packages (turbo, nx, npm --workspaces) stands for each package's own test command.
  const narrowable: Array<{ command: string; runner: NarrowableCommand }> = [];
  const packages = await projectPackages(root), perPackage = packages.length ? await packageTestCommands(root, packages) : [];
  const delegated = rootTest && await rootTestDelegates(root) ? rootTest : undefined;
  for (const command of commands) for (const item of command === delegated ? perPackage : [command]) { const runner = await narrowableCommand(root, item); if (runner) narrowable.push({ command, runner }); }
  if (!narrowable.length) throw new Error(configured ? `required checks have no test command to narrow (${commands.join(", ") || "none"})` : "no affected-test command; set hooks.affectedTestCommand, e.g. \"npm run build && node --test {files}\"");
  const assigned = new Map(narrowable.map(item => [item, [] as string[]]));
  for (const test of tests) {
    const accepting = narrowable.filter(item => item.runner.accepts(test));
    if (!accepting.length && unrunnable) { unrunnable.push(test); continue; }
    if (!accepting.length) throw new Error(`no required test command can run ${test} on its own`);
    // The most specific folder owns the test; two runners of one folder both get it.
    const depth = Math.max(...accepting.map(item => item.runner.dir.length));
    for (const item of accepting) if (item.runner.dir.length === depth) assigned.get(item)!.push(test);
  }
  const out: Record<string, string | null> = {};
  // A package's own check has nothing to say about a change that reaches none of its tests.
  for (const command of commands) if (perPackage.includes(command) && !tests.some(test => test.startsWith(`${commandFolder(command)}/`)) && !changed?.some(file => file.startsWith(`${commandFolder(command)}/`))) out[command] = null;
  for (const command of new Set(narrowable.map(item => item.command))) {
    const steps: Array<{ dir: string; command: string }> = [];
    // The edited packages' own tests first: closest to the change, and they need no build.
    const edited = (dir: string) => Number(!!dir && !!changed?.some(file => file.startsWith(`${dir}/`)));
    for (const item of [...narrowable].sort((a, b) => edited(b.runner.dir) - edited(a.runner.dir))) {
      const own = assigned.get(item)!;
      if (item.command !== command || !own.length) continue;
      const { dir } = item.runner;
      // Without a fresh build another package's tests would run the code from before the change.
      if (packages.length) for (const built of buildsBefore(root, packages, (changed ?? []).filter(file => !isTestFile(file) && /\.(?:[cm]?[jt]sx?|vue|svelte)$/.test(file)), [dir])) {
        if (!steps.some(step => step.dir === built && step.command === "npm run build")) steps.push({ dir: built, command: "npm run build" });
      }
      steps.push({ dir, command: item.runner.narrow(own).replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/, dir ? "" : "$&") });
    }
    out[command] = steps.length ? inFolders(steps) : null;
  }
  return out;
}

/** The folder of a command written as `cd DIR && …`. */
const commandFolder = (command: string) => /^cd (\S+) && /.exec(command)?.[1] ?? "";

/** One shell command for steps in different folders; each `cd` starts where the last one ended. */
function inFolders(steps: Array<{ dir: string; command: string }>): string {
  let here = "";
  return steps.map(({ dir, command }) => {
    const move = path.posix.relative(`/${here}`, `/${dir}`);
    here = dir;
    return move ? `cd ${/^[\w@.+/-]+$/.test(move) ? move : JSON.stringify(move)} && ${command}` : command;
  }).join(" && ");
}

async function rootTestDelegates(root: string): Promise<boolean> {
  try { return delegatesToPackages((JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as PackageManifest).scripts?.test ?? ""); } catch { return false; }
}

/**
 * One command that runs `tests` the way this project's own checks do (its build step included when a
 * changed file is compiled), or undefined when the project has no command that takes test files.
 */
export async function commandForTests(root: string, tests: string[], changed: string[]): Promise<string | undefined> {
  if (!tests.length || tests.some(file => !/^[A-Za-z0-9_.@+/-]+$/.test(file) || file.startsWith("-"))) return undefined;
  const narrowed = Object.values(await narrowCommands(root, await requiredCheckCommands(root), tests, changed)).filter((command): command is string => !!command);
  return narrowed.length ? narrowed.join(" && ").replace(/(['"])([\w.@+/-]+)\1/g, "$2") : undefined;
}

/**
 * Outside Git (an umbrella folder of repositories) there is no HEAD to diff against, so the change
 * set is every file that differs from the latest passing run of the same required checks. An
 * affected-scope pass counts only when it was itself measured against such a run.
 */
export async function changedSinceBaseline(root: string): Promise<{ files: string[]; baseline: string } | undefined> {
  const required = JSON.stringify(await requiredCheckCommands(root));
  const canonicalRoot = await realpath(root);
  const base = (await readRecords(root)).find(record => record.verdict === "pass" && record.requiredChecksSatisfied === true && !record.gitAvailable && record.projectRoot === canonicalRoot
    && JSON.stringify(record.requiredCommands) === required && (record.mode === "baseline" || !!record.affectedSelection?.baseline));
  if (!base) return undefined;
  const files = new Set<string>();
  for (const file of new Set([...Object.keys(base.files), ...await nonGitProjectFiles(root)])) {
    const value = base.files[file];
    if ((typeof value === "string" ? value : value?.hash) !== ((await hashFile(root, file)) ?? MISSING_FILE_HASH)) files.add(file);
  }
  return { files: [...files].sort(), baseline: base.createdAt };
}

/** How long the required checks took the last time they all ran, in ms. */
export async function expectedDurationMs(root: string): Promise<number | undefined> {
  const required = await requiredCheckCommands(root);
  const key = JSON.stringify(required);
  const record = (await readRecords(root)).find(item => item.mode === "baseline" && JSON.stringify(item.requiredCommands) === key && item.commands.length === required.length);
  return record?.commands.reduce((total, run) => total + run.durationMs, 0);
}

/** Current content hash of each file ("missing" when deleted). */
export async function hashFiles(root: string, files: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const file of [...files].sort()) out[file] = (await hashFile(root, file)) ?? MISSING_FILE_HASH;
  return out;
}

/** Files among `files` whose current bytes differ from `hashes`. */
export async function differingFiles(root: string, files: string[], hashes: Record<string, string>): Promise<string[]> {
  const out: string[] = [];
  for (const file of files) if (hashes[file] !== ((await hashFile(root, file)) ?? MISSING_FILE_HASH)) out.push(file);
  return out;
}

/**
 * Whether `changed` can be verified by graph-selected tests alone, and the commands that would
 * do it. Never runs anything: the Stop hook uses this to decide whether it may verify in-hook.
 */
/** Style/lint checks: whole-project, produce no build output, and often fail on pre-existing code. */
export function isLintCommand(command: string): boolean {
  return /(?:^|[\s:/])(?:lint|eslint|prettier|stylelint|biome|format(?::check)?)(?:$|[\s:])/.test(command);
}

async function sortUncovered(root: string, selection: { global: string[]; unmapped: string[] }, unreached: (files: string[]) => string[]): Promise<UncoveredChange> {
  const present: string[] = [], deleted: string[] = [];
  for (const file of selection.unmapped) (await hashFile(root, file) ? present : deleted).push(file);
  const untested = present.length ? unreached(present) : [], distant = present.filter(file => !untested.includes(file));
  return { global: selection.global, untested, ...(distant.length ? { distant } : {}), ...(deleted.length ? { deleted } : {}) };
}

export async function planAffectedRun(root: string, commands: string[], changed: string[], depth?: number, focus = false, skip: string[] = [], partial = false): Promise<AffectedRunPlan> {
  return affectedRunPlanner(root, commands, changed)(depth, focus, skip, partial);
}

type LoadedPlan = { graph: import("../graph/schema.js").DependencyGraph; excluded: Set<string>; fullDepth: number; rebuilt: boolean; started: Map<string, string[]> };

/**
 * Plans for one change at several depths. They share the graph, which is rebuilt at most once: in a
 * large project that takes a second, and Stop used to pay for it with every plan it tried.
 */
export function affectedRunPlanner(root: string, commands: string[], changed: string[]): (depth?: number, focus?: boolean, skip?: string[], partial?: boolean) => Promise<AffectedRunPlan> {
  let loaded: Promise<LoadedPlan> | undefined;
  return (depth, focus = false, skip = [], partial = false) => planWith(root, commands, changed, () => loaded ??= loadPlan(root, changed), depth, focus, skip, partial);
}

const GRAPH_FILE = ".graphward/graph/dependency-graph.json";

async function loadPlan(root: string, changed: string[]): Promise<LoadedPlan> {
  const { loadGwConfig } = await import("../config/index.js");
  const hooks = ((await loadGwConfig(root)).hooks ?? {}) as Record<string, unknown>;
  // Files the project's own policy (.gwignore, generated paths) keeps out of GraphWard are
  // never graph-mapped; they are reported instead of forcing the whole suite.
  const { ProjectFilePolicy } = await import("../project-files/index.js");
  const policy = await ProjectFilePolicy.load(root);
  const excluded = new Set<string>();
  for (const file of changed) { try { const decision = await policy.explainExisting(file); if (decision && !decision.included) excluded.add(file); } catch { /* deleted or unreadable: stays mappable */ } }
  return { graph: JSON.parse(await readFile(path.join(root, GRAPH_FILE), "utf8")), excluded, fullDepth: typeof hooks.affectedTestDepth === "number" ? hooks.affectedTestDepth : 2, rebuilt: false, started: new Map() };
}

async function planWith(root: string, commands: string[], changed: string[], load: () => Promise<LoadedPlan>, depth: number | undefined, focus: boolean, skip: string[], partial: boolean): Promise<AffectedRunPlan> {
  try {
    const plan = await load();
    const { selectAffectedTests } = await import("./impact.js");
    const select = (maxDepth = depth ?? plan.fullDepth) => {
      const found = selectAffectedTests(changed, plan.graph, { maxDepth, isExcluded: file => plan.excluded.has(file) });
      // A command-line tool is tested by starting it, which no import shows.
      for (const file of found.unmapped) if (plan.started.get(file)?.length) found.perFile[file] = plan.started.get(file)!;
      return { ...found, unmapped: found.unmapped.filter(file => !found.perFile[file]), tests: [...new Set([...found.tests, ...Object.values(found.perFile).flat()])].sort() };
    };
    const absent = async (tests: string[]) => { const out: string[] = []; for (const test of tests) if (!(await hashFile(root, test))) out.push(test); return out; };
    let selection = select();
    // A graph written by another GraphWard build (an older runtime, or a project's own tests
    // regenerating it) can lack test->source edges. Rebuild once with this runtime before
    // concluding a change is unmapped and paying for the full suite. A graph that predates Python
    // import resolution would silently select too few tests, so it is never used as it is. A test
    // file that was renamed is found under its new name.
    const { buildGraph, graphImportsOutdated } = await import("../graph/index.js");
    // A file whose tests are only further away than `depth` is not a gap in the graph.
    // A partial plan follows a complete one that failed, so the graph was rebuilt a moment ago.
    const incomplete = () => !partial && selection.unmapped.length > 0 && (selection.maxDepth >= plan.fullDepth || select(plan.fullDepth).unmapped.length > 0);
    if (!plan.rebuilt && (incomplete() || graphImportsOutdated(plan.graph) || (await absent(selection.tests)).length)) {
      plan.rebuilt = true;
      await buildGraph(root, { write: true });
      plan.graph = JSON.parse(await readFile(path.join(root, GRAPH_FILE), "utf8"));
      selection = select();
    }
    // Only for a file no test imports, near or far: imports say more than a started program.
    const reached = selection.unmapped.some(file => !plan.started.has(file)) ? selectAffectedTests(changed, plan.graph, { maxDepth: Math.max(selection.maxDepth, plan.fullDepth) }).unmapped : [];
    const unknown = selection.unmapped.filter(file => !plan.started.has(file) && reached.includes(file));
    if (unknown.length) {
      const builds = commands.some(command => BUILD_STEP.test(command)) || LEADING_BUILD.test(await affectedTestCommand(root) ?? "");
      const { testsStarting } = await import("./started-tests.js");
      for (const [file, tests] of await testsStarting(root, unknown, plan.graph, builds)) plan.started.set(file, tests);
      selection = select();
    }
    // A deleted test file has nothing left to run.
    const gone = await absent(selection.tests);
    if (gone.length) {
      const perFile = Object.fromEntries(Object.entries(selection.perFile).map(([file, tests]) => [file, tests.filter(test => !gone.includes(test))] as const).filter(([, tests]) => tests.length));
      selection = { ...selection, tests: selection.tests.filter(test => !gone.includes(test)), perFile };
    }
    let uncovered: UncoveredChange | undefined = partial && selection.tests.length && (selection.global.length || selection.unmapped.length) ? await sortUncovered(root, selection, files => selectAffectedTests(files, plan.graph, { maxDepth: 1000 }).unmapped) : undefined;
    if (!uncovered && selection.global.length) throw new Error(`changed build/test configuration can affect every test: ${selection.global.join(", ")}`);
    if (!uncovered && selection.unmapped.length) throw new Error(`no mapped tests for ${selection.unmapped.slice(0, 5).join(", ")}${selection.unmapped.length > 5 ? ` and ${selection.unmapped.length - 5} more` : ""}`);
    if (!selection.tests.length) throw new Error("no changed source file needs tests");
    let focusedFrom: number | undefined;
    const { FOCUS_ABOVE, focusTests } = await import("./focus.js");
    if (focus && selection.tests.length > FOCUS_ABOVE) {
      // The nearest tests of each file: a deeper selection is used when some other file has none.
      const nearest = selection.maxDepth > 1 ? selectAffectedTests(changed, plan.graph, { maxDepth: 1 }).perFile : {};
      const tests = await focusTests(root, Object.fromEntries(Object.entries(selection.perFile).map(([file, reached]) => [file, nearest[file]?.some(test => test !== file) ? nearest[file] : reached])), changed);
      if (tests.length < selection.tests.length) {
        focusedFrom = selection.tests.length;
        selection = { ...selection, tests, perFile: Object.fromEntries(Object.entries(selection.perFile).map(([file, reached]) => [file, reached.filter(test => tests.includes(test))])) };
      }
    }
    let agentPassed = selection.tests.filter(test => skip.includes(test));
    if (agentPassed.length) {
      // The other steps (a build) still run, and need a test to run with: keep the smallest one.
      if (agentPassed.length === selection.tests.length) {
        const sizes = await Promise.all(agentPassed.map(async test => [test, (await stat(path.join(root, test)).catch(() => undefined))?.size ?? Infinity] as const));
        const keep = sizes.sort((a, b) => a[1] - b[1])[0][0];
        agentPassed = agentPassed.filter(test => test !== keep);
      }
      selection = { ...selection, tests: selection.tests.filter(test => !agentPassed.includes(test)) };
    }
    for (const file of selection.tests) {
      if (!/^[A-Za-z0-9_.@+/-]+$/.test(file) || file.startsWith("-") || file.split("/").includes("..") || !(await hashFile(root, file))) throw new Error(`unsafe or missing selected test path: ${file}`);
    }
    const unrunnable: string[] = [];
    const replacements = await narrowCommands(root, commands, selection.tests, changed, partial ? unrunnable : undefined);
    if (unrunnable.length) {
      const tests = selection.tests.filter(test => !unrunnable.includes(test));
      if (!tests.length) throw new Error(`no required test command can run ${unrunnable[0]} on its own`);
      selection = { ...selection, tests, perFile: Object.fromEntries(Object.entries(selection.perFile).map(([file, reached]) => [file, reached.filter(test => tests.includes(test))] as const).filter(([, reached]) => reached.length)) };
      uncovered = { global: [], untested: [], ...uncovered, unrunnable };
    }
    const narrowed = Object.entries(replacements);
    const planned = commands.flatMap(command => command in replacements ? replacements[command] ?? [] : [command]);
    return {
      ok: true,
      // Whole-project lint runs after the affected tests: it produces nothing the tests need, and
      // running it first meant one pre-existing lint error hid every test result.
      commands: [...planned.filter(command => !isLintCommand(command)), ...planned.filter(isLintCommand)],
      selection: { tests: selection.tests, perFile: selection.perFile, maxDepth: selection.maxDepth, testCommand: narrowed[0][0], replacements, ...(focusedFrom ? { focusedFrom } : {}), ...(agentPassed.length ? { agentPassed } : {}), ...(uncovered ? { uncovered } : {}), ...(selection.excluded.length ? { excluded: selection.excluded } : {}) },
      reason: `Affected scope: ${selection.tests.length} test file(s) ${focusedFrom ? `closest to the change, of ${focusedFrom} ` : ""}selected through runtime imports (depth ${selection.maxDepth}) for ${Object.keys(selection.perFile).length} changed source file(s)${agentPassed.length ? `; ${agentPassed.length} more passed in the agent's own run` : ""}${selection.excluded.length ? `; ${selection.excluded.length} changed file(s) outside GraphWard's project policy are not test-mapped (${selection.excluded.slice(0, 3).join(", ")}${selection.excluded.length > 3 ? ", …" : ""})` : ""}; full suite left to \`gw verify --full\`/CI`,
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Execute the project's checks and write a receipt binding the outcome to the
 * exact bytes verified. Hashes are captured AFTER the commands run, so a receipt
 * always describes the tree the checks actually saw.
 */
export async function runVerification(root: string, options: VerifyOptions = {}): Promise<VerifyResult> {
  const specificationBefore = await checkSpecificationHash(root);
  const runtimeGeneration = resolveRuntimeInvocation().generation;
  const requiredCommands = await requiredCheckCommands(root);
  const plannedCommands = options.commands ?? requiredCommands;
  let commands = [...plannedCommands];
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Verification timeout must be positive and finite.");
  let mode = options.mode ?? (options.impactOnly === true ? "impact" : "baseline");
  if (mode !== "baseline" && mode !== "impact") throw new Error("Verification mode must be baseline or impact.");
  const skippedCommands: string[] = [];
  let selectedArgs: string[] | undefined;
  let selectionReason = mode === "baseline" ? "Full configured baseline" : "Explicit impact selection";
  if (mode === "impact") {
    try {
      const graph = JSON.parse(await readFile(path.join(root, ".graphward/graph/dependency-graph.json"), "utf8"));
      const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
      // Only the known Node test runner safely accepts graph-selected paths.
      if (!options.changedFiles || !/^node --test(?:\s|$)/.test(pkg.scripts?.test ?? "") || /[;&|]/.test(pkg.scripts.test)) throw new Error("No supported impact test adapter");
      const { computeTestImpact } = await import("./impact.js");
      const tests = computeTestImpact(options.changedFiles, graph).affectedTests;
      if (tests.some((file) => path.isAbsolute(file) || file.startsWith("-") || path.relative(root, path.resolve(root, file)).startsWith("..") || !/\.(?:[cm]?js)$/.test(file))) throw new Error("Unsupported or unsafe selected test path");
      if (commands.includes("npm test")) {
        if (tests.length) selectedArgs = ["--test", ...tests];
        else { commands = commands.filter((command) => command !== "npm test"); skippedCommands.push("npm test"); }
      }
      selectionReason = tests.length ? `Graph selected ${tests.length} Node test file(s)` : "Graph selected no tests; npm test skipped (no execution is not a pass)";
    } catch (error) {
      mode = "baseline";
      selectionReason = `Impact selection unavailable; full baseline retained: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  const inGitRepo = (await git(root, ["rev-parse", "--is-inside-work-tree"]))?.trim() === "true";
  let affectedSelection: VerificationRecord["affectedSelection"];
  if (options.affected && mode === "baseline" && (!options.commands || JSON.stringify(options.commands) === JSON.stringify(requiredCommands))) {
    const sinceBaseline = inGitRepo ? undefined : await changedSinceBaseline(root);
    const changed = new Set([...(options.changedFiles ?? (inGitRepo ? await changedFiles(root) : [])), ...(sinceBaseline?.files ?? [])]);
    const plan = await planAffectedRun(root, commands, [...changed], options.affectedDepth, options.affectedFocus, options.affectedSkip, options.affectedPartial);
    if (plan.ok) {
      commands = plan.commands; affectedSelection = { ...plan.selection, ...(sinceBaseline ? { baseline: sinceBaseline.baseline } : {}) }; mode = "impact"; selectionReason = plan.reason;
    } else if (options.affectedOnly) throw new Error(`Affected-test selection unavailable: ${plan.reason}`);
    else selectionReason = `Affected-test selection unavailable, so the full baseline ran: ${plan.reason}`;
  }
  const scope = new Set([...(options.changedFiles ?? []), ...(inGitRepo ? await changedFiles(root) : await nonGitProjectFiles(root))]);
  const snapshot = async (files: Iterable<string>) => {
    const hashes: Record<string, string> = {};
    for (const file of files) {
      const target = path.resolve(root, file);
      const relative = path.relative(root, target);
      if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`) || relative === ".graphward" || relative.startsWith(`.graphward${path.sep}`)) throw new Error(`Verification file escapes product scope: ${file}`);
      hashes[file] = (await hashFile(root, file)) ?? MISSING_FILE_HASH;
    }
    return hashes;
  };
  const before = await snapshot(scope);
  const head = (await git(root, ["rev-parse", "HEAD"]))?.trim() ?? null;
  const runs: CommandRun[] = [];
  const resumable = options.resume !== false && !selectedArgs;
  const progressKey = hashContent(JSON.stringify({ root: await realpath(root), head, specificationBefore, runtimeGeneration, requiredCommands, before }));
  const passed = resumable ? await passedChecks(root, progressKey) : {};
  const deadline = options.budgetMs ? Date.now() + options.budgetMs : undefined;
  await ensureGitignored(root).catch(() => {});
  const nested = process.env[VERIFYING_ENV] === await realpath(root);
  const marker = nested ? { update: async () => {}, clear: async () => {} } : await markRunning(root, plannedCommands, before, options.origin);
  try {
    for (const command of commands) {
      const args = command === "npm test" ? selectedArgs : undefined;
      const actualCommand = args ? `${process.execPath} ${args.map((arg) => JSON.stringify(arg)).join(" ")}` : command;
      const earlier = passed[actualCommand];
      if (earlier) {
        options.onProgress?.(`REUSED  ${actualCommand}  (passed ${earlier.passedAt} on the same content)`);
        runs.push(earlier);
        continue;
      }
      await marker.update(actualCommand);
      options.onProgress?.(`RUNNING  ${actualCommand}`);
      const limit = deadline ? Math.max(1_000, Math.min(timeoutMs, deadline - Date.now())) : timeoutMs;
      const run = await runOne(root, actualCommand, limit, args, options.signal);
      if (options.signal?.aborted) throw new Error("Verification was interrupted.");
      runs.push(run);
      options.onProgress?.(`${run.exitCode === 0 ? "PASS" : "FAIL"}  ${actualCommand}  (${run.durationMs}ms)`);
      if (run.exitCode !== 0 || run.timedOut || run.error) break;
      // A pass may only be resumed for the bytes it ran on, so anything edited meanwhile discards it.
      if (resumable && !(await differingFiles(root, Object.keys(before), before)).length) await savePassedCheck(root, progressKey, run);
    }
  } catch (error) {
    await marker.clear();
    throw error;
  }
  // The running marker stays until the record is on disk. A Stop waiting on this run (an early
  // run, say) looks for the record as soon as the marker goes; clearing it first made Stop find
  // neither and run the same tests again.
  try {
    const afterScope = inGitRepo ? await changedFiles(root) : await nonGitProjectFiles(root);
    const files = await snapshot(new Set([...scope, ...afterScope]));
    const changedDuringChecks = Object.keys(files).filter((file) => before[file] !== files[file]);
    const headAfter = (await git(root, ["rev-parse", "HEAD"]))?.trim() ?? null;
    let runtimeAfter: string | undefined;
    try { runtimeAfter = resolveRuntimeInvocation().generation; } catch { /* Invalid or replaced runtime cannot validate this execution. */ }
    const verdict = runs.length > 0 && runs.length === commands.length && runs.every((run) => run.exitCode === 0 && !run.timedOut && !run.error) && changedDuringChecks.length === 0 && headAfter === head && runtimeAfter === runtimeGeneration && specificationBefore === await checkSpecificationHash(root) ? "pass" : "fail";
    const executionSpecification = {plannedCommands,timeoutMs,mode,...(selectedArgs ? {selectedArgs} : {}),...(affectedSelection ? {affectedTests:affectedSelection.tests,affectedDepth:affectedSelection.maxDepth} : {})};
    const ranAndPassed = (command: string) => runs.some(run => run.command === command && run.exitCode === 0 && !run.timedOut && !run.error);
    // An affected-scope run satisfies the requirement only through a complete selection: every
    // non-test required command still ran, and the narrowed test command stands in for the suite.
    const requiredChecksSatisfied = verdict === "pass" && !affectedSelection?.uncovered && !selectedArgs && !skippedCommands.length && requiredCommands.length > 0 && (
      mode === "baseline" ? requiredCommands.every(ranAndPassed)
      : !!affectedSelection && Object.values(affectedSelection.replacements ?? {}).some(Boolean) && requiredCommands.every(command => {
        const replacements = affectedSelection!.replacements ?? {};
        if (!(command in replacements)) return ranAndPassed(command);
        const narrowed = replacements[command];
        return narrowed === null || ranAndPassed(narrowed);
      }));
    // Outside Git an affected run with no baseline to measure against tested only the files it was
    // told about, so it must not vouch for the rest of the folder.
    const boundFiles = affectedSelection && !inGitRepo && !affectedSelection.baseline
      ? Object.fromEntries(Object.entries(files).filter(([file]) => options.changedFiles?.includes(file))) : files;
    const record: VerificationRecord = {
      schemaVersion: RECEIPT_SCHEMA_VERSION, createdAt: new Date().toISOString(), head, projectRoot: await realpath(root),
      commands: runs, plannedCommands, skippedCommands, files: boundFiles, gitAvailable: inGitRepo, verdict,
      mode, selectionReason, changedDuringChecks,
      provenance: options.provenance ?? "unknown", provenanceAssurance: "declared",
      checkSpecificationHash: specificationBefore, runtimeGeneration,
      requiredCommands, requiredChecksSatisfied, executionSpecification, executionSpecificationHash:hashContent(JSON.stringify(executionSpecification)),
      ...(affectedSelection ? { affectedSelection } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
    };
    record.verificationHash = hashContent(JSON.stringify(record));
    await writeRecord(root, record);
    if (verdict === "pass") await clearProgress(root);
    return { record, receipt: record, noCommands: runs.length === 0 };
  } finally {
    await marker.clear();
  }
}

// ---------------------------------------------------------------------------
// Knowledge-base reference verification
// ---------------------------------------------------------------------------

export interface KnowledgeVerificationReport {
  filesScanned: number;
  referencesChecked: number;
  drift: number;
  details: Array<{ file: string; reference: string; exists: boolean }>;
}

/**
 * Directories a reference may be relative to: the project root, then each top-level child
 * directory. A parent folder holding several repositories (backend/, frontend/) documents
 * `app/x.py` relative to the child repo it lives in, not to the parent.
 */
async function referenceBases(root: string): Promise<string[]> {
  const bases = [root];
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules") bases.push(path.join(root, entry.name));
    }
  } catch { /* unreadable root: root itself only */ }
  return bases;
}

async function isFile(target: string): Promise<boolean> {
  try { return (await stat(target)).isFile(); } catch { return false; }
}

export async function verifyKnowledge(root: string): Promise<KnowledgeVerificationReport> {
  const kb = path.join(root, ".graphward", "knowledge-base");
  let files: string[] = [];
  try {
    const entries = await readdir(kb);
    files = entries.filter((e) => e.endsWith(".md")).map((e) => path.join(kb, e));
  } catch {
    return { filesScanned: 0, referencesChecked: 0, drift: 0, details: [] };
  }

  const refRegex = /\`([\w./\-]+\.(?:ts|tsx|js|mjs|cjs|py|go|rs|rb|java|kt|json|md|toml|yml|yaml))(?::\d+)?\`/g;
  let referencesChecked = 0;
  let drift = 0;
  const details: Array<{ file: string; reference: string; exists: boolean }> = [];
  const checkedRefs = new Set<string>();
  const bases = await referenceBases(root);

  for (const f of files) {
    try {
      const content = await readFile(f, "utf8");
      let match: RegExpExecArray | null;
      refRegex.lastIndex = 0;
      while ((match = refRegex.exec(content)) !== null) {
        const refPath = match[1];
        if (checkedRefs.has(refPath)) continue;
        checkedRefs.add(refPath);
        referencesChecked++;
        let exists = false;
        for (const base of bases) {
          if (await isFile(path.resolve(base, refPath))) { exists = true; break; }
        }
        if (!exists) {
          drift++;
          details.push({ file: path.relative(root, f).replace(/\\/g, "/"), reference: refPath, exists: false });
        }
      }
    } catch {
      // ignore
    }
  }

  return {
    filesScanned: files.length,
    referencesChecked,
    drift,
    details,
  };
}

export function renderVerifyReport(report: KnowledgeVerificationReport): string {
  const lines: string[] = ["Knowledge base reference verification", ""];
  lines.push(`Scanned ${report.filesScanned} file(s), checked ${report.referencesChecked} reference(s).`);
  if (report.drift === 0) {
    lines.push("✓ All knowledge-base file citations resolve to existing files on disk.");
  } else {
    lines.push(`✗ Found ${report.drift} drifted reference(s):`);
    for (const d of report.details) {
      lines.push(`  - In ${d.file}: missing \`${d.reference}\``);
    }
  }
  return lines.join("\n") + "\n";
}
