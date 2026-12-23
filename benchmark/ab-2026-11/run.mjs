#!/usr/bin/env node
// Usage:
//   node run.mjs prepare <scratchDir>                 # snapshot HEAD + build once
//   node run.mjs one <scratchDir> <arm> <task> <rep>  # one headless run + grade
// Arms: baseline (no GraphWard files, no MCP), graphward (full install: CLAUDE.md, skills,
// hooks, MCP), graphward-nohooks (same minus Claude Code hooks), cmp-<name> (plain Claude Code plus
// another context tool, defined in the AB_COMPETITORS file; see competitors.example.json).
// Prepare copies this repository's build to <scratch>/graphward (the arm runs that copy, so the
// repository can be rebuilt mid-run), drops benchmark/ (the graders' answers) from a snapshot of
// this repository, reinstalls GraphWard into it and rebuilds its graph. A run refuses to start when its base still holds the graders, when a GraphWard arm has
// no hooks, or when its graph cannot be shown current (AB_ALLOW_STALE_GRAPH=1 only warns).
// Scratch folders prepared before 2026-12-22 must be prepared again.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runMetrics } from "./metrics.mjs";

// AB_TASKS_FILE: another suite's tasks module (for example ../hard-2026-12/tasks.mjs), same shape.
const { TASKS } = await import(process.env.AB_TASKS_FILE ? pathToFileURL(path.resolve(process.env.AB_TASKS_FILE)).href : "./tasks.mjs");

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLAUDE = process.env.CLAUDE_BIN || "claude";
const MODEL = process.env.AB_MODEL || "claude-sonnet-5-5";
const BUDGET = process.env.AB_BUDGET || "4";
const TIMEOUT_MS = Number(process.env.AB_TIMEOUT_MS || 25 * 60_000);
/**
 * `gw update --yes` keeps a file the snapshot already has in a different form (a committed copy of
 * a generated skill) and exits 1 for it. That is fine for a benchmark base: the hooks it needs are
 * checked separately by hookProblem.
 */
export function reinstall(cwd, cli) {
  const r = spawnSync(process.execPath, [cli, "update", ".", "--yes"], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const conflictsOnly = r.status === 1 && /Update complete: \d+ changed, \d+ conflict\(s\)/.test(r.stdout ?? "");
  if (r.status !== 0 && !conflictsOnly) throw new Error(`gw update failed (exit ${r.status}): ${r.stderr || r.stdout}`);
  return r.stdout;
}
/**
 * Builds the base's CCE index when CCE is installed (about 5 minutes here), as an initialized
 * project has it; run directories copy it with the base and CCE rebases it to their path. Rounds
 * before 2026-12-22 ran without one, so their GraphWard packs came from lexical search only.
 * AB_NO_CCE=1 skips it.
 */
function indexCce(base, cli) {
  if (process.env.AB_NO_CCE) return "skipped (AB_NO_CCE)";
  if (!existsSync(path.join(os.homedir(), ".graphward/providers/cce/current.json"))) return "not installed";
  const r = spawnSync(process.execPath, [cli, "providers", "index", "."], { cwd: base, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) { console.error(`warning: CCE index failed; the GraphWard arm will use lexical retrieval: ${(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ")}`); return "failed"; }
  return "indexed";
}
export const run = (cwd, cmd, args) => { const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${r.stderr}`); return r.stdout; };
const GW_FILES = ["CLAUDE.md", "AGENTS.md", ".claude", ".graphward", ".agents", ".codex", ".mcp.json", ".gwignore"];

/**
 * The GraphWard build a scratch folder measures: a copy of this repository's package (dist/,
 * templates and the rest of package.json "files") taken at prepare time, at <scratch>/graphward.
 * Hooks, the MCP server and the harness's own graph checks all run it, so building or editing the
 * repository while runs go on no longer changes the arm being measured. A scratch folder prepared
 * without one uses the repository's dist/ as before.
 */
export function toolRoot(scratch) {
  const frozen = path.join(scratch, "graphward");
  return existsSync(path.join(frozen, "dist/cli/index.js")) ? frozen : REPO;
}
/** The tool for a run directory at <scratch>/runs/<id>. */
const toolForRunDir = (dir) => toolRoot(path.resolve(dir, "../.."));
export function freezeTool(scratch) {
  const frozen = path.join(scratch, "graphward");
  rmSync(frozen, { recursive: true, force: true });
  mkdirSync(frozen, { recursive: true });
  const pkg = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8"));
  for (const entry of ["package.json", ...(pkg.files ?? ["dist"])]) {
    if (existsSync(path.join(REPO, entry))) cpSync(path.join(REPO, entry), path.join(frozen, entry), { recursive: true });
  }
  symlinkSync(path.join(REPO, "node_modules"), path.join(frozen, "node_modules"));
  return frozen;
}
const cliOf = (tool) => path.join(tool, "dist/cli/index.js");

/**
 * A snapshot of this repository carried benchmark/ab-2026-11/tasks.mjs, whose graders hold every
 * task's expected answer: an agent in either arm could grep for it. The snapshot drops the
 * benchmark folder and the tests that import from it (they would fail without it). Graders run in
 * the harness process and only run src/test suites in the run directory, so none needs it there.
 */
export function dropBenchmarkFiles(base) {
  const dropped = [];
  if (existsSync(path.join(base, "benchmark"))) { rmSync(path.join(base, "benchmark"), { recursive: true, force: true }); dropped.push("benchmark/"); }
  const tests = path.join(base, "test");
  if (existsSync(tests)) for (const name of readdirSync(tests).sort()) {
    const file = path.join(tests, name);
    if (/\.[cm]?[jt]s$/.test(name) && /['"]\.\.\/benchmark\//.test(readFileSync(file, "utf8"))) { rmSync(file); dropped.push(`test/${name}`); }
  }
  return dropped;
}
const GRADER_FILE = "benchmark/ab-2026-11/tasks.mjs";

/**
 * Why a GraphWard arm's hooks would not run, or undefined. A round once ran the "graphward" arm
 * with an empty .claude/ (the MCP server only) and nothing noticed. With `tool`, every GraphWard hook
 * must also run that copy: a base copied from another scratch kept that scratch's hook paths, so a
 * run measured the new MCP server with the old hooks.
 */
const HOOK_CLI = /'([^']+\/dist\/cli\/index\.js)'(?= hook )/g;
const REQUIRED_HOOKS = ["session-start", "user-prompt-submit", "pre-tool-use", "post-tool-use", "stop"];
export function hookProblem(dir, tool) {
  let settings;
  try { settings = JSON.parse(readFileSync(path.join(dir, ".claude/settings.json"), "utf8")); } catch { return ".claude/settings.json is missing or unreadable"; }
  const commands = Object.values(settings.hooks ?? {}).flat().flatMap((entry) => entry?.hooks ?? []).map((hook) => String(hook?.command ?? ""));
  const missing = REQUIRED_HOOKS.filter((event) => !commands.some((command) => new RegExp(`\\bhook ${event}(?![\\w-])`).test(command)));
  if (missing.length) return `.claude/settings.json has no GraphWard ${missing.join(", ")} hook`;
  for (const command of commands) for (const [, script] of command.matchAll(/'([^']+\.[cm]?js)'/g)) {
    if (!existsSync(script)) return `a hook runs ${script}, which does not exist`;
    if (tool && command.search(HOOK_CLI) >= 0 && path.resolve(script) !== path.resolve(cliOf(tool))) return `a hook runs ${script}, not this scratch's ${cliOf(tool)}`;
  }
  return undefined;
}

/**
 * Why the run directory's dependency graph is not known to describe its files, or undefined. A
 * graph from an older snapshot (the committed .graphward/graph, or a stale graph-cache) gave
 * GraphWard wrong line numbers and kept it from calling an impact list complete.
 */
export async function graphProblem(dir, tool = toolForRunDir(dir)) {
  let graph;
  try { graph = JSON.parse(readFileSync(path.join(dir, ".graphward/graph/dependency-graph.json"), "utf8")); } catch { return "it has no dependency graph"; }
  const { filesChangedSinceGraph } = await import(pathToFileURL(path.join(tool, "dist/graph/index.js")).href);
  const changed = await filesChangedSinceGraph(dir, graph);
  if (changed === undefined) return "its graph cannot be shown current (no matching workspace hash or commit stamp)";
  if (changed.length) return `its graph is older than ${changed.length} file(s): ${changed.slice(0, 5).join(", ")}`;
  return undefined;
}

export function prepare(scratch) {
  const base = path.join(scratch, "base");
  rmSync(base, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  const cli = cliOf(freezeTool(scratch));
  // AB_SOURCE: benchmark another (already GraphWard-installed) project, e.g. a lean copy of a
  // multi-repository workspace. Its graph is rebuilt once with the current GraphWard build.
  if (process.env.AB_SOURCE) {
    cpSync(process.env.AB_SOURCE, base, { recursive: true, verbatimSymlinks: true });
    if (process.env.AB_REINSTALL) reinstall(base, cli);
    run(base, process.execPath, [cli, "map", "."]);
    const hooks = hookProblem(base);
    if (hooks) throw new Error(`prepared base: ${hooks}; set AB_REINSTALL=1 so \`gw update\` writes the install`);
    writeFileSync(path.join(scratch, "base.json"), JSON.stringify({ source: process.env.AB_SOURCE, graphward: run(REPO, "git", ["rev-parse", "HEAD"]).trim(), preparedAt: new Date().toISOString() }, null, 2));
    console.log("prepared", base);
    return;
  }
  mkdirSync(base, { recursive: true });
  // AB_GIT_SOURCE: benchmark another git project that has no GraphWard yet. Only tracked files at
  // HEAD are copied (ignored files such as .env never reach the sandbox), node_modules is linked,
  // and GraphWard is installed for Claude Code once, so every run reuses the same graph and index.
  if (process.env.AB_GIT_SOURCE) {
    const src = path.resolve(process.env.AB_GIT_SOURCE);
    const tar = path.join(scratch, "source.tar");
    run(src, "git", ["archive", "--format=tar", "-o", tar, "HEAD"]);
    run(base, "tar", ["-xf", tar]);
    rmSync(tar, { force: true });
    if (existsSync(path.join(src, "node_modules"))) symlinkSync(path.join(src, "node_modules"), path.join(base, "node_modules"));
    run(base, process.execPath, [cli, "--yes", "--ide", "claude-code"]);
    const hooks = hookProblem(base);
    if (hooks) throw new Error(`prepared base: ${hooks}`);
    writeFileSync(path.join(scratch, "base.json"), JSON.stringify({ source: src, head: run(src, "git", ["rev-parse", "HEAD"]).trim(), graphward: run(REPO, "git", ["rev-parse", "HEAD"]).trim(), preparedAt: new Date().toISOString() }, null, 2));
    console.log("prepared", base);
    return;
  }
  const tar = path.join(scratch, "head.tar");
  // AB_WORKTREE=1: benchmark the uncommitted working tree (tracked and new, non-ignored files), via
  // a throwaway index so the repository's own index is untouched.
  let treeish = "HEAD";
  if (process.env.AB_WORKTREE) {
    const index = path.join(scratch, "worktree.index");
    cpSync(path.join(REPO, ".git/index"), index);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    const git = (args) => { const r = spawnSync("git", args, { cwd: REPO, env, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`); return r.stdout.trim(); };
    git(["add", "-A"]);
    treeish = git(["write-tree"]);
  }
  run(REPO, "git", ["archive", "--format=tar", "-o", tar, treeish]);
  run(base, "tar", ["-xf", tar]);
  rmSync(tar, { force: true });
  const dropped = dropBenchmarkFiles(base);
  symlinkSync(path.join(REPO, "node_modules"), path.join(base, "node_modules"));
  // .claude/ (skills, agents, hooks settings) is not committed, so git archive omits it. The
  // install is always re-rendered below with the frozen build, which also points the hooks at it.
  if (existsSync(path.join(REPO, ".claude"))) cpSync(path.join(REPO, ".claude"), path.join(base, ".claude"), { recursive: true });
  // HEAD's README version banner can lag package.json, which fails a repo test in every arm.
  if (existsSync(path.join(base, "scripts/sync-readme-version.mjs"))) run(base, process.execPath, ["scripts/sync-readme-version.mjs"]);
  run(base, process.execPath, ["scripts/build.mjs"]);
  // Re-render the GraphWard install with the frozen build, so the arm gets what a fresh
  // `gw update` writes (this repository's own .claude/ may be empty or predate a default change)
  // and its hooks run the frozen copy. (AB_REINSTALL is no longer needed for this path.)
  reinstall(base, cli);
  const hooks = hookProblem(base);
  if (hooks) throw new Error(`prepared base: ${hooks}`);
  // The archive's .graphward/graph is whatever graph was last committed; rebuild it from the
  // snapshot so every run starts from a graph GraphWard can prove current.
  run(base, process.execPath, [cli, "map", "."]);
  const cce = indexCce(base, cli);
  writeFileSync(path.join(scratch, "base.json"), JSON.stringify({ head: run(REPO, "git", ["rev-parse", "HEAD"]).trim(), tree: treeish, dropped, cce, preparedAt: new Date().toISOString() }, null, 2));
  console.log("prepared", base);
}

/**
 * A competitor arm: plain Claude Code (no GraphWard files) plus another tool, as its own docs set it
 * up. Entries live in the JSON file AB_COMPETITORS names (competitors.example.json shows the shape):
 *   mcpServers  written to .mcp.json; "{dir}" becomes the run's project path. Keep secrets as
 *               "${VAR}": Claude Code expands them from the environment, so none reach the disk.
 *   setup       shell commands run in the project before the agent starts (an index build); their
 *               time is recorded as competitorSetupMs, apart from the agent's wall time.
 *   settings    merged into .claude/settings.json (plugins such as the LSP ones, enabledPlugins).
 *   claudeMd    written to CLAUDE.md, when the tool's setup asks for instructions there.
 */
export function competitor(arm) {
  const name = arm.slice("cmp-".length);
  const file = process.env.AB_COMPETITORS || path.join(path.dirname(fileURLToPath(import.meta.url)), "competitors.json");
  if (!existsSync(file)) throw new Error(`arm ${arm}: no competitor file at ${file} (set AB_COMPETITORS; see competitors.example.json)`);
  const entry = JSON.parse(readFileSync(file, "utf8"))[name];
  if (!entry) throw new Error(`arm ${arm}: no entry "${name}" in ${file}`);
  return entry;
}

const fill = (value, dir) => typeof value === "string" ? value.split("{dir}").join(dir) : Array.isArray(value) ? value.map(item => fill(item, dir)) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, dir)])) : value;

function applyCompetitor(dir, arm) {
  const entry = competitor(arm);
  let mcpPath = null;
  if (entry.mcpServers && Object.keys(entry.mcpServers).length) {
    mcpPath = path.join(dir, ".mcp.json");
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: fill(entry.mcpServers, dir) }, null, 2));
  }
  if (entry.settings) {
    const sp = path.join(dir, ".claude/settings.json");
    mkdirSync(path.dirname(sp), { recursive: true });
    const current = existsSync(sp) ? JSON.parse(readFileSync(sp, "utf8")) : {};
    writeFileSync(sp, JSON.stringify({ ...current, ...fill(entry.settings, dir) }, null, 2));
  }
  if (entry.claudeMd) writeFileSync(path.join(dir, "CLAUDE.md"), fill(entry.claudeMd, dir));
  return mcpPath;
}

/** Runs a competitor's setup commands in the project; returns their time in ms. */
export function competitorSetup(dir, arm) {
  const started = Date.now();
  for (const command of competitor(arm).setup ?? []) {
    const result = spawnSync(fill(command, dir), { cwd: dir, shell: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000 });
    if (result.status !== 0) throw new Error(`${arm} setup failed: ${fill(command, dir)}\n${(result.stderr || result.stdout || "").slice(-800)}`);
  }
  return Date.now() - started;
}

export function applyArm(dir, arm, tool = toolForRunDir(dir)) {
  if (arm === "baseline" || arm.startsWith("cmp-")) {
    for (const f of GW_FILES) rmSync(path.join(dir, f), { recursive: true, force: true });
    return arm === "baseline" ? null : applyCompetitor(dir, arm);
  }
  const mcpPath = path.join(dir, ".mcp.json");
  const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
  // Only GraphWard's server: other entries (an npx package, a CCE server bound to the original
  // project path) would point the arm at the real project or at tools outside the comparison.
  mcp.mcpServers = { graphward: mcp.mcpServers.graphward };
  const claudeMd = path.join(dir, "CLAUDE.md");
  if (existsSync(claudeMd)) writeFileSync(claudeMd, readFileSync(claudeMd, "utf8").replace(/<!-- cce-block-version[\s\S]*?<!-- \/cce-block -->\n*/, ""));
  // Tooling runs from the frozen (or the repository's) build; project root is the sandbox.
  mcp.mcpServers.graphward.args = [path.join(tool, "dist/mcp/cli.js"), dir];
  writeFileSync(mcpPath, JSON.stringify(mcp, null, 2));
  // The hooks run the same build: the base carries the paths of the scratch it was prepared in.
  const settingsPath = path.join(dir, ".claude/settings.json");
  if (existsSync(settingsPath)) {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    for (const hook of Object.values(settings.hooks ?? {}).flat().flatMap((entry) => entry?.hooks ?? [])) {
      if (typeof hook?.command === "string") hook.command = hook.command.replace(HOOK_CLI, () => `'${cliOf(tool)}'`);
    }
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  }
  // AB_TASK_GATE=auto-low-risk mirrors the config new installs now seed (unset keeps the repo's own).
  if (process.env.AB_TASK_GATE) {
    const cp = path.join(dir, ".graphward/gw.config.json");
    const c = JSON.parse(readFileSync(cp, "utf8")); c.hooks = { ...(c.hooks || {}), taskGate: process.env.AB_TASK_GATE }; writeFileSync(cp, JSON.stringify(c, null, 2));
  }
  // AB_STOP_VERIFY=auto: Stop runs affected tests itself; ship the regenerated guidance with it.
  if (process.env.AB_STOP_VERIFY) {
    const cp = path.join(dir, ".graphward/gw.config.json");
    const c = JSON.parse(readFileSync(cp, "utf8")); c.hooks = { ...(c.hooks || {}), stopVerify: process.env.AB_STOP_VERIFY }; writeFileSync(cp, JSON.stringify(c, null, 2));
    cpSync(path.join(REPO, "CLAUDE.md"), path.join(dir, "CLAUDE.md"));
  }
  // AB_PROMPT_CONTEXT=auto|off: the CCE + graph context pack added to the user's prompt.
  if (process.env.AB_PROMPT_CONTEXT) {
    const cp = path.join(dir, ".graphward/gw.config.json");
    const c = JSON.parse(readFileSync(cp, "utf8")); c.hooks = { ...(c.hooks || {}), promptContext: process.env.AB_PROMPT_CONTEXT }; writeFileSync(cp, JSON.stringify(c, null, 2));
  }
  // AB_PROMPT_TRIAGE=auto|off: per-request lanes (answer / direct / clarify / confirm).
  if (process.env.AB_PROMPT_TRIAGE) {
    const cp = path.join(dir, ".graphward/gw.config.json");
    const c = JSON.parse(readFileSync(cp, "utf8")); c.hooks = { ...(c.hooks || {}), promptTriage: process.env.AB_PROMPT_TRIAGE }; writeFileSync(cp, JSON.stringify(c, null, 2));
  }
  // AB_VERIFY_SCOPE=affected mirrors the verification scope new installs now seed.
  if (process.env.AB_VERIFY_SCOPE) {
    const cp = path.join(dir, ".graphward/gw.config.json");
    const c = JSON.parse(readFileSync(cp, "utf8"));
    c.hooks = { ...(c.hooks || {}), verifyScope: process.env.AB_VERIFY_SCOPE, affectedTestCommand: "npm run build && node --test --test-concurrency=1 {files}" };
    writeFileSync(cp, JSON.stringify(c, null, 2));
  }
  // graphward-nopack: the full install with the prompt context pack switched off.
  if (arm === "graphward-nopack") {
    const cp = path.join(dir, ".graphward/gw.config.json");
    const c = JSON.parse(readFileSync(cp, "utf8")); c.hooks = { ...(c.hooks || {}), promptContext: "off" }; writeFileSync(cp, JSON.stringify(c, null, 2));
  }
  if (arm === "graphward-nohooks") {
    const sp = path.join(dir, ".claude/settings.json");
    const s = JSON.parse(readFileSync(sp, "utf8")); delete s.hooks; writeFileSync(sp, JSON.stringify(s, null, 2));
  }
  return mcpPath;
}

/**
 * A run directory ready for the agent: the base snapshot with the arm applied, caches restored,
 * the task's setup done and a snapshot commit. Throws, before any model call, when the run would
 * measure the wrong thing: graders' answers in the tree, a GraphWard arm without its hooks, or a
 * graph GraphWard cannot show to be current (AB_ALLOW_STALE_GRAPH=1 turns that last one into a
 * warning).
 */
export async function prepareRunDir(scratch, arm, task, dir) {
  rmSync(dir, { recursive: true, force: true });
  cpSync(path.join(scratch, "base"), dir, { recursive: true, verbatimSymlinks: true });
  if (existsSync(path.join(dir, GRADER_FILE))) throw new Error(`the base contains ${GRADER_FILE} (the graders' answers); run \`node run.mjs prepare <scratch>\` again`);
  const tool = toolRoot(scratch);
  const mcpPath = applyArm(dir, arm, tool);
  if (arm.startsWith("graphward") && arm !== "graphward-nohooks") {
    const hooks = hookProblem(dir, tool);
    if (hooks) throw new Error(`the ${arm} arm would run without GraphWard's hooks: ${hooks}. Run \`node run.mjs prepare <scratch>\` again`);
  }
  // A prebuilt CCE index and graph (AB_FIXED_DIR, or AB_REUSE_INDEX now that indexes relocate),
  // as an initialized project or a CI cache restore would have them.
  const reuse = process.env.AB_FIXED_DIR || process.env.AB_REUSE_INDEX;
  const cacheRoot = process.env.AB_CACHE_DIR || scratch;
  const cceCache = path.join(cacheRoot, "cce-cache");
  if (reuse && arm.startsWith("graphward") && existsSync(cceCache)) cpSync(cceCache, path.join(dir, ".graphward/providers/cce"), { recursive: true });
  if (arm.startsWith("graphward")) {
    // The base's own graph (rebuilt by prepare) is used when current; a graph-cache only when the
    // base's is not and the cache is, since a cache from an older snapshot leaves the graph stale.
    let problem = await graphProblem(dir, tool);
    const graphCache = path.join(cacheRoot, "graph-cache");
    const own = path.join(dir, ".graphward/graph");
    if (problem && reuse && existsSync(graphCache)) {
      const backup = path.join(dir, ".graphward/graph-base");
      if (existsSync(own)) cpSync(own, backup, { recursive: true });
      cpSync(graphCache, own, { recursive: true });
      if (await graphProblem(dir, tool)) { rmSync(own, { recursive: true, force: true }); if (existsSync(backup)) renameSync(backup, own); }
      else problem = undefined;
      rmSync(backup, { recursive: true, force: true });
    }
    if (problem && !process.env.AB_ALLOW_STALE_GRAPH) throw new Error(`the ${arm} arm's run directory: ${problem}. Run \`node run.mjs prepare <scratch>\` again (or set AB_ALLOW_STALE_GRAPH=1)`);
    if (problem) console.error(`warning: ${problem}`);
  }
  if (task.setup) { task.setup(dir); if (existsSync(path.join(dir, "scripts/build.mjs"))) run(dir, process.execPath, ["scripts/build.mjs"]); }
  run(dir, "git", ["init", "-q"]);
  run(dir, "git", ["-c", "user.email=ab@bench", "-c", "user.name=ab", "add", "-A"]);
  run(dir, "git", ["-c", "user.email=ab@bench", "-c", "user.name=ab", "commit", "-qm", "snapshot"]);
  // After the snapshot commit, so a competitor's index files are not part of the change the
  // graders and GraphWard's hooks see; they stay untracked, as a user's local index would be.
  const competitorSetupMs = arm.startsWith("cmp-") ? competitorSetup(dir, arm) : undefined;
  return { mcpPath, competitorSetupMs };
}

/**
 * GraphWard's Stop starts the wider affected tests in the background, and they outlive the turn. The
 * turn's time is already measured; left running they would slow the job next to this one and change
 * what a grader sees in `dir`. Ends only a `verify <dir>` process of this run directory.
 */
export async function stopBackgroundVerify(dir) {
  const mine = () => (spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).stdout || "").split("\n")
    .filter(line => line.trimEnd().endsWith(` verify ${dir}`)).map(line => Number(line.trim().split(/\s+/)[0])).filter(pid => pid > 1 && pid !== process.pid);
  const found = mine();
  for (const pid of found) try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  for (let i = 0; i < 40 && mine().length; i++) await new Promise(resolve => setTimeout(resolve, 250));
  return found.length;
}

async function one(scratch, arm, taskId, rep) {
  const task = TASKS[taskId];
  if (!task) throw new Error(`unknown task ${taskId}`);
  const id = `${taskId}__${arm}__r${rep}`;
  // AB_FIXED_DIR: every run uses one path, so a CCE index built there once (CCE indexes are bound
  // to an absolute project path) can be reused. Runs must then be sequential (concurrency 1).
  const dir = process.env.AB_FIXED_DIR ? path.join(scratch, "runs", "FIXED") : path.join(scratch, "runs", id);
  const outDir = path.join(scratch, "results");
  mkdirSync(outDir, { recursive: true });
  const { mcpPath, competitorSetupMs } = await prepareRunDir(scratch, arm, task, dir);

  // The full GraphWard arm needs session persistence so a simulated user can paste the
  // task-contract approval challenge as a second prompt (what a human does interactively).
  const persist = arm === "graphward" || arm === "graphward-nopack";
  const common = ["--model", MODEL, "--output-format", "stream-json", "--verbose",
    "--permission-mode", "bypassPermissions", "--setting-sources", "project,local",
    "--strict-mcp-config", "--max-budget-usd", BUDGET];
  if (process.env.AB_EFFORT) common.push("--effort", process.env.AB_EFFORT);
  if (!persist) common.push("--no-session-persistence");
  if (mcpPath) common.push("--mcp-config", mcpPath);
  const invoke = (args) => new Promise((resolve) => {
    const child = spawn(CLAUDE, args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "ab-bench" } });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS);
    child.on("close", (code) => { clearTimeout(timer); resolve({ out, err, code }); });
  });
  const parse = (out) => out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const started = Date.now();
  const stream = await invoke(["-p", task.prompt, ...common]);
  let events = parse(stream.out);
  const results = [events.findLast((e) => e.type === "result") || {}];
  let prompts = 1;
  const MAX_APPROVALS = 2;
  while (persist && prompts <= MAX_APPROVALS) {
    const last = results.at(-1);
    const text = String(last.result || "");
    const challenge = /Approve GraphWard task [0-9a-f-]{36} revision \d+ [0-9a-f]{64}/.exec(text) || /Accept reduced context for GraphWard task [0-9a-f-]{36} [0-9a-f]{64} generation [0-9a-f]{64}/.exec(text);
    if (!challenge || !last.session_id) break;
    const next = await invoke(["-p", challenge[0], "--resume", last.session_id, ...common]);
    stream.out += next.out; stream.err += next.err; stream.code = next.code;
    const ev = parse(next.out); events = events.concat(ev);
    results.push(ev.findLast((e) => e.type === "result") || {});
    prompts++;
  }
  // Cross-session tasks: each later prompt is a fresh session (no --resume) in the same directory,
  // as when the user comes back the next day. Only what is on disk carries over.
  const sessions = [{ events: events.length }];
  for (const later of task.laterSessions ?? []) {
    const next = await invoke(["-p", later, ...common.filter(arg => arg !== "--no-session-persistence"), "--no-session-persistence"]);
    stream.out += next.out; stream.err += next.err; stream.code = next.code;
    const ev = parse(next.out); events = events.concat(ev);
    results.push(ev.findLast((e) => e.type === "result") || {});
    sessions.push({ events: events.length });
    prompts++;
  }
  const sessionMetrics = sessions.length > 1 ? sessions.map((s, i) => runMetrics(events.slice(i ? sessions[i - 1].events : 0, s.events))) : undefined;
  const wallMs = Date.now() - started;
  await stopBackgroundVerify(dir);
  writeFileSync(path.join(outDir, `${id}.stream.jsonl`), stream.out);
  // Every result segment and any timed-out tail counts, not just the last result (see metrics.mjs).
  const metrics = runMetrics(events);
  const result = {
    ...results.at(-1),
    num_turns: metrics.turns,
    total_cost_usd: metrics.cost,
    duration_ms: metrics.durationMs,
    usage: metrics.usage,
  };
  const toolUses = [];
  const hookBlocks = [];
  for (const e of events) {
    if (e.type === "assistant") for (const c of e.message?.content || []) if (c.type === "tool_use") toolUses.push(c.name);
    if (e.type === "user") for (const c of e.message?.content || []) if (c.type === "tool_result" && c.is_error && /hook|GraphWard|task contract/i.test(JSON.stringify(c.content))) hookBlocks.push(String(typeof c.content === "string" ? c.content : JSON.stringify(c.content)).slice(0, 200));
  }
  const toolCounts = toolUses.reduce((a, n) => ({ ...a, [n]: (a[n] || 0) + 1 }), {});
  // An account usage/rate limit says nothing about the arm: record it as infrastructure, ungraded.
  // Any session's result counts: a later session can fail on the network after a good first one.
  const infra = results.some(item => /hit your .{0,20}limit|usage limit|rate limit|overloaded|failed to authenticate|authentication_failed|claude auth login|can't reach the API server|connection_failed|ENOTFOUND|ECONNRESET/i.test(String(item.result || "")) && (item.is_error || !item.num_turns || item.num_turns <= 1));
  let grade;
  if (infra) grade = { pass: false, score: 0, detail: "infra: usage, rate limit or sign-in" };
  else try { grade = task.grade(dir, result.result || ""); } catch (e) { grade = { pass: false, score: 0, detail: `grader error: ${e.message}` }; }
  const record = {
    id, arm, task: taskId, rep: Number(rep), model: MODEL, effort: process.env.AB_EFFORT, exitCode: stream.code, prompts, infra,
    ...(sessionMetrics ? { sessions: sessionMetrics.map(m => ({ turns: m.turns, cost: m.cost, durationMs: m.durationMs, usage: m.usage })) } : {}),
    ...(competitorSetupMs !== undefined ? { competitorSetupMs } : {}),
    subtype: result.subtype ?? null, isError: result.is_error ?? null,
    numTurns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null, incomplete: metrics.incomplete,
    durationMs: result.duration_ms ?? null, wallMs, usage: result.usage ?? null,
    toolCalls: toolUses.length, toolCounts,
    mcpCalls: toolUses.filter((n) => n.startsWith("mcp__")).length,
    hookBlocks: hookBlocks.length, hookBlockSamples: hookBlocks.slice(0, 3),
    grade, finalTextTail: String(result.result || "").slice(-600), stderrTail: stream.err.slice(-400),
  };
  // Infrastructure failures are not kept as results, so a later matrix run retries them.
  writeFileSync(path.join(outDir, infra ? `${id}.infra.txt` : `${id}.json`), JSON.stringify(record, null, 2));
  // Each run copy (repo snapshot + CCE index + graph) is hundreds of MB; keep it only on request.
  if (!process.env.AB_KEEP_RUNS) rmSync(dir, { recursive: true, force: true });
  if (infra) { console.log(`INFRA ${id}: ${String(result.result || "").slice(0, 120)}`); process.exit(3); }
  console.log(JSON.stringify({ id, prompts, pass: grade.pass, score: grade.score, turns: record.numTurns, cost: record.costUsd, tools: record.toolCalls, mcp: record.mcpCalls, hookBlocks: record.hookBlocks }));
}

// Imported by the spec benchmark for prepare/applyArm; only run the CLI when executed directly.
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const [cmd, scratch, ...rest] = process.argv.slice(2);
  if (cmd === "prepare") prepare(scratch);
  else if (cmd === "one") await one(scratch, ...rest);
  else { console.error("usage: run.mjs prepare|one <scratch> [arm task rep]"); process.exit(1); }
}
