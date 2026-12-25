import { mkdir, readFile, writeFile } from "node:fs/promises";
import { replaceFile } from "../process/replace-file.js";
import path from "node:path";

export const GW_CONFIG_PATH = ".graphward/gw.config.json";
export const LEGACY_CONFIG_PATH = ".graphward/config.json";
/** 3: the approval gate that older installers switched on is switched off once (see migrateGwConfig). */
export const GW_CONFIG_SCHEMA_VERSION = 3;

export type ProviderPolicy = "auto" | "full" | "native";
export type WorkflowMode = "strict" | "concise";

export interface ProjectFilesConfig {
  roots?: string[];
  include?: string[];
  exclude?: string[];
}

export interface ProvidersConfig {
  policy?: ProviderPolicy;
  offline?: boolean;
  requireProviders?: boolean;
  exposeRawMcp?: boolean;
}

export interface GwConfig {
  schemaVersion: number;
  workflow: { mode: WorkflowMode; [key: string]: unknown };
  hooks?: Record<string, unknown>;
  tokenBudgets: Record<string, number>;
  projectFiles: ProjectFilesConfig;
  providers: ProvidersConfig;
  negativeConstraintTTLDays?: number;
  clarityThreshold?: number;
  [key: string]: unknown;
}

export type EiConfig = GwConfig;

const DEFAULT_CONFIG: GwConfig = {
  schemaVersion: GW_CONFIG_SCHEMA_VERSION,
  workflow: { mode: "strict" },
  hooks: {},
  tokenBudgets: {},
  projectFiles: {},
  providers: {
    policy: "auto",
    offline: false,
    requireProviders: false,
    exposeRawMcp: false,
  },
};

async function readJson(location: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(location, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a JSON object.");
    return parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Invalid or unreadable GraphWard configuration at ${location}; original bytes preserved. ${error instanceof Error ? error.message : String(error)}`);
  }
}

function numbers(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0),
  );
}

function strings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result = [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))];
  return result.length > 0 ? result : undefined;
}

/**
 * True for a project whose approval gate was written by GraphWard's own installer: 1.3.6 to 1.4.3
 * wrote "auto-low-risk", before schema 3. "confirm" and "auto" were only ever set by hand, and stay.
 * Such a config keeps its old schema version through every other write, so the
 * next `graphward update` still sees it.
 */
function hasRetiredGate(raw: Record<string, unknown>): boolean {
  if (typeof raw.schemaVersion === "number" && raw.schemaVersion >= 3) return false;
  const gate = raw.hooks && typeof raw.hooks === "object" && !Array.isArray(raw.hooks) ? (raw.hooks as Record<string, unknown>).taskGate : undefined;
  return gate === "auto-low-risk";
}

/** What the user reads when `migrateGwConfig` switched the old gate off. */
export const GATE_REMOVED_NOTE = `The approval gate an earlier GraphWard version set up here is now off; your agent's own permissions decide what it may edit. To keep it, set "taskGate" under "hooks" in ${GW_CONFIG_PATH} again.`;

function normalizeConfig(raw: Record<string, unknown>, legacy: Record<string, unknown> = {}): EiConfig {
  const workflow = raw.workflow && typeof raw.workflow === "object" && !Array.isArray(raw.workflow)
    ? raw.workflow as Record<string, unknown> : {};
  const projectFiles = raw.projectFiles && typeof raw.projectFiles === "object" && !Array.isArray(raw.projectFiles)
    ? raw.projectFiles as Record<string, unknown>
    : {};
  const providers = raw.providers && typeof raw.providers === "object" && !Array.isArray(raw.providers)
    ? raw.providers as Record<string, unknown>
    : {};
  const rawPolicy = providers.policy;
  const policy: ProviderPolicy = rawPolicy === "full" || rawPolicy === "native" ? rawPolicy : "auto";
  // Provider installation is optional by default for every policy. `full`
  // selects the provider-backed path; `--require-providers` is the explicit
  // opt-in that turns a missing/unhealthy provider into a hard failure.
  const requireProviders = providers.requireProviders === true;
  return {
    ...raw,
    schemaVersion: hasRetiredGate(raw) ? 2 : GW_CONFIG_SCHEMA_VERSION,
    workflow: { ...workflow, mode: workflow.mode === "concise" ? "concise" : "strict" },
    hooks: {
      ...(raw.hooks && typeof raw.hooks === "object" && !Array.isArray(raw.hooks) ? raw.hooks as Record<string, unknown> : {}),
      unavailableValidationPolicy: (raw.hooks as Record<string, unknown> | undefined)?.unavailableValidationPolicy === "allow-explicit" ? "allow-explicit" : "block",
    },
    tokenBudgets: {
      ...numbers(legacy.tokenBudgets),
      ...numbers(raw.tokenBudgets),
    },
    projectFiles: {
      roots: strings(projectFiles.roots),
      include: strings(projectFiles.include),
      exclude: strings(projectFiles.exclude),
    },
    providers: {
      policy,
      offline: providers.offline === true,
      requireProviders,
      exposeRawMcp: providers.exposeRawMcp === true,
    },
  };
}

export async function loadGwConfig(root: string): Promise<GwConfig> {
  const [raw, legacy] = await Promise.all([
    readJson(path.join(root, GW_CONFIG_PATH)),
    readJson(path.join(root, LEGACY_CONFIG_PATH)),
  ]);
  return normalizeConfig(raw ?? DEFAULT_CONFIG, legacy);
}
export const loadEiConfig = loadGwConfig;

export function defaultGwConfig(overrides: Record<string, unknown> = {}): GwConfig {
  return normalizeConfig({ ...DEFAULT_CONFIG, ...overrides });
}
export const defaultEiConfig = defaultGwConfig;

/**
 * Consolidate the legacy token-budget file into gw.config.json. The write is
 * atomic and unknown user keys are preserved. The legacy file is deliberately
 * not deleted: removing user-owned configuration needs an explicit cleanup.
 */
export async function migrateGwConfig(root: string): Promise<{ changed: boolean; path: string; config: GwConfig; gateRemoved?: boolean }> {
  const configPath = path.join(root, GW_CONFIG_PATH);
  const [raw, legacy] = await Promise.all([readJson(configPath), readJson(path.join(root, LEGACY_CONFIG_PATH))]);
  const gateRemoved = !!raw && hasRetiredGate(raw);
  const config = normalizeConfig(gateRemoved ? { ...raw, schemaVersion: GW_CONFIG_SCHEMA_VERSION, hooks: { ...raw.hooks as Record<string, unknown>, taskGate: "off" } } : raw ?? DEFAULT_CONFIG, legacy);
  // Nothing to migrate: leave the file to the installer, which seeds the recommended defaults
  // (lean instructions, no task gate, Stop-run affected tests). Writing the bare default here ran
  // before the installer, so its seed saw an existing file and every new install came up strict.
  if (!raw && !legacy) return { changed: false, path: GW_CONFIG_PATH, config };
  const current = raw ? `${JSON.stringify(raw, null, 2)}\n` : undefined;
  const desired = `${JSON.stringify(config, null, 2)}\n`;
  if (current === desired) return { changed: false, path: GW_CONFIG_PATH, config };
  await mkdir(path.dirname(configPath), { recursive: true });
  const temporary = `${configPath}.tmp-${process.pid}`;
  await writeFile(temporary, desired, "utf8");
  await replaceFile(temporary, configPath);
  return { changed: true, path: GW_CONFIG_PATH, config, ...(gateRemoved ? { gateRemoved } : {}) };
}
export const migrateEiConfig = migrateGwConfig;

/**
 * Hook settings new installs get that an older project may never have chosen. `off` spells out
 * the behaviour an unset key already has, so declining is remembered without changing anything.
 */
export const RECOMMENDED_HOOK_SETTINGS: ReadonlyArray<{ key: string; on: string; off: string; summary: string }> = [
  { key: "verifyScope", on: "affected", off: "full", summary: "verify only the tests your change affects (CI or --full runs everything)" },
  { key: "stopVerify", on: "auto", off: "instruct", summary: "GraphWard runs those tests itself when the agent finishes" },
  { key: "promptContext", on: "auto", off: "off", summary: "point the agent at the relevant code for each request" },
  { key: "promptTriage", on: "auto", off: "off", summary: "ask, act or confirm depending on how clear the request is" },
];

/** Recommended hook settings this project has never set either way. */
export async function unsetRecommendedHookSettings(root: string): Promise<typeof RECOMMENDED_HOOK_SETTINGS[number][]> {
  const hooks = (await loadGwConfig(root)).hooks ?? {};
  return RECOMMENDED_HOOK_SETTINGS.filter(setting => hooks[setting.key] === undefined);
}

/** Records the user's answer for settings that are still unset; never changes one already chosen. */
export async function chooseRecommendedHookSettings(root: string, accept: boolean): Promise<void> {
  const configPath = path.join(root, GW_CONFIG_PATH);
  const config = await loadGwConfig(root);
  const hooks: Record<string, unknown> = { ...(config.hooks ?? {}) };
  for (const setting of RECOMMENDED_HOOK_SETTINGS) if (hooks[setting.key] === undefined) hooks[setting.key] = accept ? setting.on : setting.off;
  const temporary = `${configPath}.tmp-${process.pid}`;
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(temporary, `${JSON.stringify({ ...config, hooks }, null, 2)}\n`, "utf8");
  await replaceFile(temporary, configPath);
}

export async function setProviderExpertMode(root: string, enabled: boolean): Promise<GwConfig> {
  return updateProviderConfig(root, { exposeRawMcp: enabled });
}

export async function updateProviderConfig(root: string, patch: Partial<ProvidersConfig>): Promise<GwConfig> {
  const config = await loadGwConfig(root);
  const updated: GwConfig = { ...config, providers: { ...config.providers, ...patch } };
  await saveConfig(root, updated);
  return updated;
}

/** `"claudeCode": "plugin"`: the plugin brings the hooks, skills and MCP server, so the project gets no copy. */
export async function useClaudePlugin(root: string, defaults: string): Promise<void> {
  const config = await readJson(path.join(root, GW_CONFIG_PATH)) ?? JSON.parse(defaults) as Record<string, unknown>;
  if (config.claudeCode !== "plugin") await saveConfig(root, { ...config, claudeCode: "plugin" });
}

async function saveConfig(root: string, config: object): Promise<void> {
  const configPath = path.join(root, GW_CONFIG_PATH);
  const temporary = `${configPath}.tmp-${process.pid}`;
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await replaceFile(temporary, configPath);
}
