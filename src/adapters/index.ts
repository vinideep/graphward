import { AsyncLocalStorage } from "node:async_hooks";
import { AGENT_NAMES, CORE_WORKFLOW_NAMES, SKILL_NAMES, WORKFLOW_NAMES, readTemplate } from "../templates.js";
import {
  SKILLS_INDEX_FILENAME,
  WORKFLOW_ROUTING_FILENAME,
  generateAllSkillBriefs,
  generateSkillsIndex,
  generateWorkflowRouting,
  prepareRendered,
  selectWorkflowMode,
} from "../token-optimizer.js";
import { claudeCodeHookSettings, cursorHookSettings, codexHookSettings, antigravityHookSettings, commandCodeHookSettings, copilotHookSettings, geminiHookSettings, defaultConfigFile } from "../hooks/index.js";
import { MCP_TOOL_SUMMARY, mcpServerRegistration } from "../mcp/index.js";
import { IDE_IDS, type IdeId, type RenderedFile } from "../types.js";
import { HOST_PROFILES } from "./capabilities.js";
import { resolveRuntimeInvocation, quoteShellArgument } from "../runtime/invocation.js";
import { SKILL_INVOCATION_POLICIES, invocationPolicyDescription, invocationPolicyMarkdown, type SkillName } from "../routing/catalog.js";
import { loadGwConfig, type WorkflowMode } from "../config/index.js";

const BLOCK_ID = "graphward";

/** What one render installs: every workflow and agent, or (the default) the core workflows only. */
interface InstallSurface {
  workflows: readonly (typeof WORKFLOW_NAMES)[number][];
  agents: readonly (typeof AGENT_NAMES)[number][];
  /** The 48 internal engines as files, with their two overviews. Otherwise `graphward skill <name>` prints one. */
  engines: boolean;
  /** `"claudeCode": "plugin"`: the Claude Code plugin brings the hooks, skills and MCP server. */
  claudePlugin?: boolean;
}
const surfaceStore = new AsyncLocalStorage<InstallSurface>();
const activeWorkflows = () => surfaceStore.getStore()?.workflows ?? WORKFLOW_NAMES;
const activeAgents = () => surfaceStore.getStore()?.agents ?? AGENT_NAMES;
const claudePlugin = () => surfaceStore.getStore()?.claudePlugin === true;
const enginesAsFiles = () => surfaceStore.getStore()?.engines ?? true;

/**
 * `"aidlc": "on"` (or true) installs the AI-DLC workflows and specialist agents. Those, and the full
 * instructions, name engine files; a default project had 100 of them in Git that nobody opened.
 */
export function installSurface(config: { readonly [key: string]: unknown }): InstallSurface {
  const full = config.aidlc === true || config.aidlc === "on";
  const claudePlugin = config.claudeCode === "plugin";
  return full ? { workflows: WORKFLOW_NAMES, agents: AGENT_NAMES, engines: true, claudePlugin }
    : { claudePlugin, workflows: CORE_WORKFLOW_NAMES, agents: [], engines: config.instructions === "full" };
}

async function readModeTemplate(category: Parameters<typeof readTemplate>[0], name: string, workflowMode: WorkflowMode): Promise<string> {
  return selectWorkflowMode(await readTemplate(category, name), workflowMode);
}

function modeInstructions(workflowMode: WorkflowMode = "strict"): string {
  if (workflowMode === "strict") return sharedInstructions;
  return sharedInstructions
    .replace(/- When a provider-installed custom-agent directory[^\n]+/, "- Use one working agent for ordinary bounded concise work. Invoke engineering-orchestrator from the installed manifest for routing, complexity or uncertainty; add specialists only for a concrete risk with explicit ownership.")
    .replace(/- Before non-trivial edits[^\n]+/, "- Before edits, write a short impact/acceptance record with behavior, scope, risks, checks and unknowns; call analyze_change_impact. Validate actual results and synchronize affected intelligence.")
    .replace(/- AI-DLC work must preserve[^\n]+/, "- Ordinary concise work reuses one short record; separate backlog, context manifest, unit plan and CHG paperwork are optional. Complex/high-risk work and explicit backlog delivery retain full AI-DLC, applicable gates and per-feature approval. End with an AI-DLC breadcrumb.")
    + "\n- Concise mode preserves native permissions, task confirmation/readiness, prepared context, freshness, ProjectFilePolicy, secrets, required provider/reduced-context decisions, verification receipts and project/domain safeguards.\n";
}

// Workflows that act on a user-supplied request and therefore receive the
// host's argument placeholder when rendered as a native slash command.
const INPUT_WORKFLOWS = new Set<(typeof WORKFLOW_NAMES)[number]>([
  "graphward",
  "analyze-impact",
  "sync-graphward",
  "review-engineering-change",
  "scope-requirement",
  "create-project",
  "decompose-backlog",
  "deliver-backlog",
  "grill-me",
  "handoff",
  "tdd",
  "design-an-interface",
]);

// Slash-command argument hints surfaced by hosts that render a command picker
// (e.g. Claude Code reads `argument-hint` from command frontmatter).
const WORKFLOW_ARGUMENT_HINTS: Partial<Record<(typeof WORKFLOW_NAMES)[number], string>> = {
  "graphward": "<implementation request>",
  "analyze-impact": "<intended change or diff to analyze>",
  "sync-graphward": "<scope, e.g. the current working-tree diff>",
  "review-engineering-change": "<scope, e.g. the current working-tree diff>",
  "scope-requirement": "<requirement to scope>",
  "create-project": "<new project description>",
  "decompose-backlog": "<initiative or epic-sized request to decompose>",
  "deliver-backlog": "<optional FEAT-XXX or EPIC-XXX to deliver>",
  "grill-me": "<plan or feature to stress-test>",
  "handoff": "<optional reason or target agent>",
  "tdd": "<feature or function to build with TDD>",
  "design-an-interface": "<interface or API to design>",
};

const sharedInstructions = `# GraphWard OS

This repository uses installed GraphWard workflows.

- When a provider-installed custom-agent directory exists, start non-trivial work with the engineering-orchestrator custom agent. Never assume an agent path exists; use the active provider's installed manifest.
- For initial understanding and documentation, invoke \`initialize-graphward\` or ask the agent to initialize GraphWard.
- For implementation work, invoke \`graphward\` with the request or ask the agent to apply the GraphWard workflow. This workflow embeds AI-DLC and Agile delivery modes internally.
- For epic-sized initiatives, invoke \`decompose-backlog\` to autonomously create an Epic → Feature → Ticket backlog under \`.graphward/aidlc/agile/backlog/\`, then \`deliver-backlog\` to implement it feature by feature. Each feature requires human approval before implementation; the local backlog is the source of truth and can optionally be mirrored to GitHub Issues.
- For architecture mapping, impact analysis, synchronization, or review, invoke \`map-architecture\`, \`analyze-impact\`, \`sync-graphward\`, or \`review-engineering-change\`; these workflows do not modify product code.
- Canonical generated outputs live in \`.graphward/knowledge-base/\`, \`.graphward/aidlc/\`, \`.graphward/memory/\`, \`.graphward/context/\`, \`.graphward/events/\`, \`.graphward/graph/\`, \`.graphward/reports/\`, \`.graphward/flight/\`, and \`.graphward/changes/\`.
- Before non-trivial edits, write an impact report; after edits, validate and incrementally synchronize only affected intelligence and graph artifacts.
- AI-DLC work must preserve durable state in \`.graphward/aidlc/aidlc-state.md\`, maintain Agile artifacts, use environmental backpressure, and end with an \`AI-DLC: <phase> -> <stage> -> <status>\` breadcrumb.
- Base documentation claims on repository evidence and identify unknowns explicitly.
- **Prefer persisted intelligence over re-exploration.** Before reading source files to understand the codebase, read the persisted knowledge base in \`.graphward/knowledge-base/\`, context maps in \`.graphward/context/\`, and architecture graphs in \`.graphward/graph/\`. Re-read source only for the specific files a task touches. Run \`sync-graphward\` to refresh these artifacts incrementally rather than re-deriving from scratch each session.
- **Route before loading skills.** Consult the active provider's installed \`WORKFLOW-ROUTING.md\` and \`SKILLS-INDEX.md\` before opening an internal \`SKILL.md\`. Entry workflows are model-invocable; internal engines are loaded only through the selected route.
- When Codex is the active provider and \`.codex/agents/*.toml\` is present, delegate non-trivial implementation work to the named \`graphward\` custom agent and wait for its result; use \`engineering-orchestrator\` for routing or decomposition. These are spawned agent sessions, not desktop slash commands.

## Tools (prefer these over reasoning by hand)

These run deterministically. Use them instead of inferring the answer from source — they are the difference between a computed fact and a guess. Available over MCP (server \`graphward\`) and as CLI commands:

${MCP_TOOL_SUMMARY.map(([n, d]) => `- \`${n}\` — ${d}`).join("\n")}

Advanced tools (simulation, risk, graph slicing, experiments, handoffs, learned patterns) are hidden from the tool list to save tokens but still answer when called; set \`"mcp": { "tools": "all" }\` in \`.graphward/gw.config.json\` to list them.

CLI equivalents: \`npx gw map|gate <name>|verify|freshness|context|claims verify|git-analysis .\`. \`gate\` and \`verify\` exit non-zero on failure, so they work in CI too.
`;

/** What GraphWard really does in a host, so its instructions never promise something that is missing. */
interface HostReach {
  /** A hook adds the context note to the user's request. */
  promptNote: boolean;
  /** The note can only come with one of the first tool results after the request. */
  lateNote?: boolean;
  /** The project configuration connects the `graphward` MCP server wherever the host runs. */
  tools: boolean;
  /** An end-of-turn hook runs the affected tests and can send the agent back. */
  runsTests: boolean;
}
const HOST_REACH: Record<IdeId, HostReach> = {
  "claude-code": { promptNote: true, tools: true, runsTests: true },
  codex: { promptNote: true, tools: true, runsTests: true },
  antigravity: { promptNote: true, tools: true, runsTests: true },
  "antigravity-cli": { promptNote: true, tools: true, runsTests: true },
  cursor: { promptNote: true, tools: true, runsTests: true },
  // Copilot's cloud agent reads the same instructions but not the project's MCP file.
  "github-copilot": { promptNote: true, lateNote: true, tools: false, runsTests: true },
  "gemini-cli": { promptNote: true, tools: true, runsTests: true },
  commandcode: { promptNote: true, lateNote: true, tools: true, runsTests: true },
  // Cline reads MCP servers only from a global file, which the user edits once.
  cline: { promptNote: false, tools: false, runsTests: false },
  "roo-code": { promptNote: false, tools: true, runsTests: false },
  generic: { promptNote: false, tools: false, runsTests: false },
};

/** Hosts that read the same AGENTS.md. */
const AGENTS_MD_HOSTS: readonly IdeId[] = ["codex", "antigravity-cli", "commandcode", "generic"];

/** One file, several readers: it may only say what is true in every one of them. */
function sharedReach(ides: readonly IdeId[]): HostReach {
  const reach = ides.map(ide => HOST_REACH[ide]);
  return { promptNote: reach.every(item => item.promptNote), lateNote: reach.some(item => item.lateNote), tools: reach.every(item => item.tools), runsTests: reach.every(item => item.runsTests) };
}

/**
 * `"instructions": "lean"` (seeded for new installs): a ~150-token block instead of ~1.5k tokens
 * of process rules the model re-reads every turn. It names only what changes the agent's behaviour:
 * use the context note, use the graph tools for callers/impact, let Stop run the tests.
 */
const leanInstructions = (reach: HostReach) => `# GraphWard

GraphWard keeps a code graph and search index of this repository.

${reach.promptNote ? `- A request${reach.lateNote ? ", or one of the first tool results after it," : ""} may arrive with a short GraphWard context note (relevant files, tests, importers). Start from it instead of searching broadly.\n` : ""}- For "where is X defined", "who calls X" or "what breaks if I change Y", call the \`graphward\` MCP tools \`find_symbol\`, \`who_calls\` or \`analyze_change_impact\`${reach.tools ? "" : ", when they are connected,"} instead of repeated grep.
- Run only the specific tests you need, not the whole suite.${reach.runsTests ? " When you finish, GraphWard runs the affected tests and reports failures; fix those." : " Before finishing, run `npx gw verify .`."}
- Workflows such as \`initialize-graphward\`, \`sync-graphward\`, \`analyze-impact\` and \`review-engineering-change\` are available when asked for; they are optional.
`;

function providerInstructions(options: {
  agentsPath?: string;
  routingPath: string;
  indexPath: string;
  nativeHooks: boolean;
  workflowMode?: WorkflowMode;
}): string {
  const agentLine = options.agentsPath
    ? `- When the ${options.agentsPath} directory is available, start non-trivial work with the engineering-orchestrator custom agent. It routes the request to the right specialist and keeps the workflow evidence-based.`
    : "- This provider has no installed custom-agent surface; route non-trivial work through a GraphWard entry workflow.";
  const routingLine = `- **Route before loading skills.** Consult \`${options.routingPath}\` and \`${options.indexPath}\` before opening an internal \`SKILL.md\`. Entry workflows are model-invocable; internal engines are loaded only through the selected route.`;
  return modeInstructions(options.workflowMode)
    .replace(/- When a provider-installed custom-agent directory[^\n]+/, agentLine)
    .replace(/- \*\*Route before loading skills\.\*\*[^\n]+/, routingLine)
    + `\n- ${options.nativeHooks ? "Native hook integration is generated. Discovery, connection and enforcement require separate host qualification; hooks are guardrails with documented bypasses." : "GraphWard hooks run here after edits and when you finish, where they run the affected tests and report failures; fix those. Edits are not gated. Run applicable `gw gate` commands in CI."}\n`
    + (options.nativeHooks ? options.workflowMode === "concise"
      ? "- **Task gate.** Hooks retain mutation readiness and conservative tool-effect checks; names and read-only request intent never grant authority. To edit: `propose_task_contract` with the native host/session → obtain the user's current confirmation through `howToConfirm` → `prepare_task_context` with taskId → `get_task_readiness`. Respect actual target scope, project/domain safeguards and native permissions. Finish changed source with verification: under `hooks.stopVerify: \"auto\"` the Stop hook runs the affected tests itself, so just finish and fix any failure it reports; otherwise run the `verify` command Stop names, once (in the foreground with a long timeout, or in the background when Stop says it takes longer, then end your turn; never poll or restart it); unchanged read-only sessions may exempt pre-existing dirt only when complete bound provenance proves it.\n"
      : "- **Task gate.** Until a task is confirmed, hooks gate file edits inside the project, write-capable shell commands, and MCP filesystem/local execution effects. Read-only search and safe source pipelines remain available; tool names alone grant no exemption. Browser operations with local output paths are edits. Trusted GraphWard recovery tools remain reachable; running checks is not read-only provenance. To edit: `propose_task_contract` (pass host and sessionId; scope accepts prefixes or globs) → follow its `howToConfirm` (Claude Code: `AskUserQuestion` containing the exact challenge with an `Approve scope` option) → `prepare_task_context` with taskId → `get_task_readiness`. Edits inside the confirmed scope keep context valid; external file edits remain governed by native permissions; finish with verification: under `hooks.stopVerify: \"auto\"` the Stop hook runs the affected tests itself, so just finish and fix any failure it reports; otherwise run the `verify` command Stop names, once (in the foreground with a long timeout, or in the background when Stop says it takes longer, then end your turn; never poll or restart it). Checks, builds and housekeeping with no behavior change use contract kind `chore`. **Request lanes:** under `hooks.promptTriage: \"auto\"` the prompt hook tells you how to handle each request: answer questions with the supplied context; make concrete fixes directly (scope and verification are automatic); for a vague change request ask the listed questions with AskUserQuestion before editing, then proceed with the answers. Under `hooks.taskGate: \"auto\"` the user's request (with those answers) approves any fix, chore, feature or refactor, so just make it: no proposal or `Approve scope` question, except when GraphWard blocks a sensitive file (.claude, .github, auth, secrets, migrations, gw.config, lockfiles). Under `\"auto-low-risk\"` only a fully specified feature or refactor with a narrow non-sensitive scope is approved by the request; any other feature or refactor is proposed and approved with AskUserQuestion in the same turn, never by ending your turn.\n" : "");
}

/**
 * Claude Code-specific instructions appended after the shared block.
 * Directs the AI to the token-saving index and routing table before loading
 * individual skill files. This is the CacheAligner pattern: a stable prefix
 * that makes every invocation start from the same routing context.
 */
const claudeCodeInstructions = `
## Token-Efficient Skill Loading (Claude Code)

**Three-tier loading protocol** — follow this order on every invocation:

**Tier 1 — Routing (load once, always pinned)**
1. \`.claude/WORKFLOW-ROUTING.md\` — primary/optional skill map per command (~400t)
2. \`.claude/skills/SKILLS-INDEX.md\` — one-line description of all ${SKILL_NAMES.length} skills (~1,500t)

**Tier 2 — Brief (load per identified skill, ~150t each)**
Load \`.claude/skills/<name>/SKILL-BRIEF.md\` for each primary skill identified in the routing table.
The brief confirms relevance and summarises inputs — do not execute the skill from the brief alone.

**Tier 3 — Full skill (load at execution time only)**
Load \`.claude/skills/<name>/SKILL.md\` immediately before executing that skill's procedure.
Never skip this step — the brief does not contain the complete procedure.

Load **optional** skills only when the request explicitly requires that capability.

## Enforcement Hooks (Claude Code)

\`.claude/settings.json\` wires four lifecycle hooks to \`gw hook <event>\`:
- **SessionStart** injects the current intelligence freshness/drift summary.
- **PreToolUse** warns before editing source while documentation is stale.
- **PostToolUse** records changed source files and validation commands for the session.
- **Stop** can require that a validation command actually ran before finishing.

Tune behaviour in \`.graphward/gw.config.json\` (\`hooks.blockStaleEdits\`, \`hooks.requireValidationOnStop\`, \`hooks.freshnessThreshold\`). Hooks are fail-safe: with no intelligence installed they do nothing.
`;

function file(path: string, content: string, owner: IdeId): RenderedFile {
  return { path, content, kind: "file", owners: [owner] };
}

/** Written once, then owned by the user — editing it must never conflict. */
function seed(path: string, content: string, owner: IdeId): RenderedFile {
  return { path, content, kind: "seed", owners: [owner] };
}

/** We own only our own entries inside a JSON file the user also owns. */
function jsonMerge(path: string, content: string, owner: IdeId): RenderedFile {
  return { path, content, kind: "json-merge", owners: [owner] };
}

function block(path: string, content: string, owner: IdeId, blockId = BLOCK_ID): RenderedFile {
  return { path, content, kind: "block", blockId, owners: [owner] };
}

async function engineTemplate(name: SkillName, workflowMode: WorkflowMode): Promise<string> {
  return `${await readModeTemplate("skills", name, workflowMode)}\n\n${invocationPolicyMarkdown(name)}\n`
    .replace(/^description:\s*.+$/m, `description: ${JSON.stringify(invocationPolicyDescription(name))}`);
}

async function skillsAt(
  directory: string,
  owner: IdeId,
  names: readonly SkillName[] = SKILL_NAMES,
  workflowMode: WorkflowMode = "strict",
): Promise<RenderedFile[]> {
  return Promise.all(
    names.map(async (name) => {
      const raw = await engineTemplate(name, workflowMode);
      return file(
        `${owner === "claude-code" ? directory : ".graphward/engines"}/${name}/SKILL.md`,
        owner === "claude-code" ? prepareRendered(raw).replace(/^---\n/, "---\ndisable-model-invocation: true\n") : prepareRendered(raw),
        owner,
      );
    }),
  );
}

async function workflowsAt(directory: string, owner: IdeId, workflowMode: WorkflowMode = "strict"): Promise<RenderedFile[]> {
  return Promise.all(
    activeWorkflows().map(async (name) =>
      file(
        `${directory}/${name}.md`,
        prepareRendered(await readModeTemplate("workflows", name, workflowMode)),
        owner,
      ),
    ),
  );
}

async function agentsAt(directory: string, owner: IdeId, workflowMode: WorkflowMode = "strict"): Promise<RenderedFile[]> {
  return Promise.all(
    activeAgents().map(async (name) =>
      file(`${directory}/${name}.md`, await readModeTemplate("agents", name, workflowMode), owner),
    ),
  );
}

// Insert an `argument-hint` key into a workflow's existing YAML frontmatter,
// or create frontmatter if the template has none. Used for hosts that read
// command frontmatter to drive their slash-command UX.
function withArgumentHint(content: string, hint: string): string {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) {
    return `---\nargument-hint: ${hint}\n---\n\n${content}`;
  }
  return `---\n${match[1]}\nargument-hint: ${hint}\n---\n${match[2]}`;
}

// Render workflows as Claude Code slash commands. Request-driven workflows get
// an `argument-hint` and the `$ARGUMENTS` placeholder so the user's input is
// passed through (e.g. `/graphward Add rate limiting`).
// `withArgumentHint` splices into the frontmatter, so content must be prepared
// (and therefore still start with `---`) before the hint is inserted.
async function claudeCommandsAt(directory: string, owner: IdeId, workflowMode: WorkflowMode = "strict"): Promise<RenderedFile[]> {
  return Promise.all(
    activeWorkflows().map(async (name) => file(`${directory}/${name}.md`,
      claudeArguments(name, prepareRendered(await readModeTemplate("workflows", name, workflowMode))), owner)),
  );
}

function claudeArguments(name: (typeof WORKFLOW_NAMES)[number], workflow: string): string {
  if (!INPUT_WORKFLOWS.has(name)) return workflow;
  return `${withArgumentHint(workflow, WORKFLOW_ARGUMENT_HINTS[name] ?? "<request>")}\n\nUser supplied scope or request: $ARGUMENTS\n`;
}

// Render SKILL-BRIEF.md (tier-2 CCR) for each skill. Briefs are ~150t each vs
// ~1,200t for full skills; AI loads briefs first to confirm relevance, then
// loads SKILL.md at execution time.
async function skillBriefsAt(directory: string, owner: IdeId, workflowMode: WorkflowMode = "strict"): Promise<RenderedFile[]> {
  const briefs = await generateAllSkillBriefs(SKILL_NAMES, workflowMode);
  return SKILL_NAMES.map((name) =>
    file(`${directory}/${name}/SKILL-BRIEF.md`, briefs.get(name) ?? "", owner),
  );
}

interface SkillBundleProfile {
  skillsDir: string;
  indexPath: string;
  routingPath: string;
  emitBriefs: boolean;
  skillNames?: readonly SkillName[];
  workflowMode?: WorkflowMode;
}

async function skillBundle(owner: IdeId, p: SkillBundleProfile): Promise<RenderedFile[]> {
  if (!enginesAsFiles()) return [];
  const skillNames = p.skillNames ?? SKILL_NAMES;
  const workflowMode = p.workflowMode ?? "strict";
  const resourceDirectory = owner === "claude-code" ? p.skillsDir : ".graphward/engines";
  const [index, skills, briefs] = await Promise.all([
    // Shared `.agents` indexes must remain byte-identical when Codex is
    // installed alongside Antigravity or Gemini. The index describes the
    // canonical engine inventory; `skillNames` only controls provider-visible
    // files, allowing Codex to replace one engine with its launcher.
    generateSkillsIndex(SKILL_NAMES, resourceDirectory, undefined, p.emitBriefs),
    skillsAt(p.skillsDir, owner, skillNames, workflowMode),
    p.emitBriefs ? generateAllSkillBriefs(skillNames, workflowMode).then((generated) =>
      skillNames.map((name) => file(`${resourceDirectory}/${name}/SKILL-BRIEF.md`, generated.get(name) ?? "", owner))) : Promise.resolve([]),
  ]);
  const routing = generateWorkflowRouting(resourceDirectory, p.emitBriefs, workflowMode, activeWorkflows());
  return [
    file(p.indexPath, index, owner),
    file(p.routingPath, routing, owner),
    ...briefs,
    ...skills,
  ];
}

function routingInstructions(routingPath: string, indexPath: string): string {
  return `
## Token-Efficient Skill Loading

**Before loading any skill file, consult:**
1. \`${routingPath}\` — primary/optional skill map per workflow command (~400t)
2. \`${indexPath}\` — one-line description of all skills (~1,500t)

Load **optional** skills only when the request explicitly requires that capability.
`;
}

function parseFrontmatter(content: string): { meta: Record<string, string>; body: string } {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/m);
  if (!match) return { meta: {}, body: content };
  const meta: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    meta[key] = value;
  }
  return { meta, body: match[2] };
}

const AGENT_METADATA: Record<
  (typeof AGENT_NAMES)[number],
  { context: string[]; agents?: string[]; skills?: string[]; autoRoute?: boolean; parallel?: boolean }
> = {
  "engineering-orchestrator": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/context", ".graphward/memory", ".graphward/changes"],
    agents: ["product-analyst", "system-architect", "change-agent", "test-engineer", "quality-agent", "knowledge-agent"],
    skills: ["session-handoff-engine"],
    autoRoute: true,
    parallel: false,
  },
  "change-agent": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/context", ".graphward/changes"],
    skills: ["graphward-skill", "context-budget-optimizer", "aidlc-lifecycle-engine", "impact-analysis-engine", "change-detection-engine", "type-safety-engine", "api-backward-compatibility-engine", "environment-variable-auditor", "adr-compliance-checker", "llm-prompt-injection-guard", "vertical-tdd-engine", "session-handoff-engine", "interface-design-explorer"],
  },
  "quality-agent": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/context"],
    skills: ["engineering-change-review", "knowledge-base-validator", "testing-intelligence-engine", "environmental-backpressure-engine", "contract-test-generator", "adr-compliance-checker"],
  },
  "knowledge-agent": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/context", ".graphward/memory", ".graphward/changes"],
    skills: ["incremental-sync-engine", "context-budget-optimizer", "graph-engine", "change-history-engine", "dead-code-detector"],
  },
  "product-analyst": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/context", ".graphward/graph"],
    skills: ["requirement-scoper", "backlog-decomposition-engine", "context-budget-optimizer", "aidlc-lifecycle-engine", "socratic-stress-tester"],
  },
  "system-architect": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/graph", ".graphward/memory"],
    skills: ["aidlc-lifecycle-engine", "nfr-adr-governor", "architecture-review-engine", "graph-engine", "adr-compliance-checker", "socratic-stress-tester", "interface-design-explorer"],
  },
  "security-officer": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/graph"],
    skills: ["security-audit-engine", "mcp-security-governor", "nfr-adr-governor", "llm-prompt-injection-guard", "environment-variable-auditor"],
  },
  "database-administrator": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/graph"],
    skills: ["nfr-adr-governor", "impact-analysis-engine", "database-migration-safety-engine"],
  },
  "test-engineer": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/context"],
    skills: ["testing-intelligence-engine", "environmental-backpressure-engine", "type-safety-engine", "api-backward-compatibility-engine", "contract-test-generator", "vertical-tdd-engine"],
  },
  "adversary": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/graph"],
    skills: ["security-audit-engine", "testing-intelligence-engine", "environmental-backpressure-engine"],
  },
  "performance-analyst": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/graph"],
    skills: ["performance-analysis-engine", "environmental-backpressure-engine", "nfr-adr-governor"],
  },
  "compliance-auditor": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/reports"],
    skills: ["nfr-adr-governor", "mcp-security-governor", "engineering-change-review"],
  },
  "release-engineer": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/changes"],
    skills: ["git-intelligence-engine", "pr-intelligence-engine", "issue-tracker-sync-engine", "operations-readiness-engine", "api-backward-compatibility-engine", "database-migration-safety-engine"],
  },
  "site-reliability-engineer": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/graph"],
    skills: ["operations-readiness-engine", "performance-analysis-engine"],
  },
  "documentation-writer": {
    context: [".graphward/knowledge-base", ".graphward/aidlc", ".graphward/context", ".graphward/memory", ".graphward/changes"],
    skills: ["incremental-sync-engine", "change-history-engine"],
  },
};

function quoteYaml(value: string): string {
  return JSON.stringify(value);
}

/**
 * Antigravity's current custom-agent format is Markdown with YAML frontmatter.
 * Keep the canonical agent body as the source of truth, and project only the
 * metadata that Antigravity understands into its native frontmatter. Context
 * and delegation metadata remain visible in the prompt body so no routing
 * information is lost during the format migration.
 */
async function agentsAsMarkdownAt(directory: string, owner: IdeId, workflowMode: WorkflowMode = "strict"): Promise<RenderedFile[]> {
  const results: RenderedFile[] = [];
  for (const name of activeAgents()) {
    const raw = await readModeTemplate("agents", name, workflowMode);
    const { meta, body } = parseFrontmatter(raw);
    const agentName = meta["name"] ?? name;
    const description = meta["description"] ?? "";
    const extra = AGENT_METADATA[name];
    const frontmatter = [
      "---",
      `name: ${agentName}`,
      `description: ${quoteYaml(description)}`,
      "mainAgent: true",
      "subagent: true",
      // Internal engines are referenced resources, not native discoverable
      // skills. Preloading the removed native paths prevents agent startup.
      "---",
    ].join("\n");
    const runtimeContext = [
      "## GraphWard Runtime Context",
      "",
      "Read the following project-owned context before making non-trivial decisions:",
      ...extra.context.map((location) => "- `" + location + "`"),
      ...(extra.skills?.length ? ["", "Load internal engines only when the selected route calls for them:", ...extra.skills.map(skill => `- \`.graphward/engines/${skill}/SKILL.md\``)] : []),
      ...(extra.agents?.length
        ? [
            "",
            `${workflowMode === "concise" ? "Specialists are available only for a concrete risk or unresolved question" : "Delegate to these specialist agents when the request matches their responsibility"}: ${extra.agents.map((agent) => "`" + agent + "`").join(", ")}.`,
          ]
        : []),
      ...(extra.autoRoute !== undefined
        ? [
            "",
            workflowMode === "concise" ? "Routing policy: use one working agent for ordinary bounded work; justify specialist escalation with a concrete risk or uncertainty and explicit ownership." : `Routing policy: auto-route is ${extra.autoRoute ? "enabled" : "disabled"}; parallel delegation is ${extra.parallel ? "enabled" : "disabled"}.`,
          ]
        : []),
    ].join("\n");
    results.push(
      file(
        `${directory}/${name}/agent.md`,
        `${frontmatter}\n\n${body.replace(/^\n/, "").trimEnd()}\n\n${runtimeContext}\n`,
        owner,
      ),
    );
  }
  return results;
}

/**
 * Codex loads project-scoped custom agents from `.codex/agents/*.toml`.
 * Keep this projection separate from the Antigravity Markdown projection:
 * `.agents/agents/<name>/agent.md` is a valid cross-provider artifact, but Codex
 * does not register it as a custom agent. The workflow itself is exposed as a
 * delegated `graphward` agent. The desktop slash picker lists skills rather
 * than custom agents, so Codex also receives a thin `graphward` launcher skill.
 * The route-only implementation engine is embedded in the agent and omitted
 * from Codex's visible skill inventory.
 */
async function codexAgentsAt(directory: string, owner: IdeId, workflowMode: WorkflowMode = "strict"): Promise<RenderedFile[]> {
  const results: RenderedFile[] = [];
  const tomlLiteral = (value: string): string => {
    if (value.includes("'''")) {
      throw new Error("Codex agent instructions cannot contain TOML literal-string delimiters");
    }
    return `'''\n${value.trimEnd()}\n'''`;
  };
  const renderAgent = (name: string, description: string, instructions: string): RenderedFile =>
    file(
      `${directory}/${name}.toml`,
      [
        `name = ${JSON.stringify(name)}`,
        `description = ${JSON.stringify(description)}`,
        `developer_instructions = ${tomlLiteral(instructions)}`,
        "",
      ].join("\n"),
      owner,
    );

  const graphward = await readModeTemplate("workflows", "graphward", workflowMode);
  const graphwardParts = parseFrontmatter(graphward);
  const implementation = parseFrontmatter(await readModeTemplate("skills", "graphward-skill", workflowMode));
  results.push(
    renderAgent(
      "graphward",
      `GraphWard implementation agent — ${graphwardParts.meta["description"] ?? "Implement an engineering request with GraphWard."}`,
      [
        "You are the project-scoped GraphWard implementation agent.",
        "Use this workflow as the entrypoint for implementation requests; route read-only requests to the dedicated GraphWard workflows instead of editing product code.",
        "The complete implementation engine is embedded below. Execute it directly; do not delegate back to a launcher skill.",
        "",
        implementation.body.trim(),
      ].join("\n"),
    ),
  );

  for (const name of activeAgents()) {
    const raw = await readModeTemplate("agents", name, workflowMode);
    const { meta, body } = parseFrontmatter(raw);
    const extra = AGENT_METADATA[name];
    const runtimeContext = [
      "",
      "## GraphWard Runtime Context",
      "",
      "Read the following project-owned context before making non-trivial decisions:",
      ...extra.context.map((location) => `- \`${location}\``),
      ...(extra.agents?.length
        ? [
            "",
            `${workflowMode === "concise" ? "Specialists are available only for a concrete risk or unresolved question" : "Delegate to these specialist agents when the request matches their responsibility"}: ${extra.agents.map((agent) => `\`${agent}\``).join(", ")}.`,
          ]
        : []),
      ...(extra.autoRoute !== undefined
        ? [
            "",
            workflowMode === "concise" ? "Routing policy: use one working agent for ordinary bounded work; justify specialist escalation with a concrete risk or uncertainty and explicit ownership." : `Routing policy: auto-route is ${extra.autoRoute ? "enabled" : "disabled"}; parallel delegation is ${extra.parallel ? "enabled" : "disabled"}.`,
          ]
        : []),
    ].join("\n");
    results.push(
      renderAgent(
        meta["name"] ?? name,
        meta["description"] ?? "GraphWard specialist agent.",
        `${body.trim()}${runtimeContext}`,
      ),
    );
  }
  return results;
}

function codexGraphwardLauncherAt(directory: string, owner: IdeId): RenderedFile {
  return file(
    `${directory}/graphward/SKILL.md`,
    `---
name: graphward
description: Launch the native GraphWard custom agent for implementation, fixes, refactors, and feature work. Do not use for read-only review, impact analysis, or architecture mapping.
---

# GraphWard Agent Launcher

This is a launcher, not the implementation engine. For the user's accompanying
implementation request:

1. Confirm that \`.codex/agents/graphward.toml\` exists in the active project.
2. Spawn one subagent with the custom agent type/name \`graphward\` and a clean
   context (\`fork_turns: "none"\`). Codex rejects an explicit custom agent type
   on a full-history fork. Pass the complete user request and relevant ownership
   boundaries in the spawn prompt without weakening or summarizing its
   acceptance criteria.
3. Wait for the GraphWard agent to finish. Surface its progress as a spawned
   subagent task/thread and return its result to the user.
4. Do not implement the request in the launcher task. Do not silently fall back
   to \`default\`, \`worker\`, or the internal \`graphward-skill\` engine. If the
   named custom agent cannot be spawned, report that exact failure and the
   missing or invalid agent file.
`,
    owner,
  );
}

async function renderAdapter(ide: IdeId, projectRoot: string, workflowMode: WorkflowMode, lean: boolean, installed: readonly IdeId[]): Promise<RenderedFile[]> {
  // AGENTS.md is rendered by every host that reads it, so its text must not depend on which one renders it.
  const agentsMd = () => block("AGENTS.md", lean ? leanInstructions(sharedReach(AGENTS_MD_HOSTS.filter(id => installed.includes(id)))) : modeInstructions(workflowMode), ide);
  // Hosts with an always-on rule file: the short text, or the full rules with the skill routing.
  const ruleText = async (routingPath?: string, indexPath?: string) => lean ? leanInstructions(HOST_REACH[ide])
    : prepareRendered(await readModeTemplate("rules", "graphward", workflowMode)) + (routingPath && indexPath ? `\n\n${routingInstructions(routingPath, indexPath)}` : "");
  switch (ide) {
    case "antigravity": {
      const [bundle, agents, workflows] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".agents/skills",
          indexPath: `.agents/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.agents/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: false,
        }),
        // Antigravity's current workspace layout is plural `.agents/*`.
        // The installer migrates older `.agent/*` files when they are still
        // managed and untouched, while preserving local edits as conflicts.
        agentsAsMarkdownAt(".agents/agents", ide, workflowMode),
        workflowsAt(".agents/workflows", ide, workflowMode),
      ]);
      return [
        ...bundle,
        ...agents,
        ...workflows,
        antigravityRule(ide, await ruleText()),
      ];
    }
    case "antigravity-cli": {
      const [bundle, agents, workflows] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".agents/skills",
          indexPath: `.agents/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.agents/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: false,
        }),
        agentsAsMarkdownAt(".agents/agents", ide, workflowMode),
        workflowsAt(".agents/workflows", ide, workflowMode),
      ]);
      return [
        ...bundle,
        ...agents,
        ...workflows,
        // The CLI reads the same always-on workspace rules as the IDE (checked with agy 2026-11-29).
        antigravityRule(ide, await ruleText()),
        agentsMd(),
      ];
    }
    case "codex": {
      const codexSkillNames = SKILL_NAMES;
      const [bundle, agents, workflows, codexAgents] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".agents/skills",
          indexPath: `.agents/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.agents/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: false,
          skillNames: codexSkillNames,
        }),
        agentsAsMarkdownAt(".agents/agents", ide, workflowMode),
        workflowsAt(".agents/workflows", ide, workflowMode),
        codexAgentsAt(".codex/agents", ide, workflowMode),
      ]);
      return [
        ...bundle,
        ...agents,
        ...workflows,
        ...codexAgents,

        agentsMd(),
      ];
    }
    case "generic": {
      const [bundle, workflows] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".agents/skills",
          indexPath: `.agents/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.agents/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: false,
        }),
        workflowsAt(".agents/workflows", ide, workflowMode),
      ]);
      return [...bundle, ...workflows, agentsMd()];
    }
    case "claude-code": {
      const [bundle, agents, commands] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".claude/skills",
          indexPath: `.claude/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.claude/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: true,
        }),
        agentsAt(".claude/agents", ide, workflowMode),
        // A skill of the same name is the same slash command: a default project gets the skill only.
        enginesAsFiles() ? claudeCommandsAt(".claude/commands", ide, workflowMode) : [],
      ]);
      return [
        ...(claudePlugin() ? [] : [
          ...bundle,
          ...agents,
          ...commands,
          jsonMerge(".claude/settings.json", claudeCodeHookSettings(), ide),
          jsonMerge(".mcp.json", mcpServerRegistration(projectRoot), ide),
        ]),
        seed(".graphward/gw.config.json", defaultConfigFile(), ide),
        block("CLAUDE.md", lean ? leanInstructions(HOST_REACH[ide]) : providerInstructions({ agentsPath: ".claude/agents/", routingPath: ".claude/WORKFLOW-ROUTING.md", indexPath: ".claude/skills/SKILLS-INDEX.md", nativeHooks: true, workflowMode }) + (workflowMode === "concise" ? claudeCodeInstructions
          .replace("a validation command actually ran", "a passing verification receipt covers changed source")
          .replace("Hooks are fail-safe: with no intelligence installed they do nothing.", "Managed mutation-readiness errors remain fail-closed; discovery and native permissions retain their own boundaries.") : claudeCodeInstructions), ide),
      ];
    }
    case "cursor": {
      const rule = `---\ndescription: GraphWard orchestration and synchronization rules\nalwaysApply: true\n---\n\n${await ruleText(".cursor/WORKFLOW-ROUTING.md", ".cursor/skills/SKILLS-INDEX.md")}`;
      const [bundle, commands] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".cursor/skills",
          indexPath: `.cursor/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.cursor/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: false,
        }),
        workflowsAt(".cursor/commands", ide, workflowMode),
      ]);
      return [
        ...bundle,
        file(".cursor/rules/graphward.mdc", rule, ide),
        ...commands,
        jsonMerge(".cursor/hooks.json", cursorHookSettings(), ide),
        jsonMerge(".cursor/mcp.json", mcpServerRegistration(projectRoot), ide),
        seed(".graphward/gw.config.json", defaultConfigFile(), ide),
      ];
    }
    case "github-copilot": {
      const [bundle, agentFiles, promptFiles] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".github/skills",
          indexPath: `.github/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.github/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: false,
        }),
        agentsAt(".github/agents", ide, workflowMode),
        Promise.all(
          activeWorkflows().map(async (name) =>
            file(
              `.github/prompts/${name}.prompt.md`,
              prepareRendered(await readModeTemplate("workflows", name, workflowMode)),
              ide,
            ),
          ),
        ),
      ]);
      return [
        ...bundle,
        ...agentFiles,
        ...promptFiles,
        block(".github/copilot-instructions.md", lean ? leanInstructions(HOST_REACH[ide]) : providerInstructions({ agentsPath: ".github/agents/", routingPath: ".github/WORKFLOW-ROUTING.md", indexPath: ".github/skills/SKILLS-INDEX.md", nativeHooks: false, workflowMode }), ide),
      ];
    }
    case "gemini-cli": {
      const workflowDescriptions: Record<(typeof WORKFLOW_NAMES)[number], string> = {
        "initialize-graphward": "Initialize GraphWard for this project.",
        "graphward": "Implement a request using GraphWard.",
        "map-architecture": "Build or refresh evidence-backed architecture graph intelligence.",
        "analyze-impact": "Analyze an intended change or existing diff without modifying product code.",
        "sync-graphward": "Synchronize affected project intelligence without modifying product code.",
        "review-engineering-change": "Review an engineering change without applying fixes.",
        "scope-requirement": "Scope requirements and create a technical requirement prompt without modifying product code.",
        "discover-codebase": "Autonomously discover and map codebase architecture and patterns.",
        "create-project": "Create and bootstrap a new project with full AI-driven development lifecycle setup.",
        "decompose-backlog": "Autonomously decompose an initiative into an epic, feature, and ticket backlog without modifying product code.",
        "deliver-backlog": "Deliver a decomposed backlog feature by feature with a human approval gate before each feature.",
        "grill-me": "Stress-test a plan, proposal, or PRD through Socratic questioning.",
        "handoff": "Serialize active conversation context and working tree state into a handoff packet.",
        "tdd": "Implement a feature or bugfix using a strict vertical-slice TDD loop.",
        "design-an-interface": "Explore and compare alternative interface contracts and type definitions.",
      };
      const [bundle, commands] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".agents/skills",
          indexPath: `.agents/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.agents/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: false,
        }),
        Promise.all(
          activeWorkflows().map(async (name) => {
            const workflow = prepareRendered(await readModeTemplate("workflows", name, workflowMode));
            const prompt = INPUT_WORKFLOWS.has(name)
              ? `${workflow}\n\nUser supplied scope or request: {{args}}`
              : workflow;
            return file(`.gemini/commands/${name}.toml`, toGeminiCommand(workflowDescriptions[name], prompt), ide);
          }),
        ),
      ]);
      return [
        ...bundle,
        ...commands,
        block("GEMINI.md", lean ? leanInstructions(HOST_REACH[ide]) : providerInstructions({ routingPath: ".agents/WORKFLOW-ROUTING.md", indexPath: ".agents/skills/SKILLS-INDEX.md", nativeHooks: false, workflowMode }), ide),
      ];
    }
    case "commandcode": {
      const [bundle, commands] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".commandcode/skills",
          indexPath: `.commandcode/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.commandcode/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: true,
        }),
        Promise.all(
          activeWorkflows().map(async (name) => {
            const workflow = prepareRendered(await readModeTemplate("workflows", name, workflowMode));
            const prompt = INPUT_WORKFLOWS.has(name)
              ? `${workflow}\n\nUser supplied scope or request: $ARGUMENTS`
              : workflow;
            return file(`.commandcode/commands/${name}.md`, prompt, ide);
          }),
        ),
      ]);
      return [
        ...bundle,
        ...commands,
        agentsMd(),
      ];
    }
    case "roo-code": {
      const finalRule = await ruleText(".roo/WORKFLOW-ROUTING.md", ".roo/skills/SKILLS-INDEX.md");
      const [bundle] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".roo/skills",
          indexPath: `.roo/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.roo/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: false,
        }),
      ]);
      return [
        ...bundle,
        file(".roo/rules/graphward.md", finalRule, ide),
        jsonMerge(".roo/mcp.json", mcpServerRegistration(projectRoot), ide),
      ];
    }
    case "cline": {
      const finalRule = await ruleText(".cline/WORKFLOW-ROUTING.md", ".cline/skills/SKILLS-INDEX.md");
      const [bundle] = await Promise.all([
        skillBundle(ide, {
          workflowMode,
          skillsDir: ".cline/skills",
          indexPath: `.cline/skills/${SKILLS_INDEX_FILENAME}`,
          routingPath: `.cline/${WORKFLOW_ROUTING_FILENAME}`,
          emitBriefs: false,
        }),
      ]);
      return [
        ...bundle,
        file(".clinerules/graphward.md", finalRule, ide),
      ];
    }
  }
}

function toGeminiCommand(description: string, prompt: string): string {
  const escaped = prompt.replaceAll('"""', '\\"\\"\\"');
  return `description = ${JSON.stringify(description)}\nprompt = """\n${escaped}\n"""\n`;
}

const ENGINE_COMMAND_NOTE = "The `…-engine` and other internal skills named above are not files in this project: `npx graphward skill <name>` prints one, and `npx graphward skill` lists them. Read one only when the current step needs it.";

async function hostIntegration(ide: IdeId, projectRoot: string, workflowMode: WorkflowMode): Promise<RenderedFile[]> {
  const profile = HOST_PROFILES[ide];
  const outputs: RenderedFile[] = [file(`.graphward/providers/hosts/${ide}.json`, JSON.stringify(profile, null, 2) + "\n", ide)];
  const directory = ide === "claude-code" ? ".claude/skills" : ide === "cursor" ? ".cursor/skills" : ide === "cline" ? ".cline/skills" : ide === "roo-code" ? ".roo/skills" : ide === "github-copilot" ? ".github/skills" : ide === "commandcode" ? ".commandcode/skills" : ".agents/skills";
  for (const name of ide === "claude-code" && claudePlugin() ? [] : activeWorkflows()) {
    const workflow = await readModeTemplate("workflows", name, workflowMode);
    const entry = ide === "claude-code" && !enginesAsFiles() ? claudeArguments(name, prepareRendered(workflow)) : prepareRendered(workflow);
    outputs.push(file(`${directory}/${name}/SKILL.md`, entry + `\n\nRead the active host capability profile under .graphward/providers/hosts/. Use its native question tool, or ask in the parent conversation. Subagents return unresolved questions to the parent. For every feature, discover repository facts, discuss requirements, confirm scope, prepare implementation context, then implement and validate. Prompt scores never authorize edits. ${enginesAsFiles() ? `Internal engines live in ${ide === "claude-code" ? ".claude/skills" : ".graphward/engines"}.` : ENGINE_COMMAND_NOTE} Preserve configured model and reasoning settings.\n`, ide));
  }
  if (ide === "codex") {
    const invocation = resolveRuntimeInvocation({ kind: "mcp", projectRoot });
    outputs.push(block(".codex/config.toml", `[mcp_servers.graphward]\ncommand = ${JSON.stringify(invocation.command)}\nargs = ${JSON.stringify(invocation.args)}\n`, ide, "graphward-codex-mcp"));
    outputs.push(jsonMerge(".codex/hooks.json", codexHookSettings(), ide));
    for (const name of activeWorkflows()) outputs.push(file(`${directory}/${name}/agents/openai.yaml`, "policy:\n  allow_implicit_invocation: true\n", ide));
    outputs.push(seed(".graphward/gw.config.json", defaultConfigFile(), ide));
  }
  if (ide === "antigravity" || ide === "antigravity-cli") {
    outputs.push(jsonMerge(".agents/mcp_config.json", mcpServerRegistration(projectRoot), ide));
    outputs.push(jsonMerge(".agents/hooks.json", antigravityHookSettings(ide), ide));
    outputs.push(seed(".graphward/gw.config.json", defaultConfigFile(), ide));
  }
  // Copilot (CLI and VS Code) and Command Code read the same project file as Claude Code.
  if (ide === "github-copilot") {
    outputs.push(jsonMerge(".mcp.json", mcpServerRegistration(projectRoot), ide));
    outputs.push(file(".github/hooks/graphward.json", copilotHookSettings(), ide));
    outputs.push(seed(".graphward/gw.config.json", defaultConfigFile(), ide));
  }
  if (ide === "commandcode") {
    outputs.push(jsonMerge(".mcp.json", mcpServerRegistration(projectRoot), ide));
    outputs.push(jsonMerge(".commandcode/settings.json", commandCodeHookSettings(), ide));
    outputs.push(seed(".graphward/gw.config.json", defaultConfigFile(), ide));
  }
  if (ide === "gemini-cli") {
    const settings = { ...JSON.parse(mcpServerRegistration(projectRoot)), ...JSON.parse(geminiHookSettings()) };
    outputs.push(jsonMerge(".gemini/settings.json", JSON.stringify(settings, null, 2) + "\n", ide));
    outputs.push(seed(".graphward/gw.config.json", defaultConfigFile(), ide));
  }
  if (ide === "cursor") outputs.push(...await agentsAt(".cursor/agents", ide, workflowMode));
  return outputs;
}

// KV-cache pinned files sort first across ALL IDEs so routing artifacts form
// a stable, cacheable prefix on every invocation. Suffix-based matching
// generalises to every IDE's directory layout without a hardcoded set.
function isKvCachePinned(path: string): boolean {
  return path.endsWith(SKILLS_INDEX_FILENAME) || path.endsWith(WORKFLOW_ROUTING_FILENAME);
}

/**
 * Antigravity's Stop hook runs the affected tests itself (hooks.stopVerify = "auto"), but its agents
 * were never told so: they ran `npm test` themselves, Antigravity moved it to the background, and
 * they checked its status 100+ times. AGENTS.md is shared with hosts that lack that hook, so the note
 * lives in the always-on rule both Antigravity hosts read, rendered identically for each.
 */
export const ANTIGRAVITY_VERIFY_NOTE = "## Verification (Antigravity)\n\nUnder `hooks.stopVerify: \"auto\"` (the default for new installs) GraphWard's Stop hook runs the tests affected by your change when you finish. Do not run the test suite, `npm test` or `gw verify` yourself, and never poll a background test run: just finish, and fix any failure the Stop hook reports. Run a single focused test file only when you need it to debug a failure.";

function antigravityRule(owner: IdeId, ruleContent: string): RenderedFile {
  return file(".agents/rules/graphward.md", `---\ntrigger: always_on\n---\n\n${ruleContent}\n\n${ANTIGRAVITY_VERIFY_NOTE}\n`, owner);
}

function mergeRenderedFiles(files: RenderedFile[]): RenderedFile[] {
  const merged = new Map<string, RenderedFile>();
  for (const candidate of files) {
    const existing = merged.get(candidate.path);
    if (!existing) {
      merged.set(candidate.path, candidate);
      continue;
    }
    if (
      existing.kind !== candidate.kind ||
      existing.content !== candidate.content ||
      existing.blockId !== candidate.blockId
    ) {
      throw new Error(`Adapters produce incompatible managed content for ${candidate.path}`);
    }
    existing.owners = [...new Set([...existing.owners, ...candidate.owners])];
  }
  return [...merged.values()].sort((left, right) => {
    const lp = isKvCachePinned(left.path) ? 0 : 1;
    const rp = isKvCachePinned(right.path) ? 0 : 1;
    if (lp !== rp) return lp - rp;
    return left.path.localeCompare(right.path);
  });
}

export function isIdeId(input: string): input is IdeId {
  return (IDE_IDS as readonly string[]).includes(input);
}

export async function renderAdapters(ides: IdeId[], projectRoot = process.cwd()): Promise<RenderedFile[]> {
  const unique = [...new Set(ides)];
  const config = await loadGwConfig(projectRoot);
  const workflowMode = config.workflow.mode;
  // Lean unless a project asks for the full process rules with "instructions": "full".
  const lean = config.instructions !== "full";
  const { createConsolidatedRegistry } = await import("../mcp/consolidated.js");
  const toolContracts = (await createConsolidatedRegistry(projectRoot)).list();
  const outputs = await surfaceStore.run(installSurface(config), () =>
    Promise.all(unique.map(async ide => [...await renderAdapter(ide, projectRoot, workflowMode, lean, unique), ...await hostIntegration(ide, projectRoot, workflowMode)])));
  const files = mergeRenderedFiles([...outputs.flat(), { path: ".graphward/providers/tool-contracts.json", content: JSON.stringify({ schemaVersion: 1, tools: toolContracts }, null, 2) + "\n", kind: "file", owners: unique }]);
  const runnable = withRuntimeCommand();
  return files.map(item => ({ ...item, content: runnable(item.content) }));
}

/** The commands a text names, as they run on this machine. */
function withRuntimeCommand(chosen?: string): (content: string) => string {
  const invocation = chosen ? undefined : resolveRuntimeInvocation();
  const command = chosen ?? [invocation!.command, ...invocation!.args].map(value => quoteShellArgument(value)).join(' ');
  // As functions: a "$" in the command is not a replacement pattern.
  return content => content.replace(/npx gw\b/g, () => command).replace(/npx graphward\b/g, () => command).replace(/(?<![\w/])graphward (?=verify|aidlc|providers|map|health|context|gate)/g, () => command + " ");
}

/** What `graphward skill` lists: each internal engine and when a workflow uses it. */
export function engineList(): string {
  const width = Math.max(...SKILL_NAMES.map(name => name.length));
  return SKILL_NAMES.map(name => `${name.padEnd(width)}  ${SKILL_INVOCATION_POLICIES[name].triggers.join("; ")}`).join("\n") + "\n";
}

/** The text of one internal engine, or of a workflow, as an install with files would write it. */
export async function engineText(projectRoot: string, name: string): Promise<string | undefined> {
  const { workflow: { mode } } = await loadGwConfig(projectRoot);
  const known = <T extends string>(names: readonly T[]) => names.find(item => item === name);
  const engine = known(SKILL_NAMES), workflow = known(WORKFLOW_NAMES);
  if (!engine && !workflow) return undefined;
  const text = engine ? await engineTemplate(engine, mode) : await readModeTemplate("workflows", workflow!, mode);
  return withRuntimeCommand()(prepareRendered(text)).replace(/^---\n[\s\S]*?\n---\n+/, "").trimEnd() + "\n";
}

/** The workflows of a default install as the Claude Code plugin's skills, starting GraphWard with `command`. */
export async function pluginSkills(command: string): Promise<Array<{ name: string; content: string }>> {
  const runnable = withRuntimeCommand(command);
  const files = await surfaceStore.run(installSurface({}), () => hostIntegration("claude-code", process.cwd(), "strict"));
  return files.flatMap(item => {
    const name = /^\.claude\/skills\/([^/]+)\/SKILL\.md$/.exec(item.path)?.[1];
    return name ? [{ name, content: runnable(item.content) }] : [];
  });
}
