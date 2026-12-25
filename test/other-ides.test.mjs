/**
 * What GraphWard installs outside Claude Code: short instructions that promise only what is there,
 * the MCP connection, and an end-of-turn hook that runs the affected tests. Payloads and answers
 * follow each host's hook documentation as read on 2026-12-23 (see src/adapters/capabilities.ts).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { renderAdapters } from "../dist/adapters/index.js";
import { clineSetupStep } from "../dist/adapters/cline-setup.js";
import { HOST_PROFILES } from "../dist/adapters/capabilities.js";
import { copilotHookSettings, codexHookSettings, commandCodeHookSettings, cursorHookSettings, defaultConfigFile, geminiHookSettings, normalizeInput, runHook, STOP_HOOK_TIMEOUT_SECONDS } from "../dist/hooks/index.js";
import { install, uninstall } from "../dist/installer/index.js";
import { readRecords } from "../dist/verify/index.js";
import { IDE_IDS } from "../dist/types.js";

const INSTRUCTIONS = {
  "claude-code": "CLAUDE.md", codex: "AGENTS.md", commandcode: "AGENTS.md", generic: "AGENTS.md",
  antigravity: ".agents/rules/graphward.md", "antigravity-cli": ".agents/rules/graphward.md", cursor: ".cursor/rules/graphward.mdc",
  "github-copilot": ".github/copilot-instructions.md", "gemini-cli": "GEMINI.md", cline: ".clinerules/graphward.md", "roo-code": ".roo/rules/graphward.md",
};
const RUNS_TESTS = /When you finish, GraphWard runs the affected tests/;

async function temp(t, name = "gw-ides-") {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), name)));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}
const at = (files, name) => files.find(item => item.path === name)?.content;

test("every IDE gets the short instructions, and they promise only what is installed", async t => {
  const root = await temp(t);
  assert.deepEqual(Object.keys(INSTRUCTIONS).sort(), [...IDE_IDS].sort());
  for (const ide of IDE_IDS) {
    const files = await renderAdapters([ide], root);
    const text = at(files, INSTRUCTIONS[ide]);
    assert.ok(text, ide);
    assert.ok(text.length < 1700, `${ide}: ${text.length} characters`);
    assert.doesNotMatch(text, /engineering-orchestrator|decompose-backlog|deliver-backlog|\btdd\b|create-project|human approval|Task gate/i, ide);
    for (const name of text.match(/`[a-z]+(?:-[a-z]+)+`/g) ?? []) {
      assert.ok(files.some(item => item.path.includes(`/${name.slice(1, -1)}/SKILL.md`)), `${ide} names ${name}, which is not installed`);
    }
    const profile = HOST_PROFILES[ide];
    const hooks = profile.hookPath && at(files, profile.hookPath);
    assert.equal(RUNS_TESTS.test(text), /hook stop --host/.test(hooks ?? ""), `${ide}: the promise to run tests matches its stop hook`);
    assert.equal(/ verify \./.test(text), !hooks, `${ide}: without hooks the agent verifies itself`);
    const connected = profile.mcpPath && /graphward/.test(at(files, profile.mcpPath) ?? "");
    if (!/when they are connected/.test(text)) assert.ok(connected, `${ide}: names the tools as available`);
    assert.equal(/context note/.test(text), /hook user-prompt-submit --host/.test(hooks ?? "") || ide === "commandcode", `${ide}: the context note needs a hook that brings it`);
    assert.equal(/first tool result/.test(text), ["github-copilot", "commandcode"].includes(ide), ide);
  }
});

test("IDEs that share AGENTS.md install together, and it says what holds for all of them", async t => {
  const root = await temp(t);
  const shared = ["codex", "antigravity-cli", "commandcode", "generic"];
  for (const one of shared) for (const other of shared) {
    const text = at(await renderAdapters([one, other], root), "AGENTS.md");
    assert.equal(RUNS_TESTS.test(text), one !== "generic" && other !== "generic", `${one} + ${other}`);
    assert.equal(/context note/.test(text), one !== "generic" && other !== "generic", `${one} + ${other}`);
  }
  const all = await renderAdapters([...IDE_IDS], root);
  assert.match(at(all, "AGENTS.md"), /when they are connected.*verify \./s);
  assert.deepEqual(all.find(item => item.path === ".mcp.json").owners.sort(), ["claude-code", "commandcode", "github-copilot"]);
});

test("\"instructions\": \"full\" keeps the long rules everywhere", async t => {
  const root = await temp(t);
  await mkdir(path.join(root, ".graphward"));
  await writeFile(path.join(root, ".graphward/gw.config.json"), JSON.stringify({ instructions: "full" }));
  for (const ide of IDE_IDS) assert.ok(at(await renderAdapters([ide], root), INSTRUCTIONS[ide]).length > 3000, ide);
});

test("Copilot, Gemini CLI and Command Code are connected to the MCP server; Cline's step is spelled out", async t => {
  const root = await temp(t);
  for (const [ide, file] of [["github-copilot", ".mcp.json"], ["commandcode", ".mcp.json"], ["gemini-cli", ".gemini/settings.json"]]) {
    const files = await renderAdapters([ide], root);
    const server = JSON.parse(at(files, file)).mcpServers.graphward;
    assert.equal(server.command, await realpath(process.execPath), ide);
    assert.deepEqual([path.basename(path.dirname(server.args[0])), server.args[1]], ["mcp", root], ide);
    assert.ok(at(files, ".graphward/gw.config.json"), `${ide} gets the settings that turn the end-of-turn tests on`);
  }
  const step = clineSetupStep(root).join("\n");
  assert.match(step, /cline mcp add graphward --yes -- /);
  assert.ok(step.includes(JSON.stringify(root)) && /mcpServers/.test(step));
  assert.doesNotMatch(JSON.stringify(await renderAdapters(["cline"], root)), /cline_mcp_settings/);
});

test("the generated hook files use each host's own layout, names and time unit", () => {
  const seconds = STOP_HOOK_TIMEOUT_SECONDS;
  const copilot = JSON.parse(copilotHookSettings());
  assert.equal(copilot.version, 1);
  assert.deepEqual(Object.keys(copilot.hooks), ["sessionStart", "userPromptSubmitted", "postToolUse", "agentStop"]);
  assert.equal(copilot.hooks.agentStop[0].timeoutSec, seconds);
  assert.equal(copilot.hooks.postToolUse[0].matcher, undefined, "any first tool call can carry the note");
  assert.match(copilot.hooks.agentStop[0].powershell, /^if \(Test-Path -LiteralPath '.+'\) \{ \$input \| & '.+' '.+' hook stop --host github-copilot \}$/);
  const gemini = JSON.parse(geminiHookSettings("darwin")).hooks;
  assert.deepEqual(Object.keys(gemini), ["SessionStart", "BeforeAgent", "AfterTool", "AfterAgent"]);
  assert.equal(gemini.AfterAgent[0].hooks[0].timeout, seconds * 1000, "Gemini CLI counts milliseconds");
  assert.match(JSON.parse(geminiHookSettings("win32")).hooks.AfterAgent[0].hooks[0].command, /^\$input \| & '/);
  const command = JSON.parse(commandCodeHookSettings()).hooks;
  assert.deepEqual(Object.keys(command), ["SessionStart", "PostToolUse", "Stop"]);
  assert.equal(command.Stop[0].hooks[0].timeout, seconds);
  assert.equal(JSON.parse(codexHookSettings()).hooks.Stop[0].hooks[0].timeout, seconds);
  assert.equal(JSON.parse(codexHookSettings()).hooks.PreToolUse[0].hooks[0].timeout, 30);
  assert.equal(JSON.parse(cursorHookSettings()).hooks.stop[0].timeout, seconds);
});

test("Copilot's command does nothing where this machine's paths do not exist (the cloud agent)", { skip: process.platform === "win32" }, () => {
  const { bash } = JSON.parse(copilotHookSettings()).hooks.agentStop[0];
  const elsewhere = bash.replaceAll("/dist/cli/index.js", "/not-here/index.js");
  assert.notEqual(elsewhere, bash);
  assert.equal(execFileSync("bash", ["-c", elsewhere], { input: "{}", encoding: "utf8" }), "");
});

const EDIT = {
  "github-copilot": root => ({ sessionId: "s", timestamp: 1, cwd: root, toolName: "edit", toolArgs: { path: path.join(root, "src/a.js"), old_str: "1", new_str: "2" }, toolResult: { resultType: "success", textResultForLlm: "ok" } }),
  "gemini-cli": root => ({ session_id: "s", transcript_path: "", cwd: root, hook_event_name: "AfterTool", timestamp: "2026-12-23T00:00:00Z", tool_name: "replace", tool_input: { file_path: path.join(root, "src/a.js") }, tool_response: { llmContent: "ok" } }),
  commandcode: root => ({ session_id: "s", transcript_path: "", cwd: root, hook_event_name: "PostToolUse", tool_name: "edit_file", tool_input: { file_path: path.join(root, "src/a.js") }, tool_response: "ok" }),
};
const STOP = {
  "github-copilot": (root, again) => ({ sessionId: "s", timestamp: 1, cwd: root, transcriptPath: "", stopReason: "end_turn", stop_hook_active: again }),
  "gemini-cli": (root, again) => ({ session_id: "s", transcript_path: "", cwd: root, hook_event_name: "AfterAgent", timestamp: "2026-12-23T00:00:00Z", prompt: "p", prompt_response: "done", stop_hook_active: again }),
  commandcode: (root, again) => ({ session_id: "s", transcript_path: "", cwd: root, hook_event_name: "Stop", stop_hook_active: again }),
  codex: (root, again) => ({ session_id: "s", transcript_path: null, cwd: root, hook_event_name: "Stop", stop_hook_active: again }),
  cursor: (root, again) => ({ conversation_id: "s", hook_event_name: "stop", cursor_version: "3", workspace_roots: [root], status: "completed", loop_count: again ? 1 : 0 }),
};
const call = async (event, host, root, payload) => {
  const { exitCode, stdout } = await runHook(event, root, normalizeInput(host, JSON.stringify(payload)), host);
  assert.equal(exitCode, 0, host);
  return stdout ? JSON.parse(stdout) : undefined;
};

test("tool payloads are read in each host's shape", () => {
  for (const [host, payload] of Object.entries(EDIT)) {
    const input = normalizeInput(host, JSON.stringify(payload("/p")));
    assert.deepEqual([input.session_id, input.cwd, input.tool_name, input.tool_input.file_path], ["s", "/p", "Edit", path.join("/p", "src/a.js")], host);
  }
  const text = normalizeInput("github-copilot", JSON.stringify({ sessionId: "s", toolName: "create", toolArgs: JSON.stringify({ path: "/p/b.js" }) }));
  assert.deepEqual([text.tool_name, text.tool_input.file_path], ["Write", "/p/b.js"], "arguments sent as JSON text");
  assert.equal(normalizeInput("gemini-cli", JSON.stringify({ tool_name: "constructor", tool_input: {} })).tool_name, "constructor");
  for (const bad of ["", "null", "[]", '{"toolArgs":"{"}', '{"toolName":5,"toolArgs":7}']) assert.doesNotThrow(() => normalizeInput("github-copilot", bad), bad);
});

async function project(t, hookFiles = {}) {
  const root = await temp(t, "gw-ides-stop-");
  await mkdir(path.join(root, "src")); await mkdir(path.join(root, "test")); await mkdir(path.join(root, ".graphward/graph"), { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }));
  await writeFile(path.join(root, "src/a.js"), "export function a(x) {\n  return x;\n}\n");
  await writeFile(path.join(root, "src/b.js"), 'import { a } from "./a.js";\nexport const b = () => a(1);\n');
  await writeFile(path.join(root, "test/a.test.mjs"), 'import test from "node:test"; import assert from "node:assert"; import { a } from "../src/a.js"; test("a", () => assert.equal(a(1), 1));\n');
  await writeFile(path.join(root, ".gitignore"), ".graphward/\n");
  await writeFile(path.join(root, ".graphward/install-manifest.json"), "{}");
  await writeFile(path.join(root, ".graphward/gw.config.json"), JSON.stringify({ providers: { policy: "native" }, hooks: { verifyScope: "affected", affectedTestCommand: "node --test {files}", stopVerify: "auto", requireValidationOnStop: true, taskGate: "off" } }));
  for (const [name, content] of Object.entries(hookFiles)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), content); }
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q"); git("config", "user.email", "t@example.com"); git("config", "user.name", "t"); git("add", "-A"); git("commit", "-qm", "base");
  const { buildGraph } = await import("../dist/graph/index.js");
  await buildGraph(root);
  return root;
}

for (const [host, field] of [["github-copilot", "reason"], ["gemini-cli", "reason"], ["commandcode", "reason"], ["codex", "reason"], ["cursor", "followup_message"]]) {
  test(`${host}: the end of a turn runs the affected tests and sends a failure back once`, async t => {
    const root = await project(t, { ".codex/hooks.json": codexHookSettings(), ".cursor/hooks.json": cursorHookSettings() });
    const payload = again => STOP[host](root, again);
    assert.equal(await call("stop", host, root, payload(false)), undefined, "nothing changed");
    await writeFile(path.join(root, "src/a.js"), "export function a(x) {\n  return x + 1;\n}\n");
    const failed = await call("stop", host, root, payload(false));
    assert.match(failed[field], /ran the affected tests.*failed/s);
    if (field === "reason") assert.equal(failed.decision, "block");
    assert.equal((await readRecords(root))[0].verdict, "fail");
    const again = await call("stop", host, root, payload(true));
    assert.ok(!again?.reason && !again?.followup_message, "an unchanged failure is not sent back twice");
    if (host === "github-copilot") assert.deepEqual([again.type, /NOT VERIFIED/.test(again.message)], ["progress", true]);
    else if (host !== "cursor") assert.match(again.systemMessage, /NOT VERIFIED/);
    await writeFile(path.join(root, "src/a.js"), "export function a(x) {\n  return x * 1;\n}\n");
    assert.equal(await call("stop", host, root, payload(true)), undefined, "passing tests end the turn silently");
    assert.equal((await readRecords(root))[0].verdict, "pass");
  });
}

test("Codex and Cursor are still told to verify while their hook files have the old short limit", async t => {
  const old = text => JSON.stringify(JSON.parse(text), (key, value) => key === "timeout" ? 30 : value);
  const root = await project(t, { ".codex/hooks.json": old(codexHookSettings()), ".cursor/hooks.json": old(cursorHookSettings()) });
  await writeFile(path.join(root, "src/a.js"), "export function a(x) {\n  return x + 1;\n}\n");
  assert.match((await call("stop", "codex", root, STOP.codex(root, false))).reason, /no passing verification record/);
  assert.match((await call("stop", "cursor", root, STOP.cursor(root, false))).followup_message, /no passing verification record/);
  assert.equal((await readRecords(root)).length, 0);
});

test("an edit that breaks a caller is answered in each host's format", async t => {
  for (const [host, payload] of Object.entries(EDIT)) {
    const root = await project(t);
    await writeFile(path.join(root, "src/a.js"), "export function renamed(x) {\n  return x;\n}\n");
    const answer = await call("post-tool-use", host, root, payload(root));
    const note = host === "github-copilot" ? answer.additionalContext : answer.hookSpecificOutput.additionalContext;
    assert.match(note, /src\/b\.js/, host);
    if (host !== "github-copilot") assert.equal(answer.hookSpecificOutput.hookEventName, host === "gemini-cli" ? "AfterTool" : "PostToolUse");
  }
});

const PROMPT = "Rename the function a in src/a.js to double and update everything that calls it";
const NOTE = /src\/a\.js/;
/** Prompt notes on, as a new install sets them. */
async function withNotes(t) {
  const root = await project(t);
  const file = path.join(root, ".graphward/gw.config.json");
  const config = JSON.parse(await readFile(file, "utf8"));
  const { promptContext, promptTriage } = JSON.parse(defaultConfigFile()).hooks;
  assert.deepEqual([promptContext, promptTriage], ["auto", "auto"]);
  await writeFile(file, JSON.stringify({ ...config, hooks: { ...config.hooks, promptContext, promptTriage } }));
  return root;
}

test("Gemini CLI, Cursor and Antigravity add the context note to the request", async t => {
  const root = await withNotes(t);
  const gemini = await call("user-prompt-submit", "gemini-cli", root, { session_id: "g", cwd: root, hook_event_name: "BeforeAgent", prompt: PROMPT });
  assert.equal(gemini.hookSpecificOutput.hookEventName, "BeforeAgent");
  assert.match(gemini.hookSpecificOutput.additionalContext, NOTE);
  const cursor = prompt => call("user-prompt-submit", "cursor", root, { conversation_id: "c", hook_event_name: "beforeSubmitPrompt", cursor_version: "3", workspace_roots: [root], prompt });
  const answer = await cursor(PROMPT);
  assert.equal(answer.continue, true);
  assert.match(answer.additional_context, NOTE);
  assert.deepEqual(await cursor("thanks"), { continue: true }, "Cursor always gets an answer");
  // PreInvocation runs before every model call of a turn.
  const model = (extra = {}) => call("user-prompt-submit", "antigravity", root, { conversationId: "a", workspacePaths: [root], hookEventName: "PreInvocation", invocationNum: 0, lastUserInput: PROMPT, ...extra });
  assert.match((await model()).injectSteps[0].systemMessage.systemMessage, NOTE);
  assert.deepEqual(await model({ invocationNum: 1 }), {}, "once per prompt");
  assert.deepEqual(await model({ lastUserInput: `${PROMPT}, and add a test for it` }), {}, "later in the conversation the note stays away");
  assert.match((await model({ conversationId: "b", lastUserInput: `${PROMPT}, and add a test for it` })).injectSteps[0].systemMessage.systemMessage, NOTE);
  assert.deepEqual(await model({ conversationId: "sub", rootConversationId: "a" }), {}, "a sub-agent's task is not the user's request");
});

test("Copilot and Command Code get the note with an early tool result after the request", async t => {
  const root = await withNotes(t);
  assert.equal(await call("user-prompt-submit", "github-copilot", root, { sessionId: "s", timestamp: 1, cwd: root, prompt: PROMPT }), undefined, "Copilot drops this answer");
  const view = { sessionId: "s", timestamp: 2, cwd: root, toolName: "view", toolArgs: { path: path.join(root, "src/a.js") }, toolResult: { resultType: "success", textResultForLlm: "ok" } };
  assert.match((await call("post-tool-use", "github-copilot", root, view)).additionalContext, NOTE);
  assert.equal(await call("post-tool-use", "github-copilot", root, view), undefined, "once");

  const file = path.join(await temp(t), "session.jsonl");
  const line = (source, content) => JSON.stringify({ type: "message", message: { role: "user", content, meta: { source } } });
  const read = { session_id: "s2", transcript_path: file, cwd: root, hook_event_name: "PostToolUse", tool_name: "read_file", tool_input: { absolute_path: path.join(root, "src/a.js") }, tool_response: "ok" };
  await writeFile(file, JSON.stringify({ type: "session" }) + "\n");
  assert.equal(await call("post-tool-use", "commandcode", root, read), undefined, "the first tool call comes before the prompt is on disk");
  await writeFile(file, [JSON.stringify({ type: "session" }), line("user", [{ type: "text", text: PROMPT }]), line("tool", [{ type: "tool_result", content: [{ type: "text", text: "x" }] }])].join("\n") + "\n");
  assert.match((await call("post-tool-use", "commandcode", root, read)).hookSpecificOutput.additionalContext, NOTE);
  assert.equal(await call("post-tool-use", "commandcode", root, read), undefined, "once per request");
  for (const broken of ["not json\n", "", JSON.stringify({ message: { role: "user", content: 5, meta: { source: "user" } } })]) {
    await writeFile(file, broken);
    assert.equal(await call("post-tool-use", "commandcode", root, { ...read, session_id: "s3" }), undefined, "an unknown layout gives no note");
  }
});

test("concise mode: Copilot and Command Code sessions that changed nothing are not sent back", async t => {
  const start = {
    "github-copilot": root => ({ sessionId: "s", timestamp: 1, cwd: root, source: "new" }),
    commandcode: root => ({ session_id: "s", transcript_path: "", cwd: root, hook_event_name: "SessionStart", source: "startup" }),
  };
  for (const host of Object.keys(start)) {
    const root = await project(t);
    const config = path.join(root, ".graphward/gw.config.json");
    await writeFile(config, JSON.stringify({ ...JSON.parse(await readFile(config, "utf8")), workflow: { mode: "concise" } }));
    const file = path.join(root, "src/a.js");
    await writeFile(file, "export function a(x) {\n  return x + 1;\n}\n"); // the user's own unfinished work
    await call("session-start", host, root, start[host](root));
    assert.equal(await call("stop", host, root, STOP[host](root, false)), undefined, `${host}: nothing changed in this session`);
    await writeFile(file, "export function a(x) {\n  return x + 2;\n}\n"); // through the shell: no edit hook ran
    assert.equal((await call("stop", host, root, STOP[host](root, false))).decision, "block", `${host}: a change is still tested`);
  }
});

test("a failure GraphWard sent back is not taken for a new request", async t => {
  const root = await project(t, { ".cursor/hooks.json": cursorHookSettings() });
  await writeFile(path.join(root, "src/a.js"), "export function a(x) {\n  return x + 1;\n}\n");
  const { followup_message } = await call("stop", "cursor", root, STOP.cursor(root, false));
  assert.deepEqual(await call("user-prompt-submit", "cursor", root, { conversation_id: "s", hook_event_name: "beforeSubmitPrompt", cursor_version: "3", workspace_roots: [root], prompt: followup_message }), { continue: true });
});

test("Codex patches, Cursor writes and Antigravity edits get the note about callers left behind", async t => {
  const root = await project(t);
  await writeFile(path.join(root, "src/a.js"), "export function renamed(x) {\n  return x;\n}\n");
  const patch = `*** Begin Patch\n*** Add File: src/new.js\n+export const n = 1;\n*** Update File: src/a.js\n@@\n-export function a(x) {\n+export function renamed(x) {\n*** End Patch`;
  const codex = await call("post-tool-use", "codex", root, { session_id: "x", cwd: root, hook_event_name: "PostToolUse", tool_name: "apply_patch", tool_input: { command: patch }, tool_response: "Done" });
  assert.match(codex.hookSpecificOutput.additionalContext, /src\/b\.js/);
  const cursor = await call("post-tool-use", "cursor", root, { conversation_id: "x2", workspace_roots: [root], hook_event_name: "postToolUse", tool_name: "Write", tool_input: { file_path: path.join(root, "src/a.js"), content: "" }, tool_output: "{}" });
  assert.match(cursor.additional_context, /src\/b\.js/);
  const edit = (id, extra) => ({ conversationId: id, workspacePaths: [root], hookEventName: "PostToolUse", toolCall: { name: "edit_file", args: { Path: path.join(root, "src/a.js"), Target: "a", Replacement: "renamed" } }, ...extra });
  const antigravity = await call("post-tool-use", "antigravity", root, edit("x3", { result: "The file was edited.", error: "" }));
  assert.match(antigravity.overwriteResult, /^The file was edited\.\n\n[^]*src\/b\.js/, "the tool's own output stays");
  assert.deepEqual(await call("post-tool-use", "antigravity", root, edit("x4", {})), {}, "older versions do not send the output, so it is left alone");
});

test("Claude Code's hooks stay silent when Cursor or Copilot runs them beside their own", async t => {
  const root = await project(t, { ".cursor/hooks.json": cursorHookSettings(), ".github/hooks/graphward.json": copilotHookSettings() });
  await writeFile(path.join(root, "src/a.js"), "export function a(x) {\n  return x + 1;\n}\n");
  const base = { session_id: "s", cwd: root, hook_event_name: "Stop", stop_hook_active: false };
  const cursor = { ...base, cursor_version: "3" }, copilot = { ...base, timestamp: "2026-12-23T00:00:00Z", stop_reason: "end_turn" };
  for (const payload of [cursor, copilot]) {
    assert.equal(await call("stop", "claude-code", root, payload), undefined);
    assert.equal(await call("user-prompt-submit", "claude-code", root, { ...payload, prompt: "who calls a in src/a.js?" }), undefined);
  }
  assert.equal((await readRecords(root)).length, 0, "the tests did not run");
  assert.equal((await call("stop", "claude-code", root, { ...base, permission_mode: "default" })).decision, "block", "Claude Code itself is unaffected");
  await rm(path.join(root, ".cursor/hooks.json"));
  assert.equal((await call("stop", "claude-code", root, cursor)).decision, "block", "without Cursor's own file Claude Code's hooks do the work");
});

test("install keeps the user's Gemini, Command Code and MCP settings, twice changes nothing, uninstall takes only ours", async t => {
  const root = await temp(t);
  const mine = {
    ".gemini/settings.json": { ui: { theme: "Dark" }, mcpServers: { mine: { command: "x" } }, hooks: { AfterAgent: [{ hooks: [{ type: "command", command: "say done" }] }] } },
    ".commandcode/settings.json": { hooks: { Stop: [{ hooks: [{ type: "command", command: "./lint.sh" }] }] } },
    ".mcp.json": { mcpServers: { mine: { command: "x" } } },
  };
  for (const [name, value] of Object.entries(mine)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), JSON.stringify(value, null, 2) + "\n"); }
  const read = async name => JSON.parse(await readFile(path.join(root, name), "utf8"));
  const options = { packageVersion: "test" };
  assert.equal((await install(root, ["github-copilot", "gemini-cli", "commandcode"], options)).conflicts, 0);
  const gemini = await read(".gemini/settings.json");
  assert.deepEqual([gemini.ui.theme, Object.keys(gemini.mcpServers), gemini.hooks.AfterAgent.length], ["Dark", ["mine", "graphward"], 2]);
  assert.equal((await read(".commandcode/settings.json")).hooks.Stop.length, 2);
  assert.equal((await install(root, ["github-copilot", "gemini-cli", "commandcode"], options)).changed, 0);
  assert.equal((await uninstall(root, options)).conflicts, 0);
  for (const [name, value] of Object.entries(mine)) assert.deepEqual(await read(name), value, name);
  await assert.rejects(readFile(path.join(root, ".github/hooks/graphward.json")), { code: "ENOENT" });
});
