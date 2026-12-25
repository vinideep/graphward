/**
 * The first hour of somebody new, with the package as it would be published and an empty home folder:
 *   1. set up a web project on one machine and commit it
 *   2. clone it on another machine, where the first machine's paths do not exist
 *   3. work in it: a request, an edit through the shell, a failing and a passing end of turn
 *   4. the same in a second worktree
 *   5. a Python project whose pytest exists only in its own .venv
 * Hooks run through the command lines in the settings file, as Claude Code runs them. Nothing here
 * calls a model or downloads the optional search tools.
 *
 *   node scripts/newcomer.mjs [--keep]
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = realpathSync(mkdtempSync(path.join(tmpdir(), "graphward-newcomer-")));
const windows = process.platform === "win32";
// npm is a script: started through Node itself, no shell reads the arguments, and a path may hold spaces.
const npmScript = [process.env.npm_execpath, path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), path.join(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js")]
  .find(file => file && /npm-cli\.js$/.test(file) && existsSync(file));
const npm = (args, options) => npmScript ? spawnSync(process.execPath, [npmScript, ...args], { encoding: "utf8", ...options }) : spawnSync("npm", args, { encoding: "utf8", ...options });

const checks = [];
const check = (name, passed, detail = "") => { checks.push(passed); console.log(`${passed ? "ok  " : "FAIL"} ${name}${passed || !detail ? "" : `\n     ${String(detail).trim().slice(0, 1500).replace(/\n/g, "\n     ")}`}`); };

function machine(name) {
  const home = path.join(base, name, "home"), app = path.join(base, name, "app");
  for (const directory of [home, app]) mkdirSync(directory, { recursive: true });
  // Nothing of the person running this counts: not their Git settings, and not the repository of a Git hook that started it.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GRAPHWARD_|GW_|CLAUDE|NODE_TEST_CONTEXT|XDG_|GIT_)/i.test(key)));
  writeFileSync(path.join(home, ".gitconfig"), "");
  Object.assign(env, { HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "n", GIT_AUTHOR_EMAIL: "n@example.invalid", GIT_COMMITTER_NAME: "n", GIT_COMMITTER_EMAIL: "n@example.invalid" });
  const run = (command, args, cwd, options = {}) => spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 180_000, ...options });
  const cli = path.join(app, "node_modules", "graphward", "dist", "cli", "index.js");
  return {
    app, env, run,
    git: (cwd, ...args) => { const result = run("git", args, cwd); if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`); return result.stdout; },
    graphward: (cwd, ...args) => { const result = run(process.execPath, [cli, ...args], cwd); return { ...result, text: `${result.stdout}${result.stderr}` }; },
    /** What Claude Code does with the project's settings file for one event. */
    hook(cwd, event, input) {
      const settings = JSON.parse(readFileSync(path.join(cwd, ".claude", "settings.json"), "utf8"));
      const group = settings.hooks[event].find(({ matcher }) => !matcher || new RegExp(matcher).test(input.tool_name ?? ""));
      const result = run(group.hooks[0].command, [], cwd, { shell: true, env: { ...env, CLAUDE_PROJECT_DIR: cwd }, input: JSON.stringify({ session_id: "first", cwd, hook_event_name: event, ...input }) });
      let output = {};
      try { output = JSON.parse(result.stdout); } catch { /* silent */ }
      return { status: result.status, output, note: output.hookSpecificOutput?.additionalContext ?? "", raw: `${result.status} ${result.stdout}${result.stderr}` };
    },
  };
}

const put = (root, files) => { for (const [file, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), text); } };
const modules = root => { try { return JSON.parse(readFileSync(path.join(root, ".graphward/graph/dependency-graph.json"), "utf8")).nodes.filter(node => node.kind === "module" && node.path).length; } catch { return 0; } };
const pause = milliseconds => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
const until = (condition, milliseconds = 30_000) => { for (const end = Date.now() + milliseconds; Date.now() < end; pause(200)) if (condition()) return true; return condition(); };

const PRICE = "export function price(amount) {\n  return amount * 2;\n}\n";
const web = {
  "package.json": JSON.stringify({ name: "web", private: true, type: "module", scripts: { test: "node --test test/price.test.js" }, dependencies: { react: "19.0.0" } }, null, 2) + "\n",
  ".gitignore": "node_modules/\n",
  "src/price.js": PRICE,
  "src/Cart.jsx": "import { price } from './price.js';\n// price(1) is explained in the docs\nexport const Cart = ({ items }) => <p>Don't pay {price(items.length)}</p>;\n",
  "test/price.test.js": "import test from 'node:test';\nimport assert from 'node:assert';\nimport { price } from '../src/price.js';\ntest('doubles', () => assert.equal(price(2), 4));\n",
};

/** One working session in a project that has just arrived on this machine. */
function session(at, root, label) {
  const start = at.hook(root, "SessionStart", { source: "startup" });
  check(`${label}: the session starts`, start.status === 0, start.raw);
  check(`${label}: the code map is there`, until(() => modules(root) >= 3), `${modules(root)} files mapped`);
  const asked = at.hook(root, "UserPromptSubmit", { prompt: "Change price in src/price.js so it takes a currency as well" });
  check(`${label}: the first request gets a note about the right file`, /src\/price\.js/.test(asked.note), asked.raw);
  pause(30);
  const command = { tool_name: "Bash", tool_use_id: `${label}-1`, tool_input: { command: "python3 change.py" } };
  check(`${label}: a shell command is let through`, !/deny/.test(at.hook(root, "PreToolUse", command).raw));
  put(root, { "src/price.js": "export function price(amount, currency) {\n  return currency + amount * 2;\n}\n" });
  const edited = at.hook(root, "PostToolUse", { ...command, tool_response: { stdout: "", stderr: "" } });
  check(`${label}: a shell edit gets the caller note, without the comment`, /src\/Cart\.jsx:3 \(1 argument\)/.test(edited.note) && !/Cart\.jsx:2/.test(edited.note), edited.raw);
  const failed = at.hook(root, "Stop", {});
  check(`${label}: a failing test goes back to the agent`, failed.output.decision === "block" && /doubles|price\.test/.test(failed.output.reason), failed.raw);
  put(root, { "src/price.js": "export function price(amount) {\n  return amount + amount;\n}\n" });
  const passed = at.hook(root, "Stop", { stop_hook_active: true });
  check(`${label}: the repaired change ends the turn silently`, passed.status === 0 && !passed.output.decision && !passed.output.systemMessage, passed.raw);
}

let failure;
try {
  const npmCache = npm(["config", "get", "cache"], { cwd: repository }).stdout?.trim();
  const packed = npm(["pack", "--json", "--ignore-scripts", "--pack-destination", base], { cwd: repository });
  const archive = path.join(base, readdirSync(base).find(file => file.endsWith(".tgz")) ?? `missing: ${packed.error ?? packed.stderr}`);
  const first = machine("first"), second = machine("second");
  writeFileSync(path.join(first.app, "package.json"), "{}");
  const installed = npm(["install", archive, "--omit=dev", "--prefer-offline", "--no-audit", "--no-fund", ...(npmCache ? ["--cache", npmCache] : [])], { cwd: first.app, env: first.env, timeout: 180_000 });
  check("the package installs", installed.status === 0, installed.error ?? installed.stderr);
  cpSync(first.app, second.app, { recursive: true });

  const original = path.join(base, "first", "web");
  put(original, web);
  first.git(original, "init", "-q");
  const setup = first.graphward(original, "--yes", "--lightweight", "--ide", "claude-code");
  check("setup works without questions", setup.status === 0 && /is set up/.test(setup.text), setup.text);
  const healthy = first.graphward(original, "status");
  check("a new project is healthy", healthy.status === 0 && /All good/.test(healthy.text), healthy.text);
  first.git(original, "add", "-A");
  first.git(original, "commit", "-qm", "start");

  const clone = path.join(base, "second", "web");
  second.git(base, "clone", "-q", original, clone);
  renameSync(first.app, `${first.app}-gone`);
  // Claude Code blocks a tool call on exit code 2 only.
  const lost = second.hook(clone, "PreToolUse", { tool_name: "Edit", tool_input: { file_path: path.join(clone, "src/price.js") } });
  check("clone: settings from another machine do not block an edit", lost.status !== 2 && !lost.output.hookSpecificOutput?.permissionDecision, lost.raw);
  const updated = second.graphward(clone, "update");
  check("clone: graphward update repairs it", updated.status === 0, updated.text);
  check("clone: the hooks point at this machine", readFileSync(path.join(clone, ".claude/settings.json"), "utf8").includes(JSON.stringify(second.app).slice(1, -1)));
  const status = second.graphward(clone, "status");
  check("clone: status is healthy", status.status === 0 && /All good/.test(status.text), status.text);
  session(second, clone, "clone");
  const counts = second.graphward(clone, "status");
  check("clone: status shows what happened", /1 through the shell/.test(counts.text) && /Hook errors: 0/.test(counts.text), counts.text);

  second.git(clone, "checkout", "-q", "--", "src");
  second.git(clone, "add", "-A");
  second.git(clone, "commit", "-qm", "paths");
  const worktree = path.join(base, "second", "worktree");
  second.git(clone, "worktree", "add", "-q", worktree, "-b", "other");
  session(second, worktree, "worktree");

  if (!windows) {
    const python = path.join(base, "second", "python");
    put(python, {
      ".gitignore": ".venv/\n", "pyproject.toml": "[project]\nname = \"p\"\nversion = \"0\"\n\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n", "app/__init__.py": "",
      "app/price.py": "def price(amount):\n    return amount * 2\n", "tests/test_price.py": "from app.price import price\n\ndef test_price():\n    assert price(2) == 4\n",
      // Stands in for pytest: the point is which program is started, and from where.
      ".venv/bin/pytest": `#!/bin/sh\n'''exec' "${path.join(python, ".venv/bin/python")}" "$0" "$@"\n`,
      ".venv/bin/python": "#!/bin/sh\necho ran >> .venv/ran\ngrep -q 'amount \\* 2' app/price.py && echo '1 passed in 0.01s' && exit 0\necho 'FAILED tests/test_price.py::test_price'; echo '1 failed in 0.01s'; exit 1\n",
    });
    for (const program of ["pytest", "python"]) chmodSync(path.join(python, ".venv/bin", program), 0o755);
    second.git(python, "init", "-q");
    const set = second.graphward(python, "--yes", "--lightweight", "--ide", "claude-code");
    check("python: setup works", set.status === 0, set.text);
    second.git(python, "add", "-A");
    second.git(python, "commit", "-qm", "start");
    put(python, { "app/price.py": "def price(amount):\n    return amount * 3\n" });
    const stop = second.hook(python, "Stop", {});
    check("python: pytest from .venv runs, and its failure goes back to the agent", existsSync(path.join(python, ".venv/ran")) && stop.output.decision === "block" && /test_price/.test(stop.output.reason), stop.raw);
  }
} catch (error) { failure = error; }

/** The command line of a process: from `ps`, or from /proc where a small container has no `ps`. */
const commandLine = pid => spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout || (() => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { return ""; } })();

// The warm hook process outlives a session by 15 minutes. Windows has none, and a process number from
// the log could belong to any other program by now, so only one started from this folder is ended.
if (!windows) for (const project of ["first/web", "second/web", "second/worktree", "second/python"]) {
  let log = "";
  try { log = readFileSync(path.join(base, project, ".graphward/.hooks-state/events.jsonl"), "utf8"); } catch { continue; }
  for (const pid of new Set([...log.matchAll(/"processId":(\d+)/g)].map(match => Number(match[1])))) {
    if (!commandLine(pid).includes(path.basename(base))) continue;
    try { process.kill(pid); } catch { /* it has ended */ }
  }
}

if (process.argv.includes("--keep")) console.log(`Kept: ${base}`);
else { try { rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); } catch (error) { console.log(`Could not remove ${base}: ${error.message}`); } }
const failed = checks.filter(passed => !passed).length;
if (failure) console.error(failure);
console.log(failure ? `Stopped early: ${checks.length - failed} of the ${checks.length} checks before the error passed, the rest did not run` : `${checks.length - failed} of ${checks.length} checks passed`);
process.exit(failure || failed ? 1 : 0);
