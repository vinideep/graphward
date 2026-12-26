import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { renderAdapters } from "../dist/adapters/index.js";
import { install, uninstall, update } from "../dist/installer/index.js";
import { CORE_WORKFLOW_NAMES, SKILL_NAMES, WORKFLOW_NAMES } from "../dist/templates.js";
import { IDE_IDS } from "../dist/types.js";
import { doctor } from "../dist/validation/index.js";
import { createPromptOverwrite } from "../dist/cli/index.js";

const options = { packageVersion: "3.5.0" };

test("opting into concise on update preserves user configuration, instructions and edited managed files", async () => {
  const root = await project();
  await writeFile(path.join(root, "AGENTS.md"), "# User project rules\n\nPreserve domain approval and secrets handling.\n");
  await install(root, ["codex", "claude-code", "gemini-cli"], options);
  const editedPath = ".agents/workflows/graphward.md";
  const locallyEdited = (await readable(root, editedPath)) + "\nLocal instruction requiring explicit domain approval.\n";
  await writeFile(path.join(root, editedPath), locallyEdited);
  const userConfig = JSON.stringify({ instructions: "full", workflow: { mode: "concise", custom: "keep" }, hooks: { requireTaskReadiness: true, blockStaleEdits: true, requireValidationOnStop: false }, userSetting: { preserve: true } }, null, 2) + "\n";
  await writeFile(path.join(root, ".graphward/gw.config.json"), userConfig);
  const result = await update(root, options);
  assert.equal(result.conflicts, 1, "only the edited managed workflow conflicts");
  assert.equal(await readable(root, editedPath), locallyEdited);
  assert.equal(await readable(root, ".graphward/gw.config.json"), userConfig, "config seed remains user-owned byte for byte");
  const instructions = await readable(root, "AGENTS.md");
  assert.match(instructions, /Preserve domain approval and secrets handling/);
  assert.match(instructions, /one working agent/);
  assert.match(await readable(root, ".codex/agents/graphward.toml"), /Implementation — Concise/);
  assert.match(await readable(root, ".claude/commands/graphward.md"), /one working agent/);
  assert.match(await readable(root, ".gemini/commands/graphward.toml"), /one working agent/);
});

async function project() {
  return mkdtemp(path.join(tmpdir(), "graphward-"));
}

/** A project that opts into the AI-DLC workflows and specialist agents (installed only on request). */
async function aidlcProject() {
  const root = await project();
  await mkdir(path.join(root, ".graphward"), { recursive: true });
  await writeFile(path.join(root, ".graphward/gw.config.json"), JSON.stringify({ aidlc: "on" }));
  return root;
}

async function readable(root, relative) {
  return readFile(path.join(root, relative), "utf8");
}

function hash(content) {
  return createHash("sha256").update(content.trimEnd()).digest("hex");
}

test("every adapter renders the complete canonical skill and workflow inventory it supports", async () => {
  const root = await aidlcProject();
  const profiles = {
    antigravity: { skills: ".graphward/engines", workflows: ".agents/workflows", workflowKind: "file" },
    "antigravity-cli": { skills: ".graphward/engines", workflows: ".agents/workflows", workflowKind: "file" },
    codex: { skills: ".graphward/engines", workflows: ".agents/workflows", workflowKind: "file" },
    generic: { skills: ".graphward/engines", workflows: ".agents/workflows", workflowKind: "file" },
    "claude-code": { skills: ".claude/skills", workflows: ".claude/commands", workflowKind: "file" },
    cursor: { skills: ".graphward/engines", workflows: ".cursor/commands", workflowKind: "file" },
    "github-copilot": { skills: ".graphward/engines", workflows: ".github/prompts", workflowKind: "prompt" },
    "gemini-cli": { skills: ".graphward/engines", workflows: ".gemini/commands", workflowKind: "toml" },
    commandcode: { skills: ".graphward/engines", workflows: ".commandcode/commands", workflowKind: "file" },
  };

  for (const [adapter, profile] of Object.entries(profiles)) {
    const paths = new Set((await renderAdapters([adapter], root)).map((entry) => entry.path));
    if (profile.skills) {
      for (const name of SKILL_NAMES) {
        if (false) {
          assert.ok(!paths.has(`${profile.skills}/${name}/SKILL.md`), "codex must hide the internal GraphWard engine");
          continue;
        }
        assert.ok(paths.has(`${profile.skills}/${name}/SKILL.md`), `${adapter} omitted skill ${name}`);
      }
      if (adapter === "codex") assert.ok(paths.has(`.agents/skills/graphward/SKILL.md`));
    }
    for (const name of WORKFLOW_NAMES) {
      const suffix = profile.workflowKind === "skill"
        ? `${name}/SKILL.md`
        : profile.workflowKind === "prompt"
          ? `${name}.prompt.md`
          : profile.workflowKind === "toml"
            ? `${name}.toml`
            : `${name}.md`;
      assert.ok(paths.has(`${profile.workflows}/${suffix}`), `${adapter} omitted workflow ${name}`);
    }
  }
});

test("installs shared skills once for overlapping adapters", async () => {
  const root = await aidlcProject();
  const result = await install(root, ["antigravity", "codex", "gemini-cli"], options);
  assert.equal(result.conflicts, 0);
  const manifest = JSON.parse(await readable(root, ".graphward/install-manifest.json"));
  const shared = manifest.files.filter((entry) => entry.path === ".graphward/engines/graphward-skill/SKILL.md");
  assert.equal(shared.length, 1);
  assert.deepEqual(shared[0].owners, ["antigravity", "codex", "gemini-cli"]);
  assert.match(await readable(root, ".agents/workflows/initialize-graphward.md"), /knowledge-base/);
  assert.match(await readable(root, ".agents/workflows/map-architecture.md"), /dependency-graph\.json/);
  assert.match(await readable(root, ".codex/agents/graphward.toml"), /^name = "graphward"/m);
  const launcher = await readable(root, ".agents/skills/graphward/SKILL.md");
  assert.match(launcher, /propose_task_contract/);
  assert.match(launcher, /prepare_task_context/);
  assert.match(await readable(root, ".codex/agents/engineering-orchestrator.toml"), /^name = "engineering-orchestrator"/m);
  assert.match(await readable(root, ".gemini/commands/graphward.toml"), /User supplied scope or request/);
});

test("installs CommandCode native project skills and commands", async () => {
  const root = await aidlcProject();
  const result = await install(root, ["commandcode"], options);
  assert.equal(result.conflicts, 0);
  assert.match(await readable(root, ".graphward/engines/graphward-skill/SKILL.md"), /GraphWard Implementation/);
  assert.match(await readable(root, ".commandcode/commands/graphward.md"), /\$ARGUMENTS/);
  assert.match(await readable(root, ".commandcode/commands/scope-requirement.md"), /\$ARGUMENTS/);
  assert.doesNotMatch(await readable(root, ".commandcode/commands/map-architecture.md"), /\$ARGUMENTS/);
  const manifest = JSON.parse(await readable(root, ".graphward/install-manifest.json"));
  assert.ok(manifest.adapters.includes("commandcode"));
});

test("managed instructions preserve existing user text and uninstall removes only managed content", async () => {
  const root = await project();
  await writeFile(path.join(root, "AGENTS.md"), "# Existing Rules\n\nKeep this.\n");
  await install(root, ["codex"], options);
  const installed = await readable(root, "AGENTS.md");
  assert.match(installed, /# Existing Rules/);
  assert.match(installed, /<!-- graphward:start -->/);
  const result = await uninstall(root, options);
  assert.equal(result.conflicts, 0);
  assert.equal(await readable(root, "AGENTS.md"), "# Existing Rules\n\nKeep this.\n");
});

test("update preserves locally modified managed files unless forced", async () => {
  const root = await project();
  await install(root, ["cursor"], options);
  const relative = ".cursor/commands/graphward.md";
  await writeFile(path.join(root, relative), "custom local workflow\n");
  const result = await update(root, options);
  assert.equal(result.conflicts, 1);
  assert.equal(await readable(root, relative), "custom local workflow\n");
  const forced = await update(root, { ...options, force: true });
  assert.equal(forced.conflicts, 0);
  assert.match(await readable(root, relative), /GraphWard/);
});

test("doctor reports legacy folders and locally edited managed content", async () => {
  const root = await aidlcProject();
  await install(root, ["generic"], options);
  await writeFile(path.join(root, ".graphward/engines/graphward-skill/SKILL.md"), "changed\n");
  await writeFile(path.join(root, ".agent"), "legacy marker");
  const actions = await doctor(root);
  assert.ok(actions.some((action) => action.path === ".agent" && action.status === "warning"));
  assert.ok(actions.some((action) => action.path.includes("graphward-skill/SKILL.md") && action.status === "warning"));
});

test("doctor recognizes an untouched installation as healthy", async () => {
  const root = await project();
  await install(root, ["antigravity", "claude-code", "github-copilot"], options);
  const actions = await doctor(root, options.packageVersion);
  assert.equal(actions.filter((action) => action.status !== "unchanged").length, 0);
});

test("doctor flags Claude Code files that Claude Code would silently skip or hide", async () => {
  const root = await aidlcProject();
  await install(root, ["claude-code"], options);
  await writeFile(path.join(root, ".claude/commands/graphward.md"), "no frontmatter here\n");
  await writeFile(path.join(root, ".claude/commands/plain.md"), "---\ndescription: Kept\n---\n\nBody\n");
  await writeFile(path.join(root, ".claude/agents/nameless.md"), "---\ndescription: No name\n---\n\nBody\n");

  const actions = await doctor(root, options.packageVersion);
  const command = actions.find((action) => action.path === ".claude/commands/graphward.md");
  assert.equal(command?.status, "error");
  assert.match(command.message, /frontmatter on line 1/);
  assert.ok(!actions.some((action) => action.path === ".claude/commands/plain.md" && action.status === "error"));
  const agent = actions.find((action) => action.path === ".claude/agents/nameless.md");
  assert.equal(agent?.status, "error");
  assert.match(agent.message, /no name/);
});

test("doctor detects package drift and canonical files omitted from the install manifest", async () => {
  const root = await aidlcProject();
  await install(root, ["generic"], options);
  const manifestPath = path.join(root, ".graphward/install-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const omitted = manifest.files.find((entry) => entry.path.includes("graph-engine/SKILL.md"));
  assert.ok(omitted);
  manifest.packageVersion = "2.3.0";
  manifest.files = manifest.files.filter((entry) => entry.path !== omitted.path);
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  const actions = await doctor(root);
  assert.ok(actions.some((action) => action.path.endsWith("install-manifest.json") && action.status === "error" && action.message.includes("2.3.0")));
  assert.ok(actions.some((action) => action.path === omitted.path && action.status === "error" && action.message.includes("missing from the install manifest")));
});

test("dry run does not write installer state or adapter files", async () => {
  const root = await project();
  const result = await install(root, ["claude-code"], { ...options, dryRun: true });
  assert.ok(result.changed > 0);
  await assert.rejects(access(path.join(root, ".graphward/install-manifest.json")));
  await assert.rejects(access(path.join(root, ".claude/skills/graphward-skill/SKILL.md")));
});

test("update removes an obsolete unchanged managed file recorded by an older manifest", async () => {
  const root = await project();
  await install(root, ["generic"], options);
  const manifestPath = path.join(root, ".graphward/install-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const obsolete = ".agents/skills/old-engine/SKILL.md";
  const content = "old managed skill\n";
  await mkdir(path.dirname(path.join(root, obsolete)), { recursive: true });
  await writeFile(path.join(root, obsolete), content);
  manifest.files.push({
    path: obsolete,
    kind: "file",
    hash: hash(content),
    owners: ["generic"],
  });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  const result = await update(root, options);
  assert.ok(result.actions.some((action) => action.path === obsolete && action.status === "removed"));
  await assert.rejects(access(path.join(root, obsolete)));
});

/** Folders below `root` with nothing in them, as paths from the project. */
async function emptyFolders(root, folder = "") {
  const entries = await readdir(path.join(root, folder), { withFileTypes: true });
  if (!entries.length) return [folder];
  return (await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => emptyFolders(root, folder ? `${folder}/${entry.name}` : entry.name)))).flat().sort();
}

test("an update that removes workflows and agents removes the folders they leave empty, and nothing of the user's", async () => {
  const root = await aidlcProject();
  await install(root, IDE_IDS, options);
  assert.ok((await readable(root, ".agents/skills/tdd/SKILL.md")).length);
  await writeFile(path.join(root, ".agents/skills/handoff/notes.md"), "my notes\n");
  await mkdir(path.join(root, ".agents/skills/my-own"), { recursive: true });
  await writeFile(path.join(root, ".graphward/gw.config.json"), "{}");
  const before = await emptyFolders(root);
  assert.deepEqual(before, [".agents/skills/my-own"]);

  await update(root, { ...options, dryRun: true });
  assert.ok((await readable(root, ".agents/skills/tdd/SKILL.md")).length, "a preview removes nothing");

  const result = await update(root, options);
  assert.equal(result.conflicts, 0);
  await assert.rejects(access(path.join(root, ".agents/skills/tdd")));
  await assert.rejects(access(path.join(root, ".agents/agents")));
  assert.equal(await readable(root, ".agents/skills/handoff/notes.md"), "my notes\n");
  assert.deepEqual(await emptyFolders(root), before);
});

test("an update clears the empty folders an earlier version left behind", async () => {
  const root = await project();
  await install(root, ["antigravity", "claude-code"], options);
  for (const folder of [".agents/agents/adversary", ".agents/agents/test-engineer", ".agents/skills/tdd/agents", ".agents/skills/my-own", ".claude/agents"]) await mkdir(path.join(root, folder), { recursive: true });
  await update(root, options);
  assert.deepEqual(await emptyFolders(root), [".agents/skills/my-own", ".claude/agents"], "folders with names of their own may be the user's");
});

test("uninstall leaves no empty folders, and keeps a linked folder", async () => {
  const root = await project();
  await mkdir(path.join(root, "shared/claude"), { recursive: true });
  await symlink(path.join(root, "shared/claude"), path.join(root, ".claude"), "junction");
  await install(root, IDE_IDS, options);
  await uninstall(root, options);
  assert.deepEqual(await emptyFolders(root), ["shared/claude"]);
  assert.ok((await lstat(path.join(root, ".claude"))).isSymbolicLink());
  for (const folder of [".codex", ".github", ".roo", ".cline"]) await assert.rejects(access(path.join(root, folder)), folder);
});

test("the workflow overview lists the installed workflows only", async () => {
  const fullInstructions = async () => { const root = await project(); await mkdir(path.join(root, ".graphward")); await writeFile(path.join(root, ".graphward/gw.config.json"), JSON.stringify({ instructions: "full" })); return root; };
  const commands = text => [...text.matchAll(/^\| `([a-z-]+)` \|/gm)].map(match => match[1]).sort();
  for (const [root, expected] of [[await fullInstructions(), CORE_WORKFLOW_NAMES], [await aidlcProject(), WORKFLOW_NAMES]]) {
    const overviews = (await renderAdapters(IDE_IDS, root)).filter(file => file.path.endsWith("WORKFLOW-ROUTING.md"));
    assert.ok(overviews.length >= 6);
    for (const file of overviews) assert.deepEqual(commands(file.content), [...expected].sort(), file.path);
  }
});

test("update migrates legacy Antigravity JSON agents and preserves edited legacy files", async () => {
  const root = await aidlcProject();
  const legacyJsonPath = ".agent/agents/engineering-orchestrator/agent.json";
  const legacyPromptPath = ".agent/agents/engineering-orchestrator/prompt.md";
  const legacyJson = JSON.stringify({ name: "engineering-orchestrator", version: "1.0.0" }, null, 2);
  const legacyPrompt = "# Locally customized legacy agent\n";
  const originalPrompt = "# Legacy prompt\n";
  await mkdir(path.dirname(path.join(root, legacyJsonPath)), { recursive: true });
  await mkdir(path.join(root, ".graphward"), { recursive: true });
  await writeFile(path.join(root, legacyJsonPath), legacyJson);
  await writeFile(path.join(root, legacyPromptPath), legacyPrompt);
  await writeFile(path.join(root, ".graphward/install-manifest.json"), JSON.stringify({
    schemaVersion: 1,
    packageVersion: "4.0.0",
    templateVersion: "4.0.0",
    adapters: ["antigravity"],
    files: [
      { path: legacyJsonPath, kind: "file", hash: hash(legacyJson), owners: ["antigravity"] },
      { path: legacyPromptPath, kind: "file", hash: hash(originalPrompt), owners: ["antigravity"] },
    ],
    installedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }, null, 2));

  const result = await update(root, options);
  assert.equal(result.conflicts, 1, "only the locally edited legacy prompt should conflict");
  assert.ok(result.actions.some((action) => action.path === ".agents/agents/engineering-orchestrator/agent.md" && action.status === "created"));
  assert.ok(result.actions.some((action) => action.path === legacyJsonPath && action.status === "removed"));
  assert.ok(result.actions.some((action) => action.path === legacyPromptPath && action.status === "conflict"));
  await assert.rejects(access(path.join(root, legacyJsonPath)));
  assert.equal(await readable(root, legacyPromptPath), legacyPrompt);
  assert.match(await readable(root, ".agents/agents/engineering-orchestrator/agent.md"), /mainAgent: true/);

  const manifest = JSON.parse(await readable(root, ".graphward/install-manifest.json"));
  assert.ok(manifest.files.some((entry) => entry.path === legacyPromptPath), "edited legacy file must remain tracked for future review");
});

test("update upgrades a V1-shaped installation with V2 graph and impact assets", async () => {
  const root = await aidlcProject();
  await install(root, ["antigravity", "generic"], options);
  const manifestPath = path.join(root, ".graphward/install-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const v2Segments = [
    "/graph-engine/",
    "/change-detection-engine/",
    "/incremental-sync-engine/",
    "/engineering-change-review/",
    "/map-architecture.md",
    "/analyze-impact.md",
    "/sync-graphward.md",
    "/review-engineering-change.md",
  ];
  const removed = manifest.files.filter((entry) => v2Segments.some((segment) => entry.path.includes(segment)));
  manifest.packageVersion = "0.1.0";
  manifest.templateVersion = "1.0.0";
  manifest.files = manifest.files.filter((entry) => !removed.includes(entry));
  for (const entry of removed) {
    await unlink(path.join(root, entry.path));
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const result = await update(root, options);
  assert.equal(result.conflicts, 0);
  assert.ok(result.actions.some((action) => action.path === ".graphward/engines/graph-engine/SKILL.md" && action.status === "created"));
  assert.ok(result.actions.some((action) => action.path === ".agents/workflows/analyze-impact.md" && action.status === "created"));
  const updatedManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(updatedManifest.templateVersion, "5.0.0");
});

test("upgrade installs new V2 files while preserving edited managed instructions", async () => {
  const root = await aidlcProject();
  await install(root, ["generic"], options);
  const manifestPath = path.join(root, ".graphward/install-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const graphEntry = manifest.files.find((entry) => entry.path === ".graphward/engines/graph-engine/SKILL.md");
  manifest.files = manifest.files.filter((entry) => entry !== graphEntry);
  await unlink(path.join(root, graphEntry.path));
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const agents = await readable(root, "AGENTS.md");
  await writeFile(root + "/AGENTS.md", agents.replace("GraphWard keeps", "Locally customized: GraphWard keeps"));
  const result = await update(root, options);
  assert.ok(result.actions.some((action) => action.path === "AGENTS.md" && action.status === "conflict"));
  assert.ok(result.actions.some((action) => action.path === graphEntry.path && action.status === "created"));
});

test("uninstall removes templates but preserves runtime graph and report artifacts", async () => {
  const root = await project();
  await install(root, ["generic"], options);
  const graph = ".graphward/graph/dependency-graph.json";
  const report = ".graphward/reports/IMP-001-example.md";
  await mkdir(path.dirname(path.join(root, graph)), { recursive: true });
  await mkdir(path.dirname(path.join(root, report)), { recursive: true });
  await writeFile(path.join(root, graph), '{"schemaVersion":1}\n');
  await writeFile(path.join(root, report), "# Impact\n");
  const result = await uninstall(root, options);
  assert.equal(result.conflicts, 0);
  assert.equal(await readable(root, graph), '{"schemaVersion":1}\n');
  assert.equal(await readable(root, report), "# Impact\n");
  await assert.rejects(access(path.join(root, ".graphward/engines/graph-engine/SKILL.md")));
});

test("update prompts to overwrite and respects user choice on conflict", async () => {
  const root = await aidlcProject();
  await install(root, ["generic"], options);
  const relative = ".graphward/engines/graph-engine/SKILL.md";
  await writeFile(path.join(root, relative), "locally modified skill content\n");

  // Case 1: user declines to overwrite (promptOverwrite returns false)
  const resultPreserve = await update(root, {
    ...options,
    promptOverwrite: async (filePath) => {
      assert.equal(filePath, relative);
      return false;
    },
  });
  assert.equal(resultPreserve.conflicts, 1);
  assert.equal(await readable(root, relative), "locally modified skill content\n");

  // Case 2: user agrees to overwrite (promptOverwrite returns true)
  const resultOverwrite = await update(root, {
    ...options,
    promptOverwrite: async (filePath) => {
      assert.equal(filePath, relative);
      return true;
    },
  });
  assert.equal(resultOverwrite.conflicts, 0);
  assert.notEqual(await readable(root, relative), "locally modified skill content\n");
});

test("createPromptOverwrite correctly handles yes, no, accept all, and skip all", async () => {
  // Test undefined when readline is null/undefined
  assert.equal(createPromptOverwrite(null), undefined);
  assert.equal(createPromptOverwrite(undefined), undefined);

  // Test individual yes and no
  let callCount = 0;
  const answers = ["y", "n"];
  const mockReadline = {
    question: async () => answers[callCount++],
  };
  const prompt = createPromptOverwrite(mockReadline);
  assert.equal(await prompt("file1.txt"), true);
  assert.equal(await prompt("file2.txt"), false);
  assert.equal(callCount, 2);

  // Test accept all ('a'): prompts once, then auto-approves all subsequent calls
  let allCallCount = 0;
  const mockAllReadline = {
    question: async () => {
      allCallCount++;
      return "a";
    },
  };
  const promptAll = createPromptOverwrite(mockAllReadline);
  assert.equal(await promptAll("file1.txt"), true);
  assert.equal(await promptAll("file2.txt"), true);
  assert.equal(await promptAll("file3.txt"), true);
  assert.equal(allCallCount, 1);

  // Test skip all ('s'): prompts once, then auto-skips all subsequent calls
  let skipCallCount = 0;
  const mockSkipReadline = {
    question: async () => {
      skipCallCount++;
      return "s";
    },
  };
  const promptSkip = createPromptOverwrite(mockSkipReadline);
  assert.equal(await promptSkip("file1.txt"), false);
  assert.equal(await promptSkip("file2.txt"), false);
  assert.equal(await promptSkip("file3.txt"), false);
  assert.equal(skipCallCount, 1);
});

test("update with createPromptOverwrite resolves multiple conflicts with Accept all ('a')", async () => {
  const root = await aidlcProject();
  await install(root, ["generic"], options);

  const file1 = ".graphward/engines/graph-engine/SKILL.md";
  const file2 = ".graphward/engines/change-detection-engine/SKILL.md";
  await writeFile(path.join(root, file1), "local edit 1\n");
  await writeFile(path.join(root, file2), "local edit 2\n");

  let promptCalls = 0;
  const mockReadline = {
    question: async () => {
      promptCalls++;
      return "a"; // Accept all on first conflict
    },
  };

  const result = await update(root, {
    ...options,
    promptOverwrite: createPromptOverwrite(mockReadline),
  });

  assert.equal(result.conflicts, 0);
  assert.equal(promptCalls, 1); // Prompted only once
  assert.notEqual(await readable(root, file1), "local edit 1\n");
  assert.notEqual(await readable(root, file2), "local edit 2\n");
});
