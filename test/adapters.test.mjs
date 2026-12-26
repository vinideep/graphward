import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderAdapters } from "../dist/adapters/index.js";
import { validateRender } from "../dist/validation/index.js";
import { AGENT_NAMES, SKILL_NAMES, readTemplate } from "../dist/templates.js";
import { selectWorkflowMode } from "../dist/token-optimizer.js";

// These tests check the full instruction block; this repository itself uses "instructions": "lean".
const fullRoot = await mkdtemp(path.join(tmpdir(), "gw-adapters-full-"));
await mkdir(path.join(fullRoot, ".graphward"), { recursive: true });
await writeFile(path.join(fullRoot, ".graphward/gw.config.json"), JSON.stringify({ instructions: "full", aidlc: "on" }));
// Inventory tests check every workflow and agent, which only an "aidlc": "on" project installs.
const aidlcRoot = await mkdtemp(path.join(tmpdir(), "gw-adapters-aidlc-"));
await mkdir(path.join(aidlcRoot, ".graphward"), { recursive: true });
await writeFile(path.join(aidlcRoot, ".graphward/gw.config.json"), JSON.stringify({ aidlc: "on" }));
process.on("exit", () => rmSync(aidlcRoot, { recursive: true, force: true }));
process.on("exit", () => rmSync(fullRoot, { recursive: true, force: true }));

test("canonical mode selection preserves original strict bytes and handles CRLF before projection", async () => {
  const originalHashes = [
    // Intentional: the task-contract step applies only when hooks.taskGate is configured.
    ["workflows", "graphward", "7322ba5d7d0fb980eb98bee79c0e360a183d681c80e2ef5c08bec52639ce274e"],
    ["skills", "graphward-skill", "0e4eba067d5c50b50f1a7e7355b2f165a0dbd1bdc4b65171e2c87ebaa2165148"],
    ["skills", "aidlc-lifecycle-engine", "6a2a8df3fec54ad1bb58bc99387f22be69b7cd9bb741d229b9b077252e24eb1f"],
    ["skills", "context-budget-optimizer", "282725b55c87ab6b102bc2307e64bec9c07fb31840db2cc78edb6f703c78a2c3"],
    ["agents", "engineering-orchestrator", "45ca6ff53057ec2b8654ad7afde3c1feff0d6b55d4dd1565ff1ee871cd07eeb1"],
    // Intentional repair guidance update; strict projection must preserve these exact bytes.
    ["rules", "graphward", "8f29d8a4265c055050c91e060cbff1d1bebda12afd44fcea7298f6fd027d3527"],
  ];
  for (const [category, name, expected] of originalHashes) {
    const canonical = await readTemplate(category, name);
    const strict = selectWorkflowMode(canonical);
    assert.equal(createHash("sha256").update(strict).digest("hex"), expected, `${category}/${name}`);
    assert.equal(selectWorkflowMode(canonical, "invalid"), strict, "invalid direct-JS input retains strict");
    for (const mode of ["strict", "concise"]) {
      const selected = selectWorkflowMode(canonical, mode);
      assert.equal(selectWorkflowMode(canonical.replace(/\n/g, "\r\n"), mode).replace(/\r\n/g, "\n"), selected);
      assert.doesNotMatch(selected, /graphward:mode/);
    }
  }
  assert.throws(() => selectWorkflowMode("<!-- graphward:mode concise -->\nunterminated"), /Malformed/);
});

test("all providers select concise instructions consistently without changing absent or invalid mode", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "gw-render-mode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".graphward"));
  const configPath = path.join(root, ".graphward/gw.config.json");
  const ides = ["antigravity", "antigravity-cli", "codex", "claude-code", "cursor", "github-copilot", "gemini-cli", "commandcode", "generic", "roo-code", "cline"];
  const absent = await renderAdapters(ides, root);
  await writeFile(configPath, JSON.stringify({ workflow: { mode: "invalid" } }));
  assert.deepEqual(await renderAdapters(ides, root), absent);
  await writeFile(configPath, JSON.stringify({ workflow: { mode: "strict" } }));
  assert.deepEqual(await renderAdapters(ides, root), absent);
  // Engine texts are files only in a project that asks for the full process.
  await writeFile(configPath, JSON.stringify({ workflow: { mode: "strict" }, aidlc: "on" }));
  const strict = await renderAdapters(ides, root);
  // The mode-specific text lives in the full instruction block (lean is the default).
  await writeFile(configPath, JSON.stringify({ workflow: { mode: "concise" }, instructions: "full", aidlc: "on" }));
  const concise = await renderAdapters(ides, root);
  const get = name => concise.find(item => item.path === name)?.content ?? "";
  const claudeVerificationPaths = [
    ".claude/commands/graphward.md",
    ".claude/skills/graphward/SKILL.md",
    ".claude/skills/graphward-skill/SKILL.md",
  ];
  for (const [mode, rendered, requiredRuns] of [["strict", strict, 2], ["concise", concise, 1]]) {
    for (const name of claudeVerificationPaths) {
      const content = rendered.find(item => item.path === name)?.content ?? "";
      const label = `${mode} ${name}`;
      assert.equal((content.match(/\bverify \./g) ?? []).length, requiredRuns, label);
      assert.match(content, /focused checks while editing/, label);
      assert.match(content, /`validate_change` once/, label);
      assert.match(content, /Reuse (?:this task's existing|the entry workflow's) sync/, label);
      if (mode === "strict") {
        assert.match(content, /before the first (?:implementation )?edit/i, label);
      } else {
        assert.match(content, /verify \.` at completion/, label);
        assert.match(content, /required baselines/, label);
      }
    }
    if (mode === "strict") {
      const implementation = rendered.find(item => item.path === ".claude/skills/graphward-skill/SKILL.md")?.content ?? "";
      assert.match(implementation, /Use the prose and evidence steps of `incremental-sync-engine`/);
      assert.match(implementation, /Reuse the entry workflow's validation result if it already ran for the final inputs/);
    }
    const backpressure = rendered.find(item => item.path === ".claude/skills/environmental-backpressure-engine/SKILL.md")?.content ?? "";
    assert.match(backpressure, /The verifier command `[^\n]+` executes/, mode);
    assert.match(backpressure, /Strict work requires a pre-edit baseline/, mode);
    assert.match(backpressure, /Ordinary concise work schedules its full run at completion/, mode);
    assert.doesNotMatch(backpressure, /re-verify after every edit/, mode);
  }
  for (const name of [".agents/workflows/graphward.md", ".claude/commands/graphward.md", ".cursor/commands/graphward.md", ".github/prompts/graphward.prompt.md", ".gemini/commands/graphward.toml", ".commandcode/commands/graphward.md", ".agents/skills/graphward/SKILL.md", ".github/skills/graphward/SKILL.md"]) {
    assert.match(get(name), /one working agent/, name);
    assert.match(get(name), /get_task_readiness/, name);
    assert.match(get(name), /high\/critical-risk/, name);
    assert.doesNotMatch(get(name), /15\. \*\*Review Gate|7\. \*\*Plan Agile/, name);
  }
  for (const name of [".graphward/engines/graphward-skill/SKILL.md", ".claude/skills/graphward-skill/SKILL.md", ".codex/agents/graphward.toml"]) {
    assert.match(get(name), /one working agent/, name);
    assert.match(get(name), /ProjectFilePolicy/, name);
    assert.match(get(name), /full AI-DLC lifecycle/, name);
    assert.doesNotMatch(get(name), /- Update Agile artifacts when product behavior is in scope:/, name);
  }
  for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md", ".agents/rules/graphward.md", ".cursor/rules/graphward.mdc", ".roo/rules/graphward.md", ".clinerules/graphward.md", ".codex/agents/engineering-orchestrator.toml", ".agents/agents/engineering-orchestrator/agent.md"]) {
    assert.match(get(name), /one working agent/, name);
    assert.doesNotMatch(get(name), /start non-trivial work with the engineering-orchestrator|auto-route is enabled|maintain Agile artifacts/, name);
  }
  const row = get(".agents/WORKFLOW-ROUTING.md").split("\n").find(line => line.startsWith("| `graphward` |"));
  assert.match(row, /^\| `graphward` \| yes \| `graphward-skill` \|/);
  assert.match(row, /aidlc-lifecycle-engine/);
  assert.match(get(".claude/skills/graphward-skill/SKILL-BRIEF.md"), /Concise/);
  assert.match(get("CLAUDE.md"), /passing verification receipt covers changed source/);
  assert.doesNotMatch(get("CLAUDE.md"), /Everything else passes|with no intelligence installed they do nothing/);
  assert.match(get("AGENTS.md"), /Concise mode preserves native permissions, task confirmation\/readiness/);
});

test("all V2 IDE adapters render internally valid native destinations and workflows", async () => {
  const ides = ["antigravity", "antigravity-cli", "codex", "claude-code", "cursor", "github-copilot", "gemini-cli", "commandcode", "generic", "roo-code", "cline"];
  const files = await renderAdapters(ides, aidlcRoot);
  const paths = new Set(files.map((item) => item.path));
  assert.ok(paths.has(".agents/workflows/initialize-graphward.md"));
  assert.ok(paths.has(".agents/workflows/map-architecture.md"));
  assert.ok(paths.has(".agents/workflows/analyze-impact.md"));
  assert.ok(paths.has(".agents/workflows/sync-graphward.md"));
  assert.ok(paths.has(".agents/workflows/scope-requirement.md"));
  assert.ok(paths.has(".agents/workflows/discover-codebase.md"));
  assert.ok(paths.has(".agents/workflows/create-project.md"));
  assert.ok(paths.has(".agents/workflows/grill-me.md"));
  assert.ok(paths.has(".agents/workflows/handoff.md"));
  assert.ok(paths.has(".agents/workflows/tdd.md"));
  assert.ok(paths.has(".agents/workflows/design-an-interface.md"));
  assert.ok(!paths.has(".agents/workflows/aidlc-default.md"));
  assert.ok(paths.has(".agents/agents/engineering-orchestrator/agent.md"));
  assert.ok(paths.has(".agents/agents/change-agent/agent.md"));
  assert.ok(paths.has(".agents/agents/product-analyst/agent.md"));
  assert.ok(paths.has(".agents/agents/system-architect/agent.md"));
  assert.ok(paths.has(".agents/agents/security-officer/agent.md"));
  assert.ok(paths.has(".agents/agents/site-reliability-engineer/agent.md"));
  assert.ok(paths.has(".codex/agents/graphward.toml"));
  assert.ok(paths.has(".codex/agents/engineering-orchestrator.toml"));
  assert.ok(paths.has("AGENTS.md"));
  assert.ok(paths.has(".claude/commands/graphward.md"));
  assert.ok(paths.has(".claude/commands/map-architecture.md"));
  assert.ok(paths.has(".claude/commands/grill-me.md"));
  assert.ok(paths.has(".claude/commands/tdd.md"));
  assert.ok(paths.has(".cursor/commands/scope-requirement.md"));
  assert.ok(paths.has(".cursor/commands/initialize-graphward.md"));
  assert.ok(paths.has(".cursor/commands/analyze-impact.md"));
  assert.ok(paths.has(".cursor/commands/handoff.md"));
  assert.ok(paths.has(".cursor/commands/design-an-interface.md"));
  assert.ok(paths.has(".github/prompts/graphward.prompt.md"));
  assert.ok(paths.has(".github/prompts/review-engineering-change.prompt.md"));
  assert.ok(paths.has(".github/prompts/tdd.prompt.md"));
  assert.ok(paths.has(".gemini/commands/initialize-graphward.toml"));
  assert.ok(paths.has(".gemini/commands/sync-graphward.toml"));
  assert.ok(paths.has(".gemini/commands/scope-requirement.toml"));
  assert.ok(paths.has(".gemini/commands/grill-me.toml"));
  assert.ok(paths.has(".agents/skills/sync-graphward/SKILL.md"), "entry workflows must be discoverable native skills");
  assert.ok(paths.has(".agents/workflows/sync-graphward.md"));
  assert.ok(paths.has(".graphward/engines/graphward-skill/SKILL.md"));
  assert.ok(paths.has(".cursor/WORKFLOW-ROUTING.md"));
  assert.ok(paths.has(".graphward/engines/graphward-skill/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/aidlc-lifecycle-engine/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/type-safety-engine/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/database-migration-safety-engine/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/api-backward-compatibility-engine/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/adr-compliance-checker/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/environment-variable-auditor/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/llm-prompt-injection-guard/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/context-budget-optimizer/SKILL.md"));
  assert.ok(paths.has(".commandcode/commands/initialize-graphward.md"));
  assert.ok(paths.has(".commandcode/commands/graphward.md"));
  assert.ok(paths.has(".commandcode/commands/scope-requirement.md"));
  const codexInstructions = (await renderAdapters(ides, fullRoot)).find((item) => item.path === "AGENTS.md").content;
  assert.match(codexInstructions, /map-architecture/);
  assert.match(codexInstructions, /When Codex is the active provider and `\.codex\/agents\/\*\.toml` is present/);
  assert.match(codexInstructions, /delegate non-trivial implementation work to the named `graphward` custom agent/);
  assert.match(codexInstructions, /use `engineering-orchestrator` for routing or decomposition/);
  // Modern Antigravity agents are Markdown files with frontmatter. The old
  // JSON + prompt pair is intentionally absent from fresh output.
  assert.ok(!paths.has(".agent/agents/engineering-orchestrator/agent.json"));
  assert.ok(!paths.has(".agents/agents/engineering-orchestrator/agent.json"));
  assert.ok(!paths.has(".agents/agents/engineering-orchestrator/prompt.md"));
  const orchestrator = files.find((item) => item.path === ".agents/agents/engineering-orchestrator/agent.md").content;
  assert.match(orchestrator, /^---\n/);
  assert.match(orchestrator, /name: engineering-orchestrator/);
  assert.match(orchestrator, /mainAgent: true/);
  assert.match(orchestrator, /subagent: true/);
  assert.doesNotMatch(orchestrator, /^skills:/m);
  assert.match(orchestrator, /\.graphward\/engines\/session-handoff-engine\/SKILL\.md/);
  assert.match(orchestrator, /\.graphward\/knowledge-base/);
  assert.match(orchestrator, /product-analyst/);
  const analyst = files.find((item) => item.path === ".agents/agents/product-analyst/agent.md").content;
  assert.match(analyst, /engines\/requirement-scoper\/SKILL\.md/);
  assert.match(analyst, /engines\/context-budget-optimizer\/SKILL\.md/);
  const architect = files.find((item) => item.path === ".agents/agents/system-architect/agent.md").content;
  assert.match(architect, /engines\/nfr-adr-governor\/SKILL\.md/);
  const changeAgent = files.find((item) => item.path === ".agents/agents/change-agent/agent.md").content;
  assert.match(changeAgent, /engines\/type-safety-engine\/SKILL\.md/);
  assert.match(changeAgent, /engines\/api-backward-compatibility-engine\/SKILL\.md/);
  assert.match(changeAgent, /engines\/context-budget-optimizer\/SKILL\.md/);
  const graphwardAgent = files.find((item) => item.path === ".codex/agents/graphward.toml").content;
  assert.match(graphwardAgent, /^name = "graphward"/m);
  assert.match(graphwardAgent, /^description = "GraphWard implementation agent/m);
  assert.match(graphwardAgent, /^developer_instructions = '''/m);
  assert.match(graphwardAgent, /# GraphWard Implementation/);
  assert.match(graphwardAgent, /complete implementation engine is embedded below/i);
  assert.doesNotMatch(graphwardAgent, /Use the `graphward-skill` capability/);
  for (const name of AGENT_NAMES) {
    const agent = files.find((item) => item.path === `.codex/agents/${name}.toml`).content;
    assert.match(agent, new RegExp(`^name = "${name}"$`, "m"));
    assert.match(agent, /^description = /m);
    assert.match(agent, /^developer_instructions = '''/m);
  }
  assert.deepEqual(await validateRender(ides), []);
});

test("Codex exposes a GraphWard launcher skill backed by the native custom agent", async () => {
  const files = await renderAdapters(["codex"], aidlcRoot);
  const paths = new Set(files.map((item) => item.path));
  assert.ok(paths.has(".agents/skills/graphward/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/graphward-skill/SKILL.md"));
  assert.ok(paths.has(".codex/agents/graphward.toml"));

  const launcher = files.find((item) => item.path === ".agents/skills/graphward/SKILL.md").content;
  assert.match(launcher, /^name: graphward$/m);
  assert.match(launcher, /propose_task_contract/);
  assert.match(launcher, /prepare_task_context/);
  assert.match(launcher, /confirm scope/);
  assert.match(launcher, /Prompt scores never authorize edits/);
});

test("CommandCode adapter writes native project skills and commands", async () => {
  const files = await renderAdapters(["commandcode"], aidlcRoot);
  const paths = new Set(files.map((item) => item.path));
  assert.ok(paths.has(".graphward/engines/graphward-skill/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/requirement-scoper/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/nfr-adr-governor/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/type-safety-engine/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/database-migration-safety-engine/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/api-backward-compatibility-engine/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/contract-test-generator/SKILL.md"));
  assert.ok(paths.has(".graphward/engines/dead-code-detector/SKILL.md"));
  assert.ok(paths.has(".commandcode/commands/graphward.md"));
  assert.ok(paths.has(".commandcode/commands/analyze-impact.md"));
  assert.ok(paths.has(".commandcode/commands/map-architecture.md"));
  const implementation = files.find((item) => item.path === ".commandcode/commands/graphward.md").content;
  const mapping = files.find((item) => item.path === ".commandcode/commands/map-architecture.md").content;
  assert.match(implementation, /\$ARGUMENTS/);
  assert.doesNotMatch(mapping, /\$ARGUMENTS/);
  assert.deepEqual(await validateRender(["commandcode"]), []);
});

test("Gemini commands pass arguments only to input-driven workflows", async () => {
  const files = await renderAdapters(["gemini-cli"], aidlcRoot);
  const get = (name) => files.find((item) => item.path.endsWith(`/${name}.toml`)).content;
  assert.doesNotMatch(get("initialize-graphward"), /\{\{args\}\}/);
  assert.doesNotMatch(get("map-architecture"), /\{\{args\}\}/);
  assert.doesNotMatch(get("discover-codebase"), /\{\{args\}\}/);
  assert.match(get("graphward"), /\{\{args\}\}/);
  assert.match(get("analyze-impact"), /\{\{args\}\}/);
  assert.match(get("sync-graphward"), /\{\{args\}\}/);
  assert.match(get("review-engineering-change"), /\{\{args\}\}/);
  assert.match(get("scope-requirement"), /\{\{args\}\}/);
  assert.match(get("create-project"), /\{\{args\}\}/);
});

test("Claude Code commands pass $ARGUMENTS and argument-hint only to input-driven workflows", async () => {
  const files = await renderAdapters(["claude-code"], fullRoot);
  const get = (name) =>
    files.find((item) => item.path === `.claude/commands/${name}.md`).content;

  // Request-driven workflows must forward the user's input and advertise a hint.
  const implementation = get("graphward");
  assert.match(implementation, /\$ARGUMENTS/);
  assert.match(implementation, /argument-hint: <implementation request>/);
  for (const name of [
    "analyze-impact",
    "sync-graphward",
    "review-engineering-change",
    "scope-requirement",
    "create-project",
  ]) {
    assert.match(get(name), /\$ARGUMENTS/, `${name} should forward arguments`);
    // argument-hint may appear after an alias preamble line, so check content not position
    assert.match(get(name), /argument-hint:/, `${name} should declare an argument hint`);
  }

  // Non-input workflows stay verbatim with no placeholder injected.
  for (const name of ["initialize-graphward", "map-architecture", "discover-codebase"]) {
    assert.doesNotMatch(get(name), /\$ARGUMENTS/, `${name} should not inject arguments`);
    assert.doesNotMatch(get(name), /argument-hint:/, `${name} should not declare an argument hint`);
  }

  // Frontmatter is well-formed with description + argument-hint (may be preceded by alias preamble).
  assert.match(implementation, /description: [\s\S]*argument-hint: <implementation request>/);
  assert.deepEqual(await validateRender(["claude-code"]), []);
});

test("Claude Code adapter generates skills index and workflow routing table with measurable token savings", async () => {
  const files = await renderAdapters(["claude-code"], fullRoot);
  const paths = new Set(files.map((item) => item.path));

  // Skills index and routing table are generated.
  assert.ok(paths.has(".claude/skills/SKILLS-INDEX.md"), "SKILLS-INDEX.md must be generated");
  assert.ok(paths.has(".claude/WORKFLOW-ROUTING.md"), "WORKFLOW-ROUTING.md must be generated");

  const index = files.find((item) => item.path === ".claude/skills/SKILLS-INDEX.md").content;
  const routing = files.find((item) => item.path === ".claude/WORKFLOW-ROUTING.md").content;

  // Skills index covers all skills with one row each.
  assert.match(index, /backlog-decomposition-engine/);
  assert.match(index, /graphward-skill/);
  assert.match(index, /\| Internal engine \| Use only when routed for \| Do not select for \|/);

  // Routing table maps every workflow to primary skills.
  assert.match(routing, /graphward/);
  assert.match(routing, /graphward-skill/);
  assert.match(routing, /decompose-backlog/);
  assert.match(routing, /backlog-decomposition-engine/);
  assert.match(routing, /Primary Skills/);

  // Token savings: index must be substantially smaller than reading all skill files.
  const indexTokens = Math.ceil(index.length / 4);
  assert.ok(indexTokens < 2000, `SKILLS-INDEX should be under 2,000 tokens, got ${indexTokens}`);

  // Commands and skills carry literal runtime paths — aliases were removed because
  // they broke frontmatter parsing and produced glued tokens like `$EIknowledge-base/`.
  const engCmd = files.find((item) => item.path === ".claude/commands/graphward.md").content;
  assert.match(engCmd, /\.graphward\//, "command files must use literal runtime paths");

  const skill = files.find((item) => item.path === ".claude/skills/aidlc-lifecycle-engine/SKILL.md").content;
  assert.match(skill, /\.graphward\/aidlc\//, "skill files must use literal runtime paths");

  // CLAUDE.md managed block directs AI to use the index and routing table.
  const claudeMd = files.find((item) => item.path === "CLAUDE.md").content;
  assert.match(claudeMd, /SKILLS-INDEX/);
  assert.match(claudeMd, /WORKFLOW-ROUTING/);

  assert.deepEqual(await validateRender(["claude-code"]), []);
});

test("every rendered file that has frontmatter starts with it at byte 0", async () => {
  // Regression guard: the path-alias preamble used to be prepended ABOVE the YAML
  // fence, so `name`/`description`/`argument-hint` never parsed on any host that
  // reads frontmatter — silently disabling model-driven skill invocation for every
  // skill and every command across all adapters.
  const ides = ["antigravity", "antigravity-cli", "codex", "claude-code", "cursor", "github-copilot", "gemini-cli", "commandcode", "generic"];
  const files = await renderAdapters(ides, aidlcRoot);

  const offenders = [];
  for (const item of files) {
    if (item.kind !== "file" || !item.path.endsWith(".md")) continue;
    // A frontmatter block is a `---` fence on its own line at the very start.
    // If a file contains a `key: value` fence anywhere but does not start with it,
    // the frontmatter is unreachable to the host parser.
    const hasFence = /^---\n[\s\S]*?\n---\n/m.test(item.content);
    if (hasFence && !item.content.startsWith("---\n")) {
      offenders.push(`${item.path}: starts with ${JSON.stringify(item.content.slice(0, 40))}`);
    }
  }
  assert.deepEqual(offenders, [], `frontmatter must be at byte 0:\n${offenders.join("\n")}`);
});

test("rendered files contain no path-alias tokens", async () => {
  // Aliases expanded into glued identifiers ($EIknowledge-base/, $EIreports/IMP-XXX-)
  // that a model cannot reliably expand — 240 occurrences before removal.
  const ides = ["antigravity", "antigravity-cli", "codex", "claude-code", "cursor", "github-copilot", "gemini-cli", "commandcode", "generic", "roo-code", "cline"];
  const files = await renderAdapters(ides, aidlcRoot);
  const offenders = files
    .filter((item) => /\$EI\b|\$EI[A-Za-z]|\$AIDLC/.test(item.content))
    .map((item) => item.path);
  assert.deepEqual(offenders, [], `no rendered file may contain $EI/$AIDLC aliases: ${offenders.join(", ")}`);
});

test("rendered files contain no legacy EI branding in front of user or model", async () => {
  const ides = ["antigravity", "antigravity-cli", "codex", "claude-code", "cursor", "github-copilot", "gemini-cli", "commandcode", "generic", "roo-code", "cline"];
  const files = await renderAdapters(ides, aidlcRoot);
  const offenders = files
    .filter((item) => /\bEI\b|\bEI's\b/.test(item.content))
    .map((item) => item.path);
  assert.deepEqual(offenders, [], `no rendered file may contain EI references: ${offenders.join(", ")}`);
});

test("Claude Code commands keep argument-hint inside frontmatter", async () => {
  const files = await renderAdapters(["claude-code"], fullRoot);
  const cmd = files.find((item) => item.path === ".claude/commands/graphward.md").content;
  assert.ok(cmd.startsWith("---\n"), "command must open with frontmatter");
  const fm = cmd.match(/^---\n([\s\S]*?)\n---\n/)[1];
  assert.match(fm, /argument-hint:/, "argument-hint must live inside the frontmatter block");
  assert.match(cmd, /\$ARGUMENTS/, "input workflows still receive the argument placeholder");
});

test("CLAUDE.md skill count is derived from SKILL_NAMES, not hardcoded", async () => {
  const files = await renderAdapters(["claude-code"], fullRoot);
  const claudeMd = files.find((item) => item.path === "CLAUDE.md").content;
  // The three-tier protocol advertises the true number of installed skills.
  assert.match(
    claudeMd,
    new RegExp(`description of all ${SKILL_NAMES.length} skills`),
    `CLAUDE.md must report the real skill count (${SKILL_NAMES.length})`,
  );
  // Guard against the count drifting out of sync with the template payload again.
  assert.ok(
    !/description of all 44 skills/.test(claudeMd),
    "CLAUDE.md must not carry a stale hardcoded '44 skills' count",
  );
});

test("backlog decomposition and delivery ship as skills and commands for Claude Code", async () => {
  const files = await renderAdapters(["claude-code"], fullRoot);
  const paths = new Set(files.map((item) => item.path));

  // New skills are installed.
  assert.ok(paths.has(".claude/skills/backlog-decomposition-engine/SKILL.md"));
  assert.ok(paths.has(".claude/skills/issue-tracker-sync-engine/SKILL.md"));

  // New workflows are installed as slash commands.
  assert.ok(paths.has(".claude/commands/decompose-backlog.md"));
  assert.ok(paths.has(".claude/commands/deliver-backlog.md"));

  const get = (name) => files.find((item) => item.path === `.claude/commands/${name}.md`).content;

  // decompose-backlog is request-driven (forwards arguments) and is read-only.
  assert.match(get("decompose-backlog"), /\$ARGUMENTS/);
  assert.match(get("decompose-backlog"), /argument-hint:/);
  assert.match(get("decompose-backlog"), /not modify product code/);

  // deliver-backlog accepts an optional feature/epic id and enforces the approval gate.
  assert.match(get("deliver-backlog"), /\$ARGUMENTS/);
  assert.match(get("deliver-backlog"), /Approval/);

  // The decomposition skill defines the three-level hierarchy and approval gate.
  const skill = files.find(
    (item) => item.path === ".claude/skills/backlog-decomposition-engine/SKILL.md",
  ).content;
  for (const marker of ["EPIC-", "FEAT-", "TKT-", "Approval: pending", "backlog-index.md"]) {
    assert.match(skill, new RegExp(marker.replace(/[-]/g, "\\$&")));
  }

  // The managed CLAUDE.md block advertises the new workflows.
  const claudeBlock = files.find((item) => item.path === "CLAUDE.md").content;
  assert.match(claudeBlock, /decompose-backlog/);
  assert.match(claudeBlock, /deliver-backlog/);

  assert.deepEqual(await validateRender(["claude-code"]), []);
});

test("Claude Code adapter generates SKILL-BRIEF.md for every skill, substantially smaller than full skills", async () => {
  const files = await renderAdapters(["claude-code"], fullRoot);
  const paths = new Set(files.map((item) => item.path));

  // Every skill must have both a brief and a full skill file.
  const skillNames = ["graphward-skill", "change-detection-engine", "impact-analysis-engine", "context-budget-optimizer", "backlog-decomposition-engine"];
  for (const name of skillNames) {
    assert.ok(paths.has(`.claude/skills/${name}/SKILL-BRIEF.md`), `${name}/SKILL-BRIEF.md must exist`);
    assert.ok(paths.has(`.claude/skills/${name}/SKILL.md`), `${name}/SKILL.md must exist`);
  }

  // Brief must be substantially smaller than full skill.
  for (const name of skillNames) {
    const brief = files.find((item) => item.path === `.claude/skills/${name}/SKILL-BRIEF.md`).content;
    const full  = files.find((item) => item.path === `.claude/skills/${name}/SKILL.md`).content;
    const briefTokens = Math.ceil(brief.length / 4);
    const fullTokens  = Math.ceil(full.length / 4);
    assert.ok(briefTokens < 400, `${name} brief should be under 400t, got ${briefTokens}`);
    assert.ok(briefTokens < fullTokens * 0.5, `${name} brief (${briefTokens}t) must be less than 50% of full skill (${fullTokens}t)`);
  }

  // Briefs contain the loading notice enforcing tier-3 retrieval.
  const brief = files.find((item) => item.path === ".claude/skills/graphward-skill/SKILL-BRIEF.md").content;
  assert.match(brief, /Load `SKILL\.md` from this directory before executing/);

  // Briefs contain the overview paragraph (not just frontmatter).
  assert.match(brief, /core implementation skill/);

  // CLAUDE.md instructs three-tier loading.
  const claudeMd = files.find((item) => item.path === "CLAUDE.md").content;
  assert.match(claudeMd, /SKILL-BRIEF\.md/);
  assert.match(claudeMd, /Tier 1/);
  assert.match(claudeMd, /Tier 3/);
});

test("SmartCrusher strips version from frontmatter and preserves semantic content", async () => {
  const files = await renderAdapters(["claude-code"], fullRoot);

  // version: must be stripped from all rendered skill and brief files.
  for (const f of files.filter((item) => item.path.includes(".claude/skills/") && (item.path.endsWith("SKILL.md") || item.path.endsWith("SKILL-BRIEF.md")))) {
    assert.doesNotMatch(f.content, /^version:/m, `${f.path} must not contain version: key`);
  }

  // Semantic content must be preserved: description is still in frontmatter.
  const skill = files.find((item) => item.path === ".claude/skills/graphward-skill/SKILL.md");
  assert.match(skill.content, /description:/, "description field must survive SmartCrush");
  assert.match(skill.content, /name:/, "name field must survive SmartCrush");

  // Workflows (commands) also must not have version: (they never had it, but no regression).
  const cmd = files.find((item) => item.path === ".claude/commands/graphward.md");
  assert.doesNotMatch(cmd.content, /^version:/m, "commands must not contain version: key");
});

test("KV-cache pinned files appear before all other claude-code rendered files", async () => {
  const files = await renderAdapters(["claude-code"], fullRoot);
  const claudeFiles = files.filter((item) => item.path.startsWith(".claude/") || item.path === "CLAUDE.md");
  const idx0 = claudeFiles.findIndex((item) => item.path === ".claude/WORKFLOW-ROUTING.md");
  const idx1 = claudeFiles.findIndex((item) => item.path === ".claude/skills/SKILLS-INDEX.md");

  assert.ok(idx0 !== -1, "WORKFLOW-ROUTING.md must exist");
  assert.ok(idx1 !== -1, "SKILLS-INDEX.md must exist");

  // Both pinned files must come before any non-pinned file.
  const firstNonPinned = claudeFiles.findIndex(
    (item) => item.path !== ".claude/WORKFLOW-ROUTING.md" && item.path !== ".claude/skills/SKILLS-INDEX.md",
  );
  assert.ok(idx0 < firstNonPinned, "WORKFLOW-ROUTING.md must precede non-pinned files");
  assert.ok(idx1 < firstNonPinned, "SKILLS-INDEX.md must precede non-pinned files");
});

test("question-file-engine skill ships for Claude Code with correct content and routing", async () => {
  const files = await renderAdapters(["claude-code"], fullRoot);
  const paths = new Set(files.map((item) => item.path));

  // Skill ships with full skill and brief files.
  assert.ok(paths.has(".claude/skills/question-file-engine/SKILL.md"), "question-file-engine SKILL.md must ship");
  assert.ok(paths.has(".claude/skills/question-file-engine/SKILL-BRIEF.md"), "question-file-engine SKILL-BRIEF.md must ship");

  // Skill content defines the interactive question pattern.
  const skill = files.find((item) => item.path === ".claude/skills/question-file-engine/SKILL.md").content;
  assert.match(skill, /open-questions/, "skill must reference open-questions path");
  assert.match(skill, /ask_question/, "skill must use interactive ask_question tool");
  assert.match(skill, /options/i, "skill must present options to user");
  assert.match(skill, /Stop/i, "skill must define stop and process protocol");

  // Skill is in the routing table for scope-requirement and decompose-backlog.
  const routing = files.find((item) => item.path === ".claude/WORKFLOW-ROUTING.md").content;
  assert.match(routing, /question-file-engine/, "question-file-engine must appear in WORKFLOW-ROUTING.md");

  // Depth level and never-vibe-code are in graphward-skill.
  const eiSkill = files.find((item) => item.path === ".claude/skills/graphward-skill/SKILL.md").content;
  assert.match(eiSkill, /Minimal/i, "graphward-skill must define Minimal depth level");
  assert.match(eiSkill, /Comprehensive/i, "graphward-skill must define Comprehensive depth level");
  assert.match(eiSkill, /vibe.?code/i, "graphward-skill must include never-vibe-code principle");

  // scope-requirement and decompose-backlog commands reference question-file-engine.
  const scopeCmd = files.find((item) => item.path === ".claude/commands/scope-requirement.md").content;
  assert.match(scopeCmd, /question-file-engine/, "scope-requirement command must reference question-file-engine");
  const decomposeCmd = files.find((item) => item.path === ".claude/commands/decompose-backlog.md").content;
  assert.match(decomposeCmd, /question-file-engine/, "decompose-backlog command must reference question-file-engine");

  assert.deepEqual(await validateRender(["claude-code"]), []);
});

test("antigravity-cli adapter writes modern Markdown agents to .agents/ (plural)", async () => {
  const files = await renderAdapters(["antigravity-cli"], aidlcRoot);
  const paths = new Set(files.map((item) => item.path));
  assert.ok(paths.has(".agents/agents/engineering-orchestrator/agent.md"));
  assert.ok(paths.has(".agents/agents/change-agent/agent.md"));
  assert.ok(paths.has(".agents/agents/product-analyst/agent.md"));
  assert.ok(paths.has(".graphward/engines/graphward-skill/SKILL.md"));
  assert.ok(paths.has(".agents/workflows/graphward.md"));
  assert.ok(!paths.has(".agents/agents/engineering-orchestrator/agent.json"));
  assert.ok(!paths.has(".agents/agents/engineering-orchestrator/prompt.md"));
  assert.ok(!paths.has(".agent/agents/engineering-orchestrator/agent.md"), "CLI must not write agents to .agent/ (singular)");
});

test("both Antigravity hosts tell agents the Stop hook runs the tests, without touching shared AGENTS.md", async () => {
  const rule = (files) => files.find((item) => item.path === ".agents/rules/graphward.md")?.content ?? "";
  const ide = rule(await renderAdapters(["antigravity"], aidlcRoot));
  const cli = rule(await renderAdapters(["antigravity-cli"], aidlcRoot));
  assert.match(ide, /^---\ntrigger: always_on\n---/);
  assert.match(ide, /Stop hook runs the tests affected by your change/);
  assert.match(ide, /never poll a background test run/);
  assert.equal(cli, ide, "the CLI renders the same always-on rule");
  // Installed together with Codex and Cursor, nothing conflicts and only Antigravity gets the note.
  const all = await renderAdapters(["antigravity", "antigravity-cli", "codex", "cursor"], aidlcRoot);
  assert.deepEqual(all.find((item) => item.path === ".agents/rules/graphward.md").owners.sort(), ["antigravity", "antigravity-cli"]);
  assert.doesNotMatch(all.find((item) => item.path === "AGENTS.md").content, /Verification \(Antigravity\)/);
  assert.doesNotMatch(all.find((item) => item.path === ".cursor/rules/graphward.mdc").content, /Verification \(Antigravity\)/);
});


test("Cursor adapter renders .cursor/hooks.json wired to the cursor host", async () => {
  const files = await renderAdapters(["cursor"], aidlcRoot);
  const hooks = files.find((f) => f.path === ".cursor/hooks.json");
  assert.ok(hooks, "cursor must ship .cursor/hooks.json");
  const parsed = JSON.parse(hooks.content);
  assert.equal(parsed.version, 1);
  assert.match(parsed.hooks.stop[0].command, /index\.js['" ]+hook stop --host cursor/);
  // Shared config seeded for cursor too.
  assert.ok(files.some((f) => f.path === ".graphward/gw.config.json"), "cursor must seed gw.config.json");
  assert.deepEqual(await validateRender(["cursor"]), []);
});

test("Installing claude-code + cursor together dedups gw.config.json without conflict", async () => {
  const files = await renderAdapters(["claude-code", "cursor"], aidlcRoot);
  const configs = files.filter((f) => f.path === ".graphward/gw.config.json");
  assert.equal(configs.length, 1, "gw.config.json must be merged to a single entry");
  assert.deepEqual([...configs[0].owners].sort(), ["claude-code", "cursor"]);
  // Both IDE-specific hook files coexist.
  assert.ok(files.some((f) => f.path === ".claude/settings.json"));
  assert.ok(files.some((f) => f.path === ".cursor/hooks.json"));
});

test("Roo Code and Cline adapters generate non-recursive skill directories and routing instructions", async () => {
  const files = await renderAdapters(["roo-code", "cline"], fullRoot);
  const paths = new Set(files.map((item) => item.path));

  assert.ok(paths.has(".roo/rules/graphward.md"));
  assert.ok(paths.has(".roo/skills/SKILLS-INDEX.md"));
  assert.ok(paths.has(".roo/WORKFLOW-ROUTING.md"));
  assert.ok(paths.has(".roo/mcp.json"));

  assert.ok(paths.has(".clinerules/graphward.md"));
  assert.ok(paths.has(".cline/skills/SKILLS-INDEX.md"));
  assert.ok(paths.has(".cline/WORKFLOW-ROUTING.md"));

  const rooRule = files.find(f => f.path === ".roo/rules/graphward.md").content;
  assert.match(rooRule, /Token-Efficient Skill Loading/);
  
  const clineRule = files.find(f => f.path === ".clinerules/graphward.md").content;
  assert.match(clineRule, /Token-Efficient Skill Loading/);
});
