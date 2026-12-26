import { languageLimits, mostlyLimited, projectLanguages } from "../languages.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { clineSetupStep } from "../adapters/cline-setup.js";
import { IDE_IDS, type IdeId } from "../types.js";
import { Ui, PromptCancelled, type Choice } from "./ui.js";

/**
 * The whole user-facing CLI in one flow: `graphward` sets a project up (or, once set up, updates
 * it), `graphward status` reports on it. Everything here delegates to the same orchestrators the
 * advanced commands use; this module only decides what to ask and how to show progress.
 */

export const IDE_LABELS: Record<IdeId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  "github-copilot": "GitHub Copilot",
  "gemini-cli": "Gemini CLI",
  antigravity: "Antigravity",
  "antigravity-cli": "Antigravity CLI",
  cline: "Cline",
  "roo-code": "Roo Code",
  commandcode: "Command Code",
  generic: "Other agent (AGENTS.md)",
};

export type Profile = "full" | "lightweight";

/** Above this many source files, semantic indexing would hold setup for minutes. */
export const BACKGROUND_INDEX_ABOVE_FILES = 400;

export interface FlowOptions {
  root: string;
  version: string;
  /** Non-interactive: accept detected agents and the built-in search. */
  yes?: boolean;
  ides?: IdeId[];
  /** Chosen on the command line (`--full`, `--lightweight`); also switches a project that is already set up. */
  profile?: Profile;
  offline?: boolean;
  /** The Claude Code plugin brings the hooks, skills and MCP server; the project gets no copy. */
  plugin?: boolean;
}

export const isInstalled = (root: string) => existsSync(path.join(root, ".graphward", "install-manifest.json"));

/** `graphward` with no command: set up, or offer update/status/uninstall when already set up. */
export async function runStart(ui: Ui, options: FlowOptions): Promise<number> {
  ui.intro(`GraphWard ${options.version}`, displayPath(options.root));
  try {
    if (options.plugin) {
      const { defaultConfigFile } = await import("../hooks/index.js");
      await (await import("../config/index.js")).useClaudePlugin(options.root, defaultConfigFile());
    }
    if (isInstalled(options.root)) {
      if (options.profile) return await runSwitchSearch(ui, options, options.profile);
      const action = options.plugin || options.yes || !ui.interactive ? "update" : await ui.select("GraphWard is already set up here. What do you want to do?", [
        { value: "update", label: "Update", hint: "refresh the agent integration and code graph" },
        { value: "status", label: "Show status" },
        { value: "uninstall", label: "Uninstall", hint: "remove GraphWard's files from this project" },
        { value: "exit", label: "Exit" },
      ] as Choice<string>[]);
      if (action === "update") return await runUpdate(ui, options, { framed: true });
      if (action === "status") return await runStatus(ui, options.root, { framed: true });
      if (action === "uninstall") return await runUninstall(ui, options);
      ui.outro(["Nothing changed."]);
      return 0;
    }
    return await runSetupFlow(ui, options);
  } catch (error) {
    if (error instanceof PromptCancelled) { ui.outro(["Cancelled. Nothing was changed."]); return 130; }
    throw error;
  }
}

async function runSetupFlow(ui: Ui, options: FlowOptions): Promise<number> {
  const { detectAllIdes } = await import("../orchestrators/setup.js");
  const detected = detectAllIdes(options.root);
  let ides = options.plugin ? [...new Set<IdeId>(["claude-code", ...options.ides ?? []])] : options.ides?.length ? options.ides : undefined;
  if (!ides) {
    const initial = detected.length ? detected : (["claude-code"] as IdeId[]);
    const order = [...new Set<IdeId>([...detected, "claude-code", "codex", "cursor", "github-copilot", "gemini-cli", ...IDE_IDS])]
      // The Roo Code extension was shut down in May 2026: only projects that already use it see it.
      .filter(id => id !== "roo-code" || detected.includes(id));
    ides = options.yes || !ui.interactive
      ? (detected.length ? detected : ["generic"])
      : await ui.multiselect("Which coding agents do you use here?", order.map(id => ({ value: id, label: IDE_LABELS[id], hint: detected.includes(id) ? "detected" : undefined })), initial, { required: true });
    if (options.yes || !ui.interactive) ui.note([`Agents: ${ides.map(id => IDE_LABELS[id]).join(", ")}${detected.length ? " (detected)" : ""}`]);
  }
  const profile: Profile = options.profile ?? (options.yes || !ui.interactive ? "lightweight" : await ui.select("How should GraphWard search your code?", [
    { value: "lightweight", label: "Built-in", hint: "recommended: ready in seconds, nothing downloaded" },
    { value: "full", label: "Built-in and semantic", hint: "also finds code by meaning; downloads tools once and takes minutes to index (runs locally)" },
  ] as Choice<Profile>[]));

  const { runInitialization } = await import("../orchestrators/initialize.js");
  const result = await ui.step("Setting up GraphWard", update => runInitialization(options.root, {
    ides,
    packageVersion: options.version,
    policy: profile === "full" ? "auto" : "native",
    offline: options.offline,
    yes: true,
    // Large projects: setup returns once the graph is built; the search index finishes on its own.
    backgroundIndexAboveFiles: BACKGROUND_INDEX_ABOVE_FILES,
    onProgress: message => { const phase = friendlyPhase(message); if (phase) update(phase); },
  }), () => "GraphWard is set up");

  const conflicts = result.setup.installOp.conflicts;
  const indexing = "background" in result.cce && result.cce.background;
  // "Ready" means it worked on this project, not only that the program is installed.
  const failed = result.providers.statuses.filter(status => status.health === "healthy" && !(status.name === "cce" ? indexing || result.cce.ok : result.graphify.ok));
  const providers = result.providers.statuses.map(status => `${status.displayName} ${status.health !== "healthy" ? ui.yellow(status.health) : failed.includes(status) ? ui.yellow("not working yet") : ui.green("ready")}`);
  ui.note([
    `${ui.dim("Agents")}     ${result.setup.ides.map(id => IDE_LABELS[id] ?? id).join(", ")}`,
    `${ui.dim("Code graph")} ${result.setup.graph ? `${plural(result.setup.graph.fileCount, "file")}, ${plural(result.setup.graph.edgeCount, "link")}` : "not built"}`,
    ...languageLimits(await projectLanguages(options.root)).map(limit => `${ui.dim("Languages")}  ${limit}`),
    `${ui.dim("Search")}     ${profile === "lightweight" ? `built-in ${ui.dim("(graphward --full adds search by meaning)")}` : providers.join(" · ") || "built-in"}`,
    ...(indexing ? [`${ui.dim("           ")}semantic index is building in the background; built-in search is used until it is ready`] : []),
    ...result.providers.statuses.flatMap(status => failed.includes(status) ? [searchProblem(ui, status.displayName, status.name === "cce" ? result.cce : result.graphify)]
      : status.health !== "healthy" && status.health !== "disabled" ? [searchProblem(ui, status.displayName, status, "graphward providers install")] : []),
    ...(conflicts ? [`${ui.yellow("▲")} ${conflicts} file(s) you edited were left as they are; run ${ui.cyan("graphward update --force")} to replace them.`] : []),
  ]);
  if (result.setup.gateRemoved) ui.note([(await import("../config/index.js")).GATE_REMOVED_NOTE]);
  ui.outro(nextSteps(ui, result.setup.ides, options.root, options.plugin));
  return result.ok ? 0 : 1;
}

/** One line on a search tool that did not work here: why, and what to do about it. */
function searchProblem(ui: Ui, name: string, result: { message: string; reason?: string; retry?: boolean }, command = "graphward update"): string {
  const reason = result.reason ?? result.message.split(";")[0].slice(0, 200);
  return `${ui.yellow("▲")} ${name}: ${reason}${/[.!?]$/.test(reason) ? "" : "."} Built-in search is used.${result.retry === false ? "" : ` ${ui.cyan(command)} tries again.`}`;
}

const listed = (files: string[]) => files.length > 3 ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more` : files.join(", ");

/** Files saved while the update ran. The rest of the index is good, so this is no warning. */
export function changedDuringUpdate(files: string[]): string {
  return `Changed during the update: ${listed(files)}. Built-in search covers ${files.length === 1 ? "it" : "them"} until the next update.`;
}

/** What "no longer match" counts: references in the knowledge documents, not documents. */
export function outdatedReferences(knowledge: { drift: number }, evidence: { checked: number; stale: number; results: Array<{ file: string; status: string }> }): string {
  const parts: string[] = [];
  if (evidence.stale) {
    const files = new Map<string, number>();
    for (const { file, status } of evidence.results) if (status !== "ok" && status !== "relocated") files.set(file, (files.get(file) ?? 0) + 1);
    const [file, count] = [...files].sort((a, b) => b[1] - a[1])[0] ?? [];
    const where = !file ? "" : files.size === 1 ? ` (${file})` : count! > 1 ? ` (${count} of them to ${file})` : "";
    parts.push(`${evidence.stale.toLocaleString()} of ${evidence.checked.toLocaleString()} code references in the knowledge documents no longer match the code${where}`);
  }
  if (knowledge.drift) parts.push(`${plural(knowledge.drift, "file")} named in the knowledge documents no longer exist${knowledge.drift === 1 ? "s" : ""}`);
  return `${parts.join("; ")}. Ask your agent to "sync GraphWard".`;
}

/** What the user does next, in their agent's words. */
export function nextSteps(ui: Ui, ides: IdeId[], root?: string, plugin = false): string[] {
  const lines: string[] = [ui.bold("Next:")];
  if (plugin) lines.push(`In ${ui.cyan("Claude Code")}, run ${ui.cyan("/reload-plugins")} (or restart it), then just ask.`);
  else if (ides.includes("claude-code")) lines.push(`Open ${ui.cyan("Claude Code")} in this folder (restart it if it is running), accept the folder-trust prompt, then just ask.`);
  if (ides.includes("codex")) lines.push(`Open ${ui.cyan("Codex")} in this folder and approve the project hooks when asked.`);
  const others = ides.filter(id => id !== "claude-code" && id !== "codex");
  if (others.length) lines.push(`Open ${others.map(id => IDE_LABELS[id] ?? id).join(", ")} in this folder; GraphWard's instructions are installed.`);
  const trusted = ides.filter(id => id === "github-copilot" || id === "gemini-cli" || id === "commandcode");
  if (trusted.length) lines.push(`Trust the folder when ${trusted.map(id => IDE_LABELS[id] ?? id).join(" or ")} asks; until then its tools and end-of-turn tests stay off.`);
  if (root && ides.includes("cline")) lines.push(...clineSetupStep(root));
  lines.push(ui.dim(`Check on it any time with ${"graphward status"}.`));
  return lines;
}

/** `graphward --full` or `--lightweight` where GraphWard is set up already: change the search, then update. */
async function runSwitchSearch(ui: Ui, options: FlowOptions, profile: Profile): Promise<number> {
  const { updateProviderConfig } = await import("../config/index.js");
  const { prepareProviders } = await import("../providers/index.js");
  await updateProviderConfig(options.root, { policy: profile === "full" ? "auto" : "native" });
  if (profile === "full") {
    const { statuses } = await ui.step("Setting up the semantic search", update => prepareProviders(options.root, {
      installMissing: true, offline: options.offline,
      onProgress: message => { const phase = friendlyPhase(message); if (phase) update(phase); },
    }), result => result.statuses.every(status => status.health === "healthy") ? "Semantic search is installed" : "Semantic search is not complete");
    const missing = statuses.filter(status => status.health !== "healthy");
    if (missing.length) ui.note(missing.map(status => searchProblem(ui, status.displayName, status, "graphward providers install")));
  } else ui.note(["Search: built-in only."]);
  return await runUpdate(ui, options, { framed: true });
}

export async function runUpdate(ui: Ui, options: FlowOptions & { force?: boolean }, display: { framed?: boolean } = {}): Promise<number> {
  if (!display.framed) ui.intro(`GraphWard ${options.version}`, displayPath(options.root));
  if (!isInstalled(options.root)) { ui.outro([`GraphWard is not set up here yet. Run ${ui.cyan("graphward")}.`]); return 1; }
  const { migrateGwConfig, GATE_REMOVED_NOTE, unsetRecommendedHookSettings, chooseRecommendedHookSettings } = await import("../config/index.js");
  const { update } = await import("../installer/index.js");
  let gateRemoved = false;
  const installed = await ui.step("Updating the agent integration", async () => {
    gateRemoved = (await migrateGwConfig(options.root)).gateRemoved === true;
    return update(options.root, { packageVersion: options.version, force: options.force });
  }, op => `Agent integration up to date${op.changed ? ` (${op.changed} file(s) refreshed)` : ""}`);
  if (gateRemoved) ui.note([GATE_REMOVED_NOTE]);
  // Settings added since this project was set up change how checks and approvals work, so they
  // are offered, never switched on silently.
  let unset = await unsetRecommendedHookSettings(options.root);
  if (unset.length && ui.interactive && !options.yes) {
    ui.note(["New recommended settings:", ...unset.map(setting => `  ${ui.cyan(setting.key)}  ${ui.dim(setting.summary)}`)]);
    await chooseRecommendedHookSettings(options.root, await ui.confirm("Turn them on?", true));
    unset = [];
  }
  const { syncEngineeringKnowledge } = await import("../orchestrators/change.js");
  const sync = await ui.step("Refreshing the code graph and knowledge checks", () => syncEngineeringKnowledge(options.root), () => "Code graph and knowledge checks refreshed");
  ui.note([ui.dim(`${(await graphModules(options.root)).toLocaleString()} source files mapped · ${sync.claims.verified}/${sync.claims.total} facts verified`)]);
  const suggestions = unset.length ? [`${ui.yellow("▲")} Recommended settings not chosen yet: ${unset.map(setting => setting.key).join(", ")}. Run ${ui.cyan("graphward update")} in a terminal to turn them on or off.`] : [];
  const issues = [
    ...(installed.conflicts ? [`${installed.conflicts} file(s) you edited were left as they are; ${ui.cyan("graphward update --force")} replaces them.`] : []),
    ...(sync.knowledge.drift + sync.evidence.stale ? [outdatedReferences(sync.knowledge, sync.evidence)] : []),
  ];
  // A search tool that is installed but failed again is not "up to date".
  const building = "background" in sync.cce && sync.cce.background === true;
  const problems = sync.providers.statuses.filter(status => status.health === "healthy" && !(status.name === "cce" ? sync.cce.ok || building : sync.graphify.ok))
    .map(status => searchProblem(ui, status.displayName, status.name === "cce" ? sync.cce : sync.graphify));
  if (building) ui.note([ui.dim("The semantic index is still being built in the background; built-in search is used until it is ready.")]);
  const changed = [...new Set([sync.graphify, sync.cce].flatMap(result => (result as { changed?: string[] }).changed ?? []))];
  if (changed.length) ui.note([ui.dim(changedDuringUpdate(changed))]);
  // The summary line keeps the wording scripts already match ("Update complete", "N conflict(s)").
  const summary = `Update complete: ${installed.changed} file(s) refreshed, ${installed.conflicts} conflict(s).`;
  ui.outro([...suggestions, ...problems, ...issues.map(issue => `${ui.yellow("▲")} ${issue}`), issues.length + problems.length ? summary : `${summary} Everything is up to date.`]);
  return installed.conflicts ? 1 : 0;
}

export async function runStatus(ui: Ui, root: string, display: { framed?: boolean; version?: string } = {}): Promise<number> {
  if (!display.framed) ui.intro(`GraphWard${display.version ? ` ${display.version}` : ""}`, displayPath(root));
  if (!isInstalled(root)) { ui.outro([`Not set up here yet. Run ${ui.cyan("graphward")} to set it up.`]); return 1; }
  const { runHealth } = await import("../orchestrators/health.js");
  const health = await runHealth(root);
  for (const raw of health.text.split("\n")) {
    const text = raw.trimEnd();
    if (!text || /^GraphWard — health check|^Overall:/.test(text)) continue;
    if (text.startsWith("✓ ")) ui.result("ok", text.slice(2));
    else if (text.startsWith("✗ ")) ui.result("fail", text.slice(2));
    else ui.note([ui.dim(text.trim())]);
  }
  const languages = await projectLanguages(root);
  const limits = languageLimits(languages).map(limit => `Languages: ${limit}`);
  const { requiredCheckCommands } = await import("../verify/index.js");
  if (languages.length && !(await requiredCheckCommands(root)).length) limits.push("Tests: no test command found. Name yours in hooks.verifyCommands in .graphward/gw.config.json");
  if (limits.length) ui.note(limits);
  const limited = mostlyLimited(languages);
  const versionDrift = /differs from canonical/.test(health.text);
  // A stale index is normal after an edit; a tool that is missing or broken is not "all good".
  type Tools = { policy?: string; statuses?: Array<{ name: string; displayName: string; health: string }>; projectRuns?: Array<{ name: string; health: string }> };
  const tools = (health.json as { providers?: Tools }).providers;
  const building = await (await import("../providers/cce.js")).activeCceBackgroundJob(root);
  const missing = tools?.policy === "native" ? [] : (tools?.statuses ?? []).filter(status => status.health !== "disabled" && !(building && status.name === "cce")
    && (status.health !== "healthy" || (tools?.projectRuns ?? []).some(run => run.name === status.name && (run.health === "missing" || run.health === "invalid"))));
  const retry = missing.some(status => status.health !== "healthy") ? "graphward providers install" : "graphward update";
  const healthy = missing.length
    ? `${ui.green("Working")} with built-in search. Not ready: ${missing.map(status => status.displayName).join(", ")}; ${ui.cyan(retry)} sets ${missing.length === 1 ? "it" : "them"} up.`
    : building ? `${ui.green("Working")}. The semantic index is still being built in the background; built-in search is used until it is ready.` : limited.length ? `${ui.green("Working")}, with limited support for ${limited.join(", ")}.` : ui.green("All good.");
  ui.outro([health.ok ? healthy : versionDrift ? `Needs attention: run ${ui.cyan("graphward update")}.` : `Needs attention: see the ${ui.red("✖")} lines above; ${ui.cyan("graphward update")} fixes most of them.`]);
  return health.ok ? 0 : 1;
}

async function runUninstall(ui: Ui, options: FlowOptions): Promise<number> {
  if (!await ui.confirm("Remove GraphWard from this project? Your own files are kept.", false)) { ui.outro(["Nothing changed."]); return 0; }
  const { uninstall } = await import("../installer/index.js");
  const result = await ui.step("Removing GraphWard", () => uninstall(options.root, { packageVersion: options.version }), () => "GraphWard removed");
  ui.outro(result.conflicts ? [`${ui.yellow("▲")} ${result.conflicts} file(s) you edited were kept.`] : ["Done."]);
  return result.conflicts ? 1 : 0;
}

const plural = (count: number, word: string) => `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

/** Internal progress messages as phases a user understands; undefined keeps the current one. */
export function friendlyPhase(message: string): string | undefined {
  if (/\b(?:disabled|unavailable)\b/i.test(message)) return undefined;
  if (/download|installing|install(?:ed)? (?:graphify|cce|code context)|uv tool/i.test(message) && /graphify|cce|code context|provider|uv/i.test(message)) return "downloading search tools (one time)";
  if (/adapter|migrat|configuration/i.test(message)) return "installing the agent integration";
  if (/graphify|structural/i.test(message)) return "analysing code structure";
  if (/graph built|canonical graphward graph/i.test(message)) return "building the code graph";
  if (/cce|code context engine|retrieval|index/i.test(message)) return "indexing code for search (can take a few minutes)";
  if (/claim/i.test(message)) return "checking facts about the code";
  if (/knowledge|citation|evidence|brief/i.test(message)) return "writing the project knowledge base";
  return undefined;
}

async function graphModules(root: string): Promise<number> {
  const { loadExistingGraph } = await import("../graph/index.js");
  const graph = await loadExistingGraph(path.join(root, ".graphward", "graph", "dependency-graph.json"));
  return graph ? graph.nodes.filter(node => node.kind === "module" && node.path).length : 0;
}

function displayPath(root: string): string {
  const home = process.env.HOME;
  return home && (root === home || root.startsWith(`${home}${path.sep}`)) ? `~${root.slice(home.length)}` : root;
}
