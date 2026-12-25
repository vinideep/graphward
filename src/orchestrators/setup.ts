import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { clineSetupStep } from "../adapters/cline-setup.js";
import { install, update } from "../installer/index.js";
import { buildGraph } from "../graph/index.js";
import { generateBrief } from "../brief/index.js";
import type { IdeId, OperationResult } from "../types.js";

// ---------------------------------------------------------------------------
// `setup` — one command that stands a project up (or brings it current). It
// detects the IDE(s) from what's already on disk, installs/updates the adapters,
// builds the real graph, seeds git-derived signals + the orientation brief, and
// snapshots evidence hashes if a knowledge base exists. Idempotent: run it again
// any time to refresh everything. Absorbs install/create/update/map/
// git-analysis/user-profile/evidence-record so users don't chain commands.
// ---------------------------------------------------------------------------

// Map on-disk marker directories/files to IDE adapter ids.
const IDE_MARKERS: Array<{ marker: string; ide: IdeId }> = [
  { marker: ".claude", ide: "claude-code" },
  { marker: ".cursor", ide: "cursor" },
  { marker: ".github/copilot-instructions.md", ide: "github-copilot" },
  { marker: ".github/prompts", ide: "github-copilot" },
  { marker: ".gemini", ide: "gemini-cli" },
  { marker: ".commandcode", ide: "commandcode" },
  { marker: ".agent", ide: "antigravity" },
  // Current Antigravity Desktop and CLI customizations both use this
  // workspace path; explicit --ide antigravity-cli remains available when
  // the CLI-specific adapter is required.
  { marker: ".agents/agents", ide: "antigravity" },
];

// Global config directories installed by the IDEs themselves. A fresh project
// has no project markers yet (e.g. `.claude` appears only after Claude Code has
// written settings or commands there), so project-level detection alone would
// silently fall back to the generic adapter and install no slash commands.
// These user-level markers identify which IDE(s) the developer actually runs.
// `.agents` is deliberately excluded: it doubles as a shared skill directory
// for other tools, so its presence does not imply Antigravity.
const GLOBAL_MARKERS: Array<{ marker: string; ide: IdeId }> = [
  { marker: ".claude", ide: "claude-code" },
  { marker: ".cursor", ide: "cursor" },
  { marker: ".codex", ide: "codex" },
  { marker: ".gemini", ide: "gemini-cli" },
  { marker: ".commandcode", ide: "commandcode" },
  { marker: ".copilot", ide: "github-copilot" },
];

export function detectProjectIdes(root: string): IdeId[] {
  const found = new Set<IdeId>();
  for (const { marker, ide } of IDE_MARKERS) {
    if (existsSync(path.join(root, marker))) found.add(ide);
  }
  return [...found];
}

export function detectGlobalIdes(home: string = homedir()): IdeId[] {
  const found = new Set<IdeId>();
  for (const { marker, ide } of GLOBAL_MARKERS) {
    if (existsSync(path.join(home, marker))) found.add(ide);
  }
  return [...found];
}

/**
 * Union of project-level and user-level IDE signals.
 *
 * The union — rather than "project markers win, globals only as a fallback" —
 * is deliberate. GraphWard's own installs create project markers (`.agents/`,
 * `.codex/`, `.commandcode/`), so a project installed for one IDE would
 * permanently mask every other IDE the developer actually runs. That is the
 * exact failure this has to avoid: a project with `.agents/` alongside a
 * developer who works in Claude Code must still get the claude-code adapter,
 * otherwise `/graphward` never appears in their session.
 *
 * Explicit `--ide` remains the precise override when the union is too broad.
 */
export function detectAllIdes(root: string, home: string = homedir()): IdeId[] {
  return [...new Set([...detectProjectIdes(root), ...detectGlobalIdes(home)])];
}

export function detectIdes(root: string, home: string = homedir()): IdeId[] {
  return detectAllIdes(root, home);
}

export interface SetupResult {
  ides: IdeId[];
  installOp: OperationResult;
  wasUpdate: boolean;
  /** An old installer's approval gate was switched off (see migrateGwConfig). */
  gateRemoved?: boolean;
  graph?: { nodeCount: number; edgeCount: number; fileCount: number };
  briefPath?: string;
  gitAnalyzed: boolean;
  evidenceRecorded: boolean;
  logs: string[];
}

export interface SetupOptions {
  ides?: IdeId[]; // explicit override; else auto-detect (fallback generic)
  packageVersion: string;
  dryRun?: boolean;
  force?: boolean;
  promptOverwrite?: (filePath: string) => Promise<boolean>;
  /** Initialization orchestrator installs adapters first, then builds once after providers. */
  deferIntelligenceBuild?: boolean;
}

export async function runSetup(root: string, options: SetupOptions): Promise<SetupResult> {
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);

  // 1. Resolve IDEs: explicit → provided; else detect; else generic.
  const alreadyInstalled = existsSync(path.join(root, ".graphward", "install-manifest.json"));
  let ides = options.ides && options.ides.length > 0 ? options.ides : detectIdes(root);
  if (ides.length === 0) {
    ides = ["generic"];
    log("No IDE markers detected — installed the generic adapter (re-run with a specific IDE any time).");
  } else {
    log(`IDE adapter(s): ${ides.join(", ")}${options.ides?.length ? "" : " (auto-detected)"}`);
  }

  // 2. Install or update the adapters.
  let installOp: OperationResult;
  let wasUpdate = false;
  let gateRemoved = false;
  if (!options.dryRun) {
    const { migrateGwConfig, GATE_REMOVED_NOTE } = await import("../config/index.js");
    const migration = await migrateGwConfig(root);
    if (migration.changed) log(`Migrated configuration to schema ${migration.config.schemaVersion}.`);
    if (migration.gateRemoved) { gateRemoved = true; log(GATE_REMOVED_NOTE); }
  }
  if (alreadyInstalled) {
    const { readManifest } = await import("../manifest/index.js");
    const existing = await readManifest(root);
    ides = [...new Set([...(existing?.adapters ?? []), ...ides])];
    installOp = await install(root, ides, { dryRun: options.dryRun, force: options.force, packageVersion: options.packageVersion, promptOverwrite: options.promptOverwrite });
    wasUpdate = true;
    log(`Updated adapters: ${installOp.changed} changed, ${installOp.conflicts} conflict(s).`);
  } else {
    installOp = await install(root, ides, { dryRun: options.dryRun, force: options.force, packageVersion: options.packageVersion, promptOverwrite: options.promptOverwrite });
    log(`Installed adapters: ${installOp.changed} changed, ${installOp.conflicts} conflict(s).`);
  }
  // Every agent gets the recommended configuration (lean instructions, no task gate, Stop-run
  // affected tests), including adapters that do not seed one themselves (generic, Copilot, Gemini).
  if (!options.dryRun) {
    const configPath = path.join(root, ".graphward", "gw.config.json");
    if (!existsSync(configPath)) {
      const { defaultConfigFile } = await import("../hooks/index.js");
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, defaultConfigFile(), "utf8");
      log("Wrote the recommended GraphWard configuration.");
    }
  }

  const result: SetupResult = { ides, installOp, wasUpdate, ...(gateRemoved ? { gateRemoved } : {}), gitAnalyzed: false, evidenceRecorded: false, logs };
  if (options.dryRun || options.deferIntelligenceBuild) return result;

  // 3. Prepare providers and refresh structural extraction (Graphify/CCE) if enabled.
  let graphifyOk = false;
  try {
    const { prepareProviders, runGraphifyExtraction, runCceIndex } = await import("../providers/index.js");
    const providers = await prepareProviders(root, { installMissing: false });
    const graphifyStatus = providers.statuses.find((s) => s.name === "graphify");
    if (graphifyStatus?.health === "healthy") {
      const graphify = await runGraphifyExtraction(root, {});
      graphifyOk = graphify.ok;
      if (graphify.ok) log("Graphify structural extraction refreshed.");
    }
    const cceStatus = providers.statuses.find((s) => s.name === "cce");
    if (cceStatus?.health === "healthy") {
      const cce = await runCceIndex(root, {});
      if (cce.ok) log("CCE retrieval index refreshed.");
    }
  } catch {
    // Provider preparation is best-effort during setup
  }

  // 4. Build the real dependency + call graph (also regenerates the brief).
  try {
    const g = await buildGraph(root, { providerEvidence: graphifyOk, scipIndexers: true });
    result.graph = { nodeCount: g.nodeCount, edgeCount: g.edgeCount, fileCount: g.fileCount };
    log(`Graph built: ${g.nodeCount} nodes, ${g.edgeCount} edges (${g.fileCount} files).`);
  } catch (e) {
    log(`Graph build skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  // 4. Git-derived risk signals (best-effort; no-op outside a git repo).
  try {
    const { runGitAnalysis } = await import("../git-analysis/index.js");
    await runGitAnalysis(root, 90);
    result.gitAnalyzed = true;
    log("Git analysis written (hotspots, ownership, coupling).");
  } catch { /* not a git repo or no history — fine */ }

  // 5. Orientation brief (ensure it exists even if graph build above failed).
  try {
    const brief = await generateBrief(root);
    result.briefPath = brief.path;
    log(`Repo brief: ${brief.path}`);
  } catch { /* best-effort */ }

  // 6. Snapshot evidence hashes if a knowledge base already exists.
  if (existsSync(path.join(root, ".graphward", "knowledge-base")) &&
      !existsSync(path.join(root, ".graphward", "knowledge-base", ".evidence-hashes.json"))) {
    try {
      const { recordEvidenceHashes } = await import("../evidence/index.js");
      const snap = await recordEvidenceHashes(root);
      result.evidenceRecorded = true;
      log(`Evidence hashes recorded (${snap.hashes.length} citation(s)).`);
    } catch { /* best-effort */ }
  }

  return result;
}

// Registration hint shown after setup so the user can wire the MCP server.
export function mcpRegistrationHint(root: string, ides: IdeId[]): string {
  const lines = ["", "Next steps:"];
  if (ides.includes("claude-code")) lines.push(`  • Register the MCP server:  claude mcp add graphward -- gw-mcp ${root}`);
  // Every other host gets the connection from a project file the installer wrote.
  if (ides.includes("cline")) lines.push(...clineSetupStep(root).map((line, index) => index ? `      ${line}` : `  • ${line}`));
  if (ides.includes("generic")) lines.push(`  • Connect the MCP server in your agent:  gw-mcp ${root}`);
  lines.push("  • In your IDE, run: /initialize-graphward");
  if (ides.includes("claude-code")) {
    lines.push("  • Claude Code: restart it so it loads the new .claude/ commands, accept the folder-trust prompt (required for hooks and MCP approval), then type /graphward.");
  }
  lines.push(`  • Ask the codebase anything:  graphward ask "who calls <fn>"`);
  return lines.join("\n") + "\n";
}
