/**
 * Per-host hook contract tests. Tool names, payload shapes and output schemas follow each
 * host's published hook documentation:
 *   Claude Code  https://code.claude.com/docs/en/hooks, /tools-reference
 *   Codex        https://developers.openai.com/codex/hooks
 *   Cursor       https://cursor.com/docs/hooks
 *   Antigravity  https://antigravity.google/docs/hooks/
 * The gate must only stop unconfirmed changes to project files: with no task bound, every
 * non-mutating host tool passes and only in-project edits / mutating shell are denied.
 */

import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runHook, normalizeInput, claudeCodeHookSettings, antigravityHookSettings } from "../dist/hooks/index.js";
import { mergeHookConfig } from "../dist/installer/json-merge.js";

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "gw-host-hooks-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".graphward"), { recursive: true });
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "backend"));
  await writeFile(path.join(root, "src/index.ts"), "export const a = 1;\n");
  await writeFile(path.join(root, ".graphward/gw.config.json"), JSON.stringify({ providers: { policy: "native" }, hooks: { taskGate: "confirm" } }));
  await writeFile(path.join(root, ".graphward/install-manifest.json"), "{}");
  return root;
}

/** Claude Code and Codex share the hookSpecificOutput contract; silence means no objection. */
async function sharedDecision(root, host, tool_name, tool_input = {}) {
  const result = await runHook("pre-tool-use", root, { session_id: "s", cwd: root, tool_name, tool_input }, host);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.permissionDecision ?? "allow" : "allow";
}

test("Claude Code: the PreToolUse matcher is anchored so TodoWrite/BashOutput never reach the gate", () => {
  const settings = JSON.parse(claudeCodeHookSettings());
  const matcher = new RegExp(settings.hooks.PreToolUse[0].matcher);
  for (const tool of ["Edit", "Write", "NotebookEdit", "Bash", "PowerShell", "Task", "Agent", "mcp__graphward__validate_change"]) assert.ok(matcher.test(tool), tool);
  for (const tool of ["TodoWrite", "BashOutput", "Read", "TaskCreate"]) assert.ok(!matcher.test(tool), tool);
});
