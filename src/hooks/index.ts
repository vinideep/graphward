/**
 * Hook engine — turns the prose "safety gates" and "environmental backpressure"
 * promises into enforced, deterministic behaviour driven by the host IDE's
 * lifecycle hooks (Claude Code today; the payload is host-agnostic).
 *
 * Four events, each mapped to one deterministic decision:
 *   session-start  → inject a compact freshness/drift summary into the session
 *   pre-tool-use   → warn (or, opt-in, deny) edits when intelligence is stale
 *   post-tool-use  → silently record changed source files + validation commands
 *   stop           → (opt-in) block "done" when code changed but nothing verified it
 *
 * Design contract: managed mutation readiness errors fail closed. Unmanaged discovery remains available. Legacy freshness hooks are fail-safe. Any error, missing intelligence, or
 * managed mutation errors deny the operation. Host-specific coverage limits remain explicit.
 */

import { mkdir, readFile, readdir, writeFile, stat, lstat, rm } from "node:fs/promises";
import path from "node:path";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { readSharedFile, replaceFile } from "../process/replace-file.js";
import { recordEvent, type HookFacts } from "./activity.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolveRuntimeInvocation, quoteShellArgument } from "../runtime/invocation.js";
import { autoScopeForEdit, checkTaskReadiness, observeUserPrompt, observeNativeQuestionResponse } from "../aidlc/task-contract.js";
import { computeFreshness } from "../freshness/index.js";
import { defaultGwConfig, loadGwConfig } from "../config/index.js";
import { toCanonicalPath } from "../providers/workspace.js";
import { execFile, spawn } from "node:child_process";
import { hostEnv } from "../process/host-env.js";
import { backgroundCwd, backgroundEnv } from "../process/background.js";
import { typedPrompt } from "./machine-messages.js";
import { acquireLock, withLock } from "../manifest/lock.js";
import type ts from "typescript";
import { createRequire } from "node:module";

export type HookEvent = "session-start" | "user-prompt-submit" | "pre-tool-use" | "post-tool-use" | "stop" | "subagent-start";

export const HOOK_EVENTS: readonly HookEvent[] = [
  "session-start",
  "user-prompt-submit",
  "pre-tool-use",
  "post-tool-use",
  "stop",
  "subagent-start",
];

export function isHookEvent(value: string): value is HookEvent {
  return (HOOK_EVENTS as readonly string[]).includes(value);
}

/** Subset of the Claude Code hook stdin payload we rely on. Extra keys are ignored. */
export interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { file_path?: string; command?: string; [k: string]: unknown };
  tool_response?: { success?: boolean; [k: string]: unknown };
  stop_hook_active?: boolean;
  transcript_path?: string;
  /** Set by runHook: what this call did, for the event log. Copies of the input share it. */
  facts?: HookFacts;
  [k: string]: unknown;
}

export interface HookResult {
  /** Process exit code. Always 0 for our hooks — decisions travel in stdout JSON. */
  exitCode: number;
  /** JSON to emit on stdout, or undefined to stay silent. */
  stdout?: string;
}

/** Hosts whose lifecycle-hook systems we can wire to. Everything else uses CI + MCP. */
export type HookHost = "claude-code" | "cursor" | "codex" | "antigravity" | "antigravity-cli" | "github-copilot" | "gemini-cli" | "commandcode";

export function isHookHost(value: string): value is HookHost {
  return ["claude-code", "cursor", "codex", "antigravity", "antigravity-cli", "github-copilot", "gemini-cli", "commandcode"].includes(value);
}

/**
 * Hosts wired at session start, for a request, after a tool call and at the end of a turn. Their edit and shell
 * tools under the names the handlers know; a tool that is not listed keeps its own name.
 */
const EDIT_AND_STOP_HOSTS: Partial<Record<HookHost, Record<string, string>>> = {
  "github-copilot": { edit: "Edit", create: "Write", bash: "Bash", powershell: "PowerShell" },
  "gemini-cli": { replace: "Edit", write_file: "Write", run_shell_command: "Bash" },
  commandcode: { edit_file: "Edit", write_file: "Write", shell_command: "Bash" },
};

// Handlers produce a host-NEUTRAL decision; it is formatted to each host's hook
// contract at the edge (formatDecision). This keeps one enforcement engine that
// serves any host with a hook API.
// "notice" allows the action and tells the user why, where the host can show it.
type DecisionKind = "allow" | "context" | "deny" | "block" | "notice";
interface HookDecision { kind: DecisionKind; message?: string; }

const ALLOW: HookDecision = { kind: "allow" };

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface HookConfig {
  requireTaskReadiness: boolean;
  freshnessThreshold: number;
  /** When true, PreToolUse denies edits while any intelligence doc scores < 50. */
  blockStaleEdits: boolean;
  /** When true, Stop blocks completion unless a passing record covers the changes. */
  requireValidationOnStop: boolean;
  /** Explicit verification commands; empty means auto-detect from the project. */
  verifyCommands: string[];
  /** Per-command timeout for `verify`, in ms; unset uses the built-in 15 minutes. */
  verifyTimeoutMs?: number;
  /**
   * "full" (the default when unset) runs every required check. "affected" (seeded for new
   * installs) replaces the test command with the graph-selected tests when they cover every
   * changed source file, and falls back to the full baseline otherwise. `gw verify --full` forces it.
   */
  verifyScope?: "full" | "affected";
  /** Command template for affected tests; `{files}` becomes the quoted test paths. Auto-detected for node --test, vitest and jest. */
  affectedTestCommand?: string;
  /** Runtime-import hops from a changed file to a test (default 2). */
  affectedTestDepth?: number;
  /**
   * Import hops the Stop hook tests before ending the turn (default 1: tests that import a changed
   * file; of more than eight, the ones that name what changed, at least one per changed file). The
   * rest of affectedTestDepth runs in a background `gw verify`; a failure there is reported at the
   * next prompt or Stop. Set it to affectedTestDepth to test everything at Stop.
   */
  stopTestDepth?: number;
  /**
   * "auto" (seeded for new installs): with verifyScope "affected", the Stop hook runs
   * the affected tests itself when no passing record covers the change, so agents never run or
   * poll the suite for GraphWard. "instruct" (the default when unset) only tells the agent to run it.
   */
  stopVerify?: "auto" | "instruct";
  /** Budget for in-hook verification, in ms (default 60 000; the rendered Stop timeout is 300 s). */
  stopVerifyTimeoutMs?: number;
  /**
   * With stopVerify "auto": when the affected tests cannot verify a change (timeout, unmapped files),
   * true blocks the turn and asks the agent to run `gw verify`; false (the default) only reports it.
   * Failing tests always block once.
   */
  stopBlockUnverified?: boolean;
  /**
   * "auto" (seeded for new installs): UserPromptSubmit adds a small CCE + graph context pack
   * (file:line pointers, tests, direct importers) to real requests. Unset/"off" adds nothing.
   */
  promptContext?: "auto" | "off";
  /** With stopVerify "auto": start Stop's affected tests in the background once edits go quiet. Default "auto". */
  earlyVerify?: "auto" | "off";
  /** After an edit: run the model-free audit rules and report findings on the changed lines. Default "auto". */
  editAudit?: "auto" | "off";
  /** After compaction (SessionStart, source "compact"): restore the task state from GraphWard's records. Default "auto". */
  compactState?: "auto" | "off";
  /** With promptContext "auto": give each sub-agent the context pack for its own task (SubagentStart). Default "auto". */
  subagentContext?: "auto" | "off";
  /** After an edit that removes a function or changes its parameters, list the callers not yet updated. Default "auto". */
  callerCheck?: "auto" | "off";
  /** Before the first edit of a source file in a session, name its importers and covering tests. Default "auto". */
  editContext?: "auto" | "off";
  /** Token budget for that pack (default 1 200). */
  promptContextTokens?: number;
  /** Time limit for building it, in ms (default 15 000); on timeout the prompt proceeds without it. */
  promptContextTimeoutMs?: number;
  /**
   * "auto" (seeded for new installs): UserPromptSubmit triages each request into answer / direct /
   * clarify / confirm and adds one short instruction for that lane (see src/aidlc/triage.ts).
   */
  promptTriage?: "auto" | "off";
  unavailableValidationPolicy?: "block" | "allow-explicit";
  /**
   * "confirm" (the default when unset) requires explicit approval of every task contract.
   * "auto-low-risk" lets a narrow fix/chore contract be confirmed by the user's own observed
   * prompt; other features and broad/sensitive scopes still need approval.
   * "auto" lets the user's own request confirm any contract whose questions are answered; only
   * sensitive or project-wide scopes still need approval.
   * "off" (the default when unset, and seeded for new installs) has no task gate at all.
   */
  taskGate?: "off" | "confirm" | "auto-low-risk" | "auto";
}

export const DEFAULT_HOOK_CONFIG: HookConfig = {
  requireTaskReadiness: true,
  freshnessThreshold: 60,
  blockStaleEdits: false,
  requireValidationOnStop: true,
  verifyCommands: [],
  unavailableValidationPolicy: "block",
};

const CONFIG_PATH = ".graphward/gw.config.json";

/** Whether a task gate applies. Unset or "off" means none (the default since 1.5). */
export const isGated = (config: Pick<HookConfig, "taskGate">): boolean =>
  config.taskGate === "confirm" || config.taskGate === "auto" || config.taskGate === "auto-low-risk";

export async function loadHookConfig(root: string): Promise<HookConfig> {
  try {
    const config = await loadGwConfig(root);
    return { ...DEFAULT_HOOK_CONFIG, ...(config.hooks ?? {}) } as HookConfig;
  } catch {
    return { ...DEFAULT_HOOK_CONFIG };
  }
}

function runtimeCommand(): string {
  const invocation = resolveRuntimeInvocation();
  return [invocation.command, ...invocation.args].map(value => quoteShellArgument(value)).join(' ');
}
/** Invoke the identified installed runtime without package-name resolution. */
export function hookCommand(event: HookEvent, host: HookHost = "claude-code"): string { return runtimeCommand() + ` hook ${event} --host ${host}`; }

/**
 * `.claude/settings.json` content wiring all four lifecycle hooks to the CLI
 * and auto-approving the graphward MCP server from the project `.mcp.json`.
 * Rendered as a whole managed file; if the user already owns settings.json the
 * installer preserves theirs and `doctor` surfaces this snippet to merge.
 */
export function claudeCodeHookSettings(): string {
  return JSON.stringify(
    {
      enabledMcpjsonServers: ["graphward"],
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: hookCommand("user-prompt-submit") }] }],
        SessionStart: [{ hooks: [{ type: "command", command: hookCommand("session-start") }] }],
        PreToolUse: [
          // Anchored: an unanchored regex matcher also fires on TodoWrite, BashOutput, etc.
          // A hook that cannot start (Node or the package moved) must not stop the agent: the command
          // holds absolute paths, and "block" would refuse every edit and shell command, repairs included.
          { matcher: "^(Edit|Write|NotebookEdit|MultiEdit|Bash|PowerShell|Task|Agent|AskUserQuestion|mcp__.*)$", hooks: [{ type: "command", command: hookCommand("pre-tool-use"), onFailure: "continue" }] },
        ],
        PostToolUse: [
          { matcher: "^(Edit|Write|NotebookEdit|MultiEdit|Bash|PowerShell|Task|Agent|AskUserQuestion|ExitPlanMode|mcp__.*)$", hooks: [{ type: "command", command: hookCommand("post-tool-use") }] },
        ],
        // A sub-agent starts without the prompt's context pack; this gives it one for its own task.
        SubagentStart: [{ hooks: [{ type: "command", command: hookCommand("subagent-start") }] }],
        // In-hook affected verification (hooks.stopVerify = "auto") needs more than the 60 s default.
        Stop: [{ hooks: [{ type: "command", command: hookCommand("stop"), timeout: STOP_HOOK_TIMEOUT_SECONDS }] }],
      },
    },
    null,
    2,
  ) + "\n";
}
/** Stop runs the affected tests itself on this host, with this configuration. */
const verifiesAtStop = (config: HookConfig, root: string, host: HookHost) => config.requireValidationOnStop && config.stopVerify === "auto" && config.verifyScope === "affected" && stopHasRoom(root, host);
/**
 * GraphWard 1.7 and older gave Codex's Stop hook 30 s and Cursor's no limit of its own. The host would
 * end the tests halfway there, so the agent is still told to verify until `graphward update` has run.
 */
function stopHasRoom(root: string, host: HookHost): boolean {
  const file = host === "codex" ? ".codex/hooks.json" : host === "cursor" ? ".cursor/hooks.json" : undefined;
  if (!file) return true;
  try {
    const hooks = JSON.parse(readFileSync(path.join(root, file), "utf8")).hooks;
    return JSON.stringify(hooks.Stop ?? hooks.stop).includes(`"timeout":${STOP_HOOK_TIMEOUT_SECONDS}`);
  } catch { return false; }
}
/** Rendered Stop hook timeout on every host; the in-hook verification budget stays below it. */
export const STOP_HOOK_TIMEOUT_SECONDS = 300;
const DEFAULT_STOP_VERIFY_MS = 60_000;
/** Hosts cap a foreground command near 10 minutes; leave room for hashing and start-up. */
const FOREGROUND_LIMIT_MS = 9 * 60_000;

/**
 * `.cursor/hooks.json` wiring the same enforcement to Cursor's agent-hooks system.
 * Cursor uses granular events — `afterFileEdit` / `afterShellExecution` stand in
 * for Claude's single PostToolUse — so both route to our `post-tool-use` handler,
 * which distinguishes them via the normalized tool name. `--host cursor` tells the
 * CLI to translate Cursor's input/output contract.
 */
export function cursorHookSettings(): string {
  const cmd = (event: HookEvent) => ({ command: hookCommand(event, "cursor") });
  return JSON.stringify(
    {
      version: 1,
      hooks: {
        sessionStart: [cmd("session-start")],
        beforeSubmitPrompt: [{ ...cmd("user-prompt-submit"), timeout: 30 }],
        preToolUse: [cmd("pre-tool-use")],
        // Not afterFileEdit: only postToolUse can answer with a note for the agent.
        postToolUse: [{ ...cmd("post-tool-use"), matcher: "Write" }],
        afterShellExecution: [cmd("post-tool-use")],
        stop: [{ ...cmd("stop"), timeout: STOP_HOOK_TIMEOUT_SECONDS }],
      },
    },
    null,
    2,
  ) + "\n";
}

export function codexHookSettings(): string {
  const handler = (event: HookEvent, timeout = 30) => ({ type: "command", command: hookCommand(event, "codex"), timeout });
  return JSON.stringify({ hooks: { SessionStart: [{ hooks: [handler("session-start")] }], UserPromptSubmit: [{ hooks: [handler("user-prompt-submit")] }], PreToolUse: [{ matcher: ".*", hooks: [handler("pre-tool-use")] }], PostToolUse: [{ matcher: ".*", hooks: [handler("post-tool-use")] }], Stop: [{ hooks: [handler("stop", STOP_HOOK_TIMEOUT_SECONDS)] }] } }, null, 2) + "\n";
}
export function antigravityHookSettings(host: "antigravity" | "antigravity-cli"): string {
  // Shared IDE/CLI directory must emit identical configuration when co-installed.
  const handler = (event: HookEvent, timeout = 30) => ({ type: "command", command: hookCommand(event, "antigravity"), timeout });
  // PreInvocation runs before every model call: it brings the note for a new prompt and never touches
  // session state, which only SessionStart resets.
  // Stop gets the Claude Code limit: it runs the affected tests itself (hooks.stopVerify = "auto").
  return JSON.stringify({ graphward: { enabled: true, SessionStart: [handler("session-start")], PreInvocation: [handler("user-prompt-submit")], PreToolUse: [{ matcher: ".*", hooks: [handler("pre-tool-use")] }], PostToolUse: [{ matcher: ".*", hooks: [handler("post-tool-use")] }], Stop: [handler("stop", STOP_HOOK_TIMEOUT_SECONDS)] } }, null, 2) + "\n";
}

const powershellQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
/** The same command for PowerShell, which needs `&` to run a quoted path and hands stdin over as `$input`. */
function powershellHookCommand(event: HookEvent, host: HookHost): string {
  const invocation = resolveRuntimeInvocation();
  const quoted = [invocation.command, ...invocation.args].map(powershellQuote).join(" ");
  return `$input | & ${quoted} hook ${event} --host ${host}`;
}

/**
 * `.github/hooks/graphward.json` for GitHub Copilot (CLI and VS Code). Copilot's cloud agent runs
 * the same file in its own sandbox, where this machine's paths do not exist: there each command
 * does nothing. Camel-case event names select the payload `normalizeInput` reads.
 */
export function copilotHookSettings(): string {
  const { command, entrypoint } = resolveRuntimeInvocation();
  const handler = (event: HookEvent, timeoutSec = 30) => ({
    type: "command",
    bash: `if [ -x ${quoteShellArgument(command, "linux")} ] && [ -f ${quoteShellArgument(entrypoint, "linux")} ]; then ${quoteShellArgument(command, "linux")} ${quoteShellArgument(entrypoint, "linux")} hook ${event} --host github-copilot; fi`,
    powershell: `if (Test-Path -LiteralPath ${powershellQuote(entrypoint)}) { ${powershellHookCommand(event, "github-copilot")} }`,
    timeoutSec,
  });
  return JSON.stringify({ version: 1, hooks: { sessionStart: [handler("session-start")], userPromptSubmitted: [handler("user-prompt-submit")], postToolUse: [handler("post-tool-use")], agentStop: [handler("stop", STOP_HOOK_TIMEOUT_SECONDS)] } }, null, 2) + "\n";
}

/** The `hooks` part of `.gemini/settings.json`. Gemini CLI counts timeouts in milliseconds and uses PowerShell on Windows. */
export function geminiHookSettings(platform: NodeJS.Platform = process.platform): string {
  const handler = (event: HookEvent, seconds = 30) => ({ type: "command", name: `graphward-${event}`, command: platform === "win32" ? powershellHookCommand(event, "gemini-cli") : hookCommand(event, "gemini-cli"), timeout: seconds * 1000 });
  return JSON.stringify({ hooks: { SessionStart: [{ hooks: [handler("session-start")] }], BeforeAgent: [{ hooks: [handler("user-prompt-submit")] }], AfterTool: [{ matcher: "write_file|replace", hooks: [handler("post-tool-use")] }], AfterAgent: [{ hooks: [handler("stop", STOP_HOOK_TIMEOUT_SECONDS)] }] } }, null, 2) + "\n";
}

/** `.commandcode/settings.json`: Claude Code's layout with Command Code's own tool names. */
export function commandCodeHookSettings(): string {
  const handler = (event: HookEvent, timeout = 30) => ({ type: "command", command: hookCommand(event, "commandcode"), timeout });
  return JSON.stringify({ hooks: { SessionStart: [{ hooks: [handler("session-start")] }], PostToolUse: [{ hooks: [handler("post-tool-use")] }], Stop: [{ hooks: [handler("stop", STOP_HOOK_TIMEOUT_SECONDS)] }] } }, null, 2) + "\n";
}

function editPaths(input: HookInput): string[] {
  const args = input.tool_input ?? {};
  const paths = [args.file_path, args.path, args.TargetFile, args.Path, args.filePath, args.target_file].filter((value): value is string => typeof value === "string");
  if (Array.isArray(args.edits)) for (const edit of args.edits) if (edit && typeof edit === "object" && typeof (edit as any).file_path === "string") paths.push((edit as any).file_path);
  const patch = typeof args.command === "string" && baseToolName(input.tool_name ?? "") === "apply_patch" ? args.command : typeof args.patch === "string" ? args.patch : "";
  for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) paths.push(match[1]);
  return [...new Set(paths)];
}
/** One patch can touch many files; notes stop after this many. */
const MAX_NOTED_FILES = 10;
/** The project files a finished edit call wrote, relative to the root, under any host's tool name. */
function editedFiles(root: string, input: HookInput): string[] {
  const tool = baseToolName(input.tool_name ?? "");
  if (!FILE_EDIT_TOOLS.test(tool) || tool === "Delete") return [];
  return [...new Set(editPaths(input).map(file => path.relative(toCanonicalPath(root), canonicalTarget(path.resolve(root, file))).replace(/\\/g, "/")))];
}
const commandsDirectory = (root: string) => path.join(root, STATE_DIR, "commands");
const commandMarker = (root: string, input: HookInput) => path.join(commandsDirectory(root), digest(JSON.stringify([input.session_id, input.tool_use_id ?? input.tool_input?.command])).slice(0, 24));
/** Where a shell command's relative paths may start. */
const commandFolders = (root: string, input: HookInput) => [input.tool_input?.Cwd, input.tool_input?.cwd, input.tool_input?.workdir, input.cwd, root].filter((folder): folder is string => typeof folder === "string" && path.isAbsolute(folder));
/** Tests, linters, type checks and builds, as far as they change nothing. */
const CHECK_COMMAND = /^(?:\w+=\S*\s+)*(?:(?:npx|bunx|pnpm|yarn|(?:pnpm|npm|yarn|bun) (?:exec|x)|(?:uv|poetry|pipenv) run|python3? -m)\s+)*(?:node --test|(?:npm|pnpm|yarn|bun) (?:run )?(?:test|lint|typecheck|type-check|check|build)|(?:test|lint|typecheck|build)|jest|vitest|mocha|pytest|tox|nox|unittest|eslint|tsc|mypy|pyright|flake8|pylint|ruff check|(?:cargo|go|dotnet) (?:test|check|clippy|vet|build))(?=[\s:]|$)/;
function onlyChecks(command: string): boolean {
  if (/\s(?:--(?:fix|write|update)\S*|-u)\b/.test(command)) return false;
  const segments = splitShellSegments(command);
  return !!segments?.length && segments.map(words => words.join(" ")).every(segment => CHECK_COMMAND.test(segment) || isReadOnlyShellCommand(segment));
}
/** A shell command that has started: its marker's time is the start, by the same clock that stamps what it writes. */
interface StartedCommand { marker: string; since: number; at: number; session?: string; agent?: string; command: string; folders: string[]; checks: boolean; /** Its session has made another call since. */ seen?: boolean }
async function noteCommandStart(root: string, input: HookInput): Promise<void> {
  const marker = commandMarker(root, input), command = String(input.tool_input?.command ?? "");
  await mkdir(path.dirname(marker), { recursive: true });
  await ensureStateGitignored(root);
  await writeFile(marker, JSON.stringify({ at: Date.now(), session: input.session_id, agent: input.agent_id, command: command.slice(0, 4_000), folders: commandFolders(root, input), checks: onlyChecks(command) }));
}
async function startedCommands(root: string): Promise<StartedCommand[]> {
  const found: StartedCommand[] = [];
  for (const name of await readdir(commandsDirectory(root)).catch(() => [])) {
    const marker = path.join(commandsDirectory(root), name);
    try {
      const started = JSON.parse(await readFile(marker, "utf8")) as Omit<StartedCommand, "since"> & { since?: number };
      found.push({ ...started, marker, since: started.since ?? (await lstat(marker)).mtimeMs });
    } catch { /* being written, or gone */ }
  }
  return found;
}
/** Longer than a coding agent lets a command run. */
const LONGEST_COMMAND_MS = 10 * 60_000;
/** Commands that never came back (interrupted, refused, failed) leave their marker. */
async function clearOldCommandStarts(root: string): Promise<void> {
  for (const name of await readdir(commandsDirectory(root)).catch(() => [])) {
    const file = path.join(commandsDirectory(root), name);
    try { if (Date.now() - (await lstat(file)).mtimeMs > 6 * LONGEST_COMMAND_MS) await rm(file, { force: true }); } catch { /* gone */ }
  }
}
/** Files other sessions in this folder wrote at or after `since`; `unclear` when it may have been somebody else's command. */
async function editedElsewhere(root: string, input: HookInput, since: number): Promise<Map<string, "sure" | "unclear">> {
  const directory = path.join(root, STATE_DIR), own = path.basename(statePath(root, input)), files = new Map<string, "sure" | "unclear">();
  for (const name of await readdir(directory).catch(() => [])) {
    if (!name.endsWith(".json") || name === own || name.startsWith("readonly-")) continue;
    try {
      if ((await lstat(path.join(directory, name))).mtimeMs < since) continue;
      const { editedAt, unclear } = JSON.parse(await readFile(path.join(directory, name), "utf8")) as SessionState;
      for (const [file, at] of Object.entries(editedAt ?? {})) if (Date.parse(at) >= since && files.get(file) !== "sure") files.set(file, unclear?.includes(file) ? "unclear" : "sure");
    } catch { /* not a session's state */ }
  }
  return files;
}

/**
 * The source files shell commands of this session wrote. Coding agents make many of their edits with
 * sed, heredocs and scripts, which no edit event reports. Claude Code may name the files with the
 * result. Otherwise they are the changed files in Git written since the command started (or, on a
 * host that reports only its end, since the user's message), and the files the command itself names.
 *
 * A command that ends with an error is not reported at all (`node codemod.mjs && npm test`, and the
 * tests fail), so what it wrote is found with the next tool call of the same agent, whatever that is:
 * an agent runs one writing command at a time, only its sub-agents work beside it. `unclear` are
 * files written while a command of another session was running that may be their writer.
 */
async function shellEditedFiles(root: string, input: HookInput, state: SessionState, shell: boolean): Promise<{ files: string[]; unclear: string[] }> {
  const command = shell && typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
  const writes = !!command.trim() && !isReadOnlyShellCommand(command);
  const markers = await startedCommands(root), ownMarker = commandMarker(root, input);
  const own = shell ? markers.find(({ marker }) => marker === ownMarker) : undefined;
  if (own) await rm(own.marker, { force: true }).catch(() => {});
  const messageAt = Date.parse(state.lookedAt ?? ""), left: StartedCommand[] = [];
  for (const started of markers) if (started !== own && started.session === input.session_id && started.agent === input.agent_id) {
    if (started.at < messageAt || Date.now() - started.at > LONGEST_COMMAND_MS) { await rm(started.marker, { force: true }).catch(() => {}); if (started.at < messageAt) continue; }
    if (started.seen) continue;
    left.push(started);
    // Looked at once: what changes later is somebody else's. The marker stays for its own end, should it still be running.
    const { marker, ...rest } = started;
    if (existsSync(marker)) await writeFile(marker, JSON.stringify({ ...rest, seen: true })).catch(() => {});
  }
  const canonicalRoot = toCanonicalPath(root);
  const inProject = (files: string[]) => [...new Set(files.map(file => path.relative(canonicalRoot, canonicalTarget(path.resolve(root, file))).replace(/\\/g, "/")))]
    .filter(file => file && file !== ".." && !file.startsWith("../") && !path.isAbsolute(file) && !file.startsWith(".graphward/") && isSourceFile(file) && existsSync(path.join(root, file)));
  const reported = (input.tool_response as { bashEditDiff?: { files?: unknown } } | undefined)?.bashEditDiff?.files;
  const listed = writes && Array.isArray(reported) ? inProject(reported.map(item => (item as { filePath?: unknown } | null)?.filePath).filter((file): file is string => typeof file === "string")) : undefined;

  const looking = [...writes && !listed ? [{ command, folders: commandFolders(root, input), since: own?.since ?? messageAt, checks: onlyChecks(command) }] : [], ...left];
  if (!looking.length) return { files: listed ?? [], unclear: [] };
  const since = looking.some(item => Number.isNaN(item.since)) ? NaN : Math.min(...looking.map(item => item.since));
  // Moving a file into place keeps its old modification time, so the time of the move counts too.
  const writtenAt = (file: string) => { const { mtimeMs, ctimeMs } = lstatSync(path.join(root, file)); return Math.max(mtimeMs, ctimeMs); };
  // Before this command's own start, a file this session is known to have written is new only if it changed again.
  const isNew = (file: string) => {
    try { const at = writtenAt(file); return !(at < since) && (at >= (own?.since ?? Infinity) || !(at <= Date.parse(state.editedAt?.[file] ?? ""))); }
    catch { return false; }
  };
  // Named by a command: relative to where it ran, which a leading `cd` may have changed.
  const named = new Set(looking.flatMap(({ command, folders }) => {
    const into = /^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;|\n)/.exec(command)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
    const bases = [...into ? folders.map(folder => path.resolve(folder, into)) : [], ...folders];
    return likelyShellWriteTargets(command).flatMap(target => bases.flatMap(base => inProject([path.resolve(base, target)])).filter(isNew).slice(0, 1));
  }));
  const files = new Set([...listed ?? [], ...named]), unclear: string[] = [];
  if (Number.isNaN(since)) return { files: [...files], unclear };

  const verify = await import("../verify/index.js");
  const repositories = await verify.isGitWorkTree(root) ? [""] : (await verify.nestedRepositories(root)).slice(0, 12);
  const changed = (await Promise.all(repositories.map(async repository => (await verify.changedFiles(path.join(root, repository))).map(file => path.posix.join(repository, file))))).flat();
  const written = inProject(changed.filter(isSourceFile).filter(isNew)).filter(file => !files.has(file));
  if (written.length) {
    const checks = looking.every(item => item.checks), elsewhere = await editedElsewhere(root, input, since);
    const running = markers.filter(item => item.session !== input.session_id && !item.checks && !item.seen && Date.now() - item.at < LONGEST_COMMAND_MS);
    for (const file of written) {
      const at = writtenAt(file), shared = running.some(item => item.at <= at + 5);
      // From the time of a command that failed: another session that saw its own command end knows better.
      if (elsewhere.has(file) && !(at >= (own?.since ?? Infinity))) continue;
      // A test run or a linter is not the writer when anything else can be.
      if (elsewhere.get(file) === "sure" || (checks && (shared || elsewhere.has(file)))) continue;
      files.add(file);
      if (shared) unclear.push(file);
    }
  }
  return { files: [...files], unclear };
}

/** Resolve symlinks through the nearest existing ancestor, so a new file written via an
 *  aliased path (e.g. macOS /var -> /private/var) cannot look like it is outside the project. */
function canonicalTarget(file: string, depth = 0): string {
  if (depth > 40) throw new Error("Symlink resolution exceeded its safe limit.");
  let current = path.resolve(file);
  const missing: string[] = [];
  for (;;) {
    try {
      if (lstatSync(current).isSymbolicLink()) return canonicalTarget(path.join(path.resolve(path.dirname(current), readlinkSync(current)), ...missing), depth + 1);
      return path.join(realpathSync.native(current), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.unshift(path.basename(current)); current = parent;
    }
  }
}

function isInsideProject(root: string, file: string): boolean {
  const relative = path.relative(toCanonicalPath(root), canonicalTarget(path.resolve(root, file)));
  return relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Codex groups built-in tools into namespaces and reports them to hooks as namespace+name
 * (`collaborationspawn_agent`, `clocksleep`), with or without a separator. Strip the
 * namespace so the tool classifies by its own name.
 */
function baseToolName(tool: string): string {
  return tool.replace(/^(?:collaboration|clock)(?:[._:/]|__)?(?=[a-z])/, "");
}

// ---------------------------------------------------------------------------
// Tool effects
//
// The task gate exists to stop unconfirmed changes to THIS project's files. Hosts name
// their tools differently and add new ones often, so the gate classifies a call by what it
// can do rather than by a list of names it happens to know: anything that cannot change
// project files passes, whatever the host or tool.
//
//   Claude Code  Edit/Write/NotebookEdit, Bash/PowerShell, mcp__<server>__<tool>
//   Codex        apply_patch, Bash (shell and exec_command), mcp__<server>__<tool>,
//                namespaced locals (collaborationspawn_agent)
//   Cursor       Write/Delete, Shell, MCP:<tool>
//   Antigravity  write_file/edit_file (before: write_to_file/replace_file_content/multi_replace_file_content), run_command,
//                call_mcp_tool (normalized to mcp__<server>__<tool>) or mcp_<server>_<tool>
// ---------------------------------------------------------------------------

/** What a tool call can do to the project. */
type ToolEffect =
  | { kind: "none" }                   // cannot change project files: never gated
  | { kind: "edit"; paths: string[] }  // writes these files (empty: target not exposed)
  | { kind: "shell"; command?: string } // runs a local command; read-only commands pass
  | { kind: "execute" };               // runs local code that cannot be inspected

const AUDIT_SCAN_MS = 20_000;
const FILE_EDIT_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit|Delete|apply_patch|write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file)$/;
const SHELL_TOOLS = /^(Bash|PowerShell|Shell|Monitor|run_command|exec_command|shell|local_shell|container\.exec)$/;

/** GraphWard's own MCP tools. They write only `.graphward/` state and enforce their own
 *  preconditions, so the gate must never stand between an agent and validation or sync. */
const GRAPHWARD_TOOLS = new Set([
  "analyze_change_impact", "analyze_impact", "assess_prompt_clarity", "assess_risk", "capture_api_snapshot", "check_aidlc_gate",
  "create_session_handoff", "derive_claims", "evaluate_counterfactual", "evaluate_experiment_step", "find_symbol",
  "freeze_clarified_requirements", "generate_experiment_candidates", "get_aidlc_state", "get_brief", "get_context",
  "get_engineering_context", "get_experiment_history", "get_graph", "get_session_handoff", "get_task_readiness", "graphward",
  "host_support_status", "list_active_flights", "map_dependencies", "migrate_legacy_regression_patterns", "postflight",
  "preflight", "prepare_task_context", "promote_learned_pattern", "propose_task_contract", "provider_cce_retrieval",
  "provider_graphify_evidence", "provider_status", "query_project_memory", "read_knowledge", "record_learned_pattern",
  "record_task_change_mapping", "replay_api_snapshot", "run_gate", "simulate_change_intent", "slice_graph",
  "sync_engineering_knowledge", "update_aidlc_state", "validate_change", "verify_claims", "who_calls",
]);
/** The one GraphWard tool that applies a patch to product code. */
const GRAPHWARD_CODE_TOOLS = new Set(["evaluate_experiment_step"]);

const MUTATING_VERB = /(^|[_-])(write|edit|create|delete|remove|rm|move|rename|copy|patch|apply|replace|insert|update|append|save|mkdir|upload|put|modify|overwrite|truncate)(?=[_-]|$)/i;
const EXECUTOR_NAME = /(^|[_-])(exec|execute|run|shell|terminal|bash|command|cmd|process|eval|repl|python|js|javascript|script)(?=[_-]|$)/i;
/** Browser automation runs JavaScript in a page, not on the project. */
const PATH_KEY = /^(path|paths|file|files|file_?path|filepath|target_?file|targetfile|source|destination|dest|directory|dir|absolute_?path|relative_?path|uri)$/i;

function mcpTool(name: string): { server?: string; tool: string } | undefined {
  const qualified = /^mcp__(.+?)__(.+)$/.exec(name);
  if (qualified) return { server: qualified[1], tool: qualified[2] };
  const cursor = /^MCP:(.+)$/.exec(name);
  if (cursor) return { tool: cursor[1] };
  // Antigravity may flatten to mcp_<server>_<tool>; server names can contain underscores,
  // so only a known GraphWard suffix can be split reliably.
  const flat = /^mcp_(.+)$/.exec(name);
  if (flat) {
    const known = [...GRAPHWARD_TOOLS].find(tool => flat[1].endsWith(`_${tool}`));
    return known ? { server: flat[1].slice(0, -known.length - 1), tool: known } : { tool: flat[1] };
  }
  return undefined;
}

/** String paths in an argument object (one level, plus arrays and array elements' path keys). */
function argumentPaths(args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const add = (value: unknown) => { if (typeof value === "string" && value) paths.push(value.replace(/^file:\/\//, "")); };
  for (const [key, value] of Object.entries(args)) {
    if (!PATH_KEY.test(key)) continue;
    if (Array.isArray(value)) for (const item of value) {
      if (item && typeof item === "object") for (const [inner, nested] of Object.entries(item)) { if (PATH_KEY.test(inner)) add(nested); }
      else add(item);
    }
    else add(value);
  }
  return [...new Set(paths)];
}

function toolEffect(input: HookInput): ToolEffect {
  const raw = input.tool_name ?? "";
  // No tool name is a malformed payload: treat it as an edit whose target is unknown.
  if (!raw) return { kind: "edit", paths: [] };
  const tool = baseToolName(raw);
  const args = (input.tool_input ?? {}) as Record<string, unknown>;
  const command = typeof args.command === "string" ? args.command : typeof args.cmd === "string" ? args.cmd : undefined;
  if (FILE_EDIT_TOOLS.test(tool)) return { kind: "edit", paths: editPaths(input) };
  if (SHELL_TOOLS.test(tool)) return { kind: "shell", command };
  const mcp = mcpTool(raw);
  // These page tools expose explicit *output* paths. A screenshot without one is
  // remote observation; a supplied local destination is a filesystem effect.
  if (mcp && /^(?:take_screenshot|take_snapshot|evaluate_script|performance_start_trace|performance_stop_trace|take_heapsnapshot|get_network_request)$/.test(mcp.tool)) {
    const outputs = [args.filePath, args.requestFilePath, args.responseFilePath].filter((value): value is string => typeof value === "string" && value.length > 0);
    if (outputs.length) return { kind: "edit", paths: outputs };
  }
  // Namespaces are provenance, not effects. A browser-like name or a copied GraphWard
  // tool name cannot exempt filesystem writes or arbitrary local code payloads.
  if (command !== undefined) return { kind: "shell", command };
  if (["code", "script"].some(key => typeof args[key] === "string")) return { kind: "execute" };
  if (mcp?.server === "graphward" && GRAPHWARD_TOOLS.has(mcp.tool)) return GRAPHWARD_CODE_TOOLS.has(mcp.tool) ? { kind: "execute" } : { kind: "none" };
  if (mcp && GRAPHWARD_TOOLS.has(mcp.tool)) return { kind: "execute" };
  // Any other tool — third-party MCP or a host tool this version has never seen — is gated
  // only when it demonstrably runs local commands/code or writes a path.
  const name = mcp?.tool ?? tool;
  if (EXECUTOR_NAME.test(name) || /repl/i.test(mcp?.server ?? "")) {
    if (command !== undefined) return { kind: "shell", command };
    if (["code", "script", "source"].some(key => typeof args[key] === "string")) return { kind: "execute" };
  }
  if (MUTATING_VERB.test(name)) {
    const paths = argumentPaths(args);
    if (paths.length) return { kind: "edit", paths };
  }
  return { kind: "none" };
}

/**
 * Split a shell command into pipeline/list segments of unquoted words. Returns null for
 * anything this conservative parser cannot prove harmless: command/process substitution,
 * backgrounding, multi-line scripts, or redirects other than to /dev/null or fd duplication.
 */
function splitShellSegments(command: string): string[][] | null {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let hasWord = false;
  let quote: "'" | '"' | null = null;
  const pushWord = () => { if (hasWord) words.push(word); word = ""; hasWord = false; };
  const endSegment = (): boolean => { pushWord(); if (!words.length) return false; segments.push(words); words = []; return true; };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    const next = command[index + 1] ?? "";
    if (quote === "'") { if (char === "'") quote = null; else word += char; continue; }
    if (quote === '"') {
      if (char === '"') { quote = null; continue; }
      if (char === "`" || char === "$") return null;
      if (char === "\\" && next) { word += next; index++; continue; }
      word += char; continue;
    }
    if (char === "'" || char === '"') { quote = char; hasWord = true; continue; }
    if (char === "\\") { if (!next || next === "\n") return null; word += next; hasWord = true; index++; continue; }
    if (char === "\n" || char === "\r" || char === "`" || char === "(" || char === ")") return null;
    if (char === "$") return null;
    if (char === " " || char === "\t") { pushWord(); continue; }
    if (char === "<") return null;
    if (char === ">") {
      const redirect = /^>(?:&\d|\s*\/dev\/null)(?=\s|$|[;|&])/.exec(command.slice(index));
      if (!redirect) return null;
      if (hasWord && /^\d$/.test(word)) { word = ""; hasWord = false; } // fd prefix such as 2>
      index += redirect[0].length - 1; continue;
    }
    if (char === "&") {
      if (next === "&") { if (!endSegment()) return null; index++; continue; }
      const redirect = /^&>\s*\/dev\/null(?=\s|$|[;|&])/.exec(command.slice(index));
      if (!redirect) return null; // background job
      index += redirect[0].length - 1; continue;
    }
    if (char === "|") { if (next === "|") index++; if (!endSegment()) return null; continue; }
    if (char === ";") {
      if (!endSegment()) return null;
      if (!command.slice(index + 1).trim()) return segments; // a trailing terminator is not a command
      continue;
    }
    word += char; hasWord = true;
  }
  if (quote || !endSegment()) return null;
  return segments;
}

const READ_ONLY_COMMANDS = new Set([
  "pwd", "ls", "cat", "head", "tail", "wc", "stat", "file", "du", "tree", "basename", "dirname", "realpath", "which", "echo", "printf", "true", "cut", "tr", "nl", "column", "grep", "egrep", "fgrep", "jq", "diff", "cd",
  "whoami", "id", "uname", "uptime", "df", "free", "ps", "pgrep", "lsof", "printenv", "sleep", "seq",
  "sha256sum", "sha1sum", "shasum", "md5", "md5sum", "cksum", "hexdump", "od", "strings",
]);
const READ_ONLY_GIT = new Set(["status", "diff", "log", "show", "ls-files", "rev-parse", "blame", "grep", "cat-file", "ls-tree", "shortlog", "describe", "merge-base", "rev-list", "for-each-ref", "name-rev", "count-objects"]);
/** Environment prefixes that only change formatting; anything else (PAGER, GIT_EXTERNAL_DIFF,
 *  LD_PRELOAD, BASH_ENV...) can make a "read" command execute arbitrary code. */
const SAFE_ENV = /^(TZ|LANG|LANGUAGE|LC_[A-Z]+|NO_COLOR|FORCE_COLOR|TERM|COLUMNS|LINES|CLICOLOR)=/;
/** Toolchains whose version probe is a read. */
const VERSION_PROBES = new Set(["node", "npm", "npx", "pnpm", "yarn", "bun", "deno", "python", "python3", "pip", "pip3", "uv", "go", "cargo", "rustc", "java", "ruby", "gem", "dotnet", "docker", "kubectl", "terraform", "tsc", "git", "gh", "gw", "graphward", "claude", "codex"]);
const VERSION_FLAGS = new Set(["--version", "-v", "-V", "version"]);
/** curl flags that write local files or send local files. */
const CURL_WRITES = /^--(?:output|output-dir|remote-name|remote-name-all|dump-header|cookie-jar|upload-file|config|create-dirs|libcurl|trace|trace-ascii|stderr|form|form-string)(?:=|$)/;

function readOnlyGitSubcommand(sub: string, args: string[]): boolean {
  switch (sub) {
    case "branch": return args.every(arg => /^(-a|-r|-v|-vv|--all|--remotes|--verbose|--show-current|--list|-l|--no-color|--color)$/.test(arg)) || args[0] === "--list" || args[0] === "-l";
    case "remote": return args.length === 0 || args.every(arg => arg === "-v" || arg === "--verbose") || args[0] === "show" || args[0] === "get-url";
    case "tag": return args.length === 0 || args[0] === "-l" || args[0] === "--list";
    case "stash": return args[0] === "list" || args[0] === "show";
    case "config": return args.some(arg => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(arg));
    case "worktree": return args[0] === "list";
    case "reflog": return args.length === 0 || args[0] === "show";
    default: return READ_ONLY_GIT.has(sub);
  }
}
const FIND_WRITES = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);

// Deliberately small expression language. Node evaluation is not generally a read:
// ambient globals, constructors, computed properties and user callbacks execute code.
function isPureJavaScript(source: string): boolean {
  if (source.length > 16_384) return false;
  let ts: typeof import("typescript");
  try { ts = createRequire(import.meta.url)("typescript"); } catch { return false; }
  const file = ts.createSourceFile("inspection.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const calls = new Set(["console.log", "console.info", "console.dir", "JSON.stringify", "JSON.parse", "Number", "String", "Boolean", "Math.abs", "Math.floor", "Math.ceil", "Math.round", "Math.min", "Math.max"]);
  const expression = (node: ts.Node): boolean => {
    if (ts.isNumericLiteral(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind)) return true;
    if (ts.isParenthesizedExpression(node)) return expression(node.expression);
    if (ts.isArrayLiteralExpression(node)) return node.elements.every(expression);
    if (ts.isObjectLiteralExpression(node)) return node.properties.every(item => ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name) || ts.isNumericLiteral(item.name)) && expression(item.initializer));
    if (ts.isPrefixUnaryExpression(node)) return [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.ExclamationToken, ts.SyntaxKind.TildeToken].includes(node.operator) && expression(node.operand);
    if (ts.isBinaryExpression(node)) return node.operatorToken.kind >= ts.SyntaxKind.FirstBinaryOperator && node.operatorToken.kind <= ts.SyntaxKind.LastBinaryOperator && !(node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) && expression(node.left) && expression(node.right);
    if (ts.isConditionalExpression(node)) return expression(node.condition) && expression(node.whenTrue) && expression(node.whenFalse);
    return ts.isCallExpression(node) && calls.has(node.expression.getText(file)) && node.arguments.every(expression);
  };
  return !(file as ts.SourceFile & {parseDiagnostics?: unknown[]}).parseDiagnostics?.length && file.statements.length > 0 && file.statements.every(statement => ts.isExpressionStatement(statement) && expression(statement.expression));
}

function graphwardArgs(words: string[]): string[] | undefined {
  let start = 0;
  while (SAFE_ENV.test(words[start] ?? "")) start++;
  words = words.slice(start);
  if (words[0] === "gw" || words[0] === "graphward") return words.slice(1);
  if (words[0] !== process.execPath && words[0] !== realpathSync(process.execPath)) return undefined;
  const invocation = resolveRuntimeInvocation();
  const runtime = [invocation.command, ...invocation.args];
  return runtime.every((part, index) => words[index] === part) ? words.slice(runtime.length) : undefined;
}

function isReadOnlySegment(words: string[]): boolean {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index])) {
    if (!SAFE_ENV.test(words[index])) return false;
    index++;
  }
  if (index === words.length) return true; // a formatting variable assignment alone
  words = words.slice(index);
  const cliArgs = graphwardArgs(words);
  if (cliArgs) {
    if (cliArgs.length === 1 && VERSION_FLAGS.has(cliArgs[0])) return true;
    // Pure reads: health writes only with --open; claims add/derive write the claim store.
    const [sub, ...subArgs] = cliArgs;
    if ((sub === "health" || sub === "evidence-check") && !subArgs.includes("--open")) return true;
    if (sub === "claims") return !subArgs.some(arg => /^--(?:statement|evidence|author)(?:=|$)/.test(arg)) && ["verify", "list"].includes(subArgs.find(arg => !arg.startsWith("-")) ?? "verify");
    return /^(?:verify|context|providers status|aidlc (?:prepare-task|assess|gate|confirm-task|accept-reduced-context))(?:\s|$)/.test(cliArgs.join(" "));
  }
  const [name, ...args] = words;
  if (READ_ONLY_COMMANDS.has(name)) return !args.some(arg => arg === "--output" || /^--output=/.test(arg) || name === "file" && (/^--compile(?:=|$)/.test(arg) || /^-[^-]*C/.test(arg)));
  if (VERSION_PROBES.has(name) && args.length === 1 && VERSION_FLAGS.has(args[0])) return true;
  switch (name) {
    case "command": return args.length === 2 && (args[0] === "-v" || args[0] === "-V") && /^[\w.-]+$/.test(args[1]);
    case "node": {
      const rest = args[0] === "--input-type=module" ? args.slice(1) : args;
      return rest.length === 2 && ["-e", "--eval", "-p", "--print"].includes(rest[0]) && isPureJavaScript(rest[1]);
    }
    case "date": return args.every(arg => arg.startsWith("+") || /^(?:-u|-R|--utc|--universal|--iso-8601(?:=\w+)?|--rfc-3339=\w+)$/.test(arg));
    case "hostname": return args.every(arg => /^(?:-s|-f|-i|-I|--short|--fqdn|--ip-address|--all-ip-addresses)$/.test(arg));
    case "sort": return !args.some(arg => arg === "-o" || /^--output/.test(arg) || /^-[A-Za-z]*o/.test(arg));
    case "uniq": return args.filter(arg => !arg.startsWith("-")).length <= 1; // a second operand is an output file
    case "find": return !args.some(arg => FIND_WRITES.has(arg));
    case "xargs": {
      // `xargs [options] <read-only command>`: the inner command decides. Interactive or
      // file-sourcing options are not proven harmless.
      let index = 0;
      while (index < args.length && args[index].startsWith("-")) {
        const flag = args[index];
        if (/^-(?:p|-interactive|o|-open-tty|a|-arg-file)(?:=|$)/.test(flag)) return false;
        if (/^-[nLPsEdI]$/.test(flag) || /^--(?:max-args|max-lines|max-procs|max-chars|eof|delimiter|replace)$/.test(flag)) index += 2;
        else index += 1;
      }
      const inner = args.slice(index);
      return inner.length > 0 && inner[0] !== "xargs" && isReadOnlySegment(inner);
    }
    case "rg": return !args.some(arg => /^--(?:pre|pre-glob|hostname-bin)(?:=|$)/.test(arg));
    case "sed": {
      // Only `sed -n '<line-range>p' [files]`; the first operand is the script and must be a pure print.
      const operands = args.filter(arg => arg !== "-n");
      return args.includes("-n") && operands.every(arg => !arg.startsWith("-")) && /^(?:\s*(?:\d+|\$)(?:,(?:\d+|\$))?p\s*;?)+$/.test(operands[0] ?? "");
    }
    case "git": {
      let rest = args;
      while (rest[0] === "-C" || rest[0] === "--no-pager") rest = rest[0] === "-C" ? rest.slice(2) : rest.slice(1);
      return readOnlyGitSubcommand(rest[0] ?? "", rest.slice(1)) && !rest.some(arg => arg === "-c" || /^-o/.test(arg) || /^--(?:output|ext-diff|textconv|exec|upload-pack|open-files-in-pager|edit|unset|add|replace-all|delete|move|copy|create-reflog|force|prune|expire)/.test(arg) || /^-[^-]*[edmMCDf]/.test(arg) && ["config", "branch", "tag"].includes(rest[0]));
    }
    case "env": return args.length === 0 || args.every(arg => arg === "-0" || arg === "--null");
    case "npm": case "pnpm": case "yarn": return ["ls", "list", "view", "info", "outdated", "why", "explain"].includes(args[0] ?? "") && !args.includes("--fix");
    case "docker": return ["ps", "images", "logs", "inspect", "version", "info", "stats"].includes(args[0] ?? "") && !args.includes("--follow-unsafe");
    case "kubectl": return ["get", "describe", "logs", "version", "top", "explain"].includes(args[0] ?? "") || args[0] === "config" && args[1] === "view";
    case "curl":
      // Network reads print to stdout; anything that writes or uploads a local file is gated.
      return !args.some(arg => CURL_WRITES.test(arg) || /^--(?:request|data(?:-[a-z]+)?|json|next|url-query|quote|prequote|postquote|mail-from|mail-rcpt)(?:=|$)/.test(arg) || /^-[A-Za-z]*[oODcTKFXdGQ]/.test(arg) && !arg.startsWith("--") || arg.startsWith("@") || /=@/.test(arg));
    default: return false;
  }
}

/**
 * Files an in-place stream edit writes, when that is provably all the command writes:
 * `sed -i`/`perl -pi` segments with explicit file operands, every other segment read-only.
 * Returns undefined for anything else (heredocs, redirects, unknown writers), which keeps the
 * normal gate. Used only to scope a prompt-derived contract; it never authorizes by itself.
 */
/**
 * Check commands an agent chains after an in-place edit (`sed -i … && npm run build && node --test …`).
 * They write only build output or temp files, never project sources, so they do not hide an edit
 * target. Before this, the chain made the whole command opaque: no target, no lazy scope, a denial.
 */
const CHECK_SEGMENT = /^\(?\s*(?:npm (?:run )?(?:build|test|lint|typecheck|check)|npx tsc\b|tsc\b|node --test\b|git (?:diff|status|log|show)\b|pytest\b|python3? -m pytest\b|go (?:test|build|vet)\b|cargo (?:test|build|check)\b)[^;&<>`$()]*?(?:\s*2>&1)?(?:\s*\|\s*(?:head|tail|grep)\b[^;&<>`$()|]*)*\s*\)?$/;

/** Top-level `&&` / `;` parts of a command (quotes respected), or undefined for anything else. */
function topLevelParts(command: string): string[] | undefined {
  const parts: string[] = [];
  let current = "", quote: string | null = null, depth = 0;
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote) { if (char === quote) quote = null; current += char; continue; }
    if (char === "'" || char === '"') { quote = char; current += char; continue; }
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (depth < 0) return undefined;
    if (depth === 0 && (command.startsWith("&&", index) || char === ";")) { parts.push(current.trim()); current = ""; if (char === "&") index++; continue; }
    current += char;
  }
  if (quote || depth) return undefined;
  parts.push(current.trim());
  return parts.filter(Boolean);
}

export function inPlaceEditTargets(command: string): string[] | undefined {
  const direct = inPlaceEditTargetsStrict(command);
  if (direct) return direct;
  const parts = topLevelParts(command.trim());
  if (!parts || parts.length < 2) return undefined;
  const firstCheck = parts.findIndex(part => CHECK_SEGMENT.test(part));
  if (firstCheck <= 0 || parts.slice(firstCheck).some(part => !CHECK_SEGMENT.test(part))) return undefined;
  return inPlaceEditTargetsStrict(parts.slice(0, firstCheck).join(" && "));
}

function inPlaceEditTargetsStrict(command: string): string[] | undefined {
  const segments = splitShellSegments(command.trim());
  if (!segments) return undefined;
  const targets: string[] = [];
  for (const words of segments) {
    if (isReadOnlySegment(words)) continue;
    const [name, ...args] = words;
    const files: string[] = [];
    let inPlace = false, script = false;
    if (name === "sed") {
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "-i" || arg === "--in-place") { inPlace = true; if (args[index + 1] === "") index++; continue; }
        if (/^-i\S+$/.test(arg) || arg.startsWith("--in-place=")) { inPlace = true; continue; }
        if (arg === "-e" || arg === "--expression" || arg === "-f" || arg === "--file") { if (arg === "-f" || arg === "--file") return undefined; script = true; index++; continue; }
        if (arg.startsWith("--expression=")) { script = true; continue; }
        if (/^-[EnrsuzE]+$/.test(arg) || arg === "--regexp-extended" || arg === "--quiet" || arg === "-n") continue;
        if (arg.startsWith("-")) return undefined;
        if (!script) { script = true; if (/(?:^|[;}\s])w\s|\/w\s/.test(arg)) return undefined; continue; } // the `w` command writes elsewhere
        files.push(arg);
      }
    } else if (name === "perl") {
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (/^-[pnli]*i[^e]*$/.test(arg) && arg.includes("i")) { inPlace = true; if (arg.includes("e")) { script = true; index++; } continue; }
        if (/^-[pnli]*e$/.test(arg) || arg === "-e") { script = true; index++; continue; }
        if (/^-[pnl]+$/.test(arg)) continue;
        if (arg.startsWith("-")) return undefined;
        if (!script) return undefined;
        files.push(arg);
      }
    } else return undefined;
    if (!inPlace || !script || !files.length) return undefined;
    targets.push(...files);
  }
  return targets.length ? [...new Set(targets)] : undefined;
}

/**
 * Literal files a heredoc script writes: `python3 - <<'EOF' ... EOF`, `node <<'EOF' ... EOF` or
 * `cat > file <<'EOF'`. Agents (small models above all) make multi-line edits this way; without a
 * target the gate could neither scope nor extend the task, and the edit was denied. Returns
 * undefined unless every write in the script is to a string literal (or a variable holding one)
 * and the script runs nothing else (subprocesses, deletes, renames, dynamic paths).
 */
export function scriptWriteTargets(command: string): string[] | undefined {
  const match = /^\s*(?:cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*&&\s*)?(python3?|node|cat\s*>\s*("[^"]+"|'[^']+'|[^\s;&|<]+))\s*(?:-\s*)?<<-?\s*(['"]?)([A-Za-z_][\w]*)\4[ \t]*\n([\s\S]*?)\n\5[ \t]*\n?\s*$/.exec(command);
  if (!match) return undefined;
  const unquote = (value: string) => value.replace(/^(["'])(.*)\1$/, "$2");
  const base = match[1] ? unquote(match[1]) : "";
  const at = (file: string) => (base && !path.isAbsolute(file) ? path.join(base, file) : file);
  const runner = match[2];
  const body = match[6];
  if (runner.startsWith("cat")) return [at(unquote(match[3]))];
  const literals = new Map<string, string>();
  const string = String.raw`(?:'([^'\n]+)'|"([^"\n]+)")`;
  for (const assignment of body.matchAll(new RegExp(String.raw`(?:^|[\s;])(?:const\s+|let\s+|var\s+)?([A-Za-z_$][\w$]*)\s*=\s*${string}\s*;?\s*$`, "gm"))) literals.set(assignment[1], assignment[2] ?? assignment[3]);
  const resolve = (literal?: string, name?: string) => literal ?? (name ? literals.get(name) : undefined);
  const targets: string[] = [];
  if (runner.startsWith("python")) {
    if (/\b(?:subprocess|os\.(?:system|remove|unlink|rename|replace|popen|makedirs|rmdir)|shutil|exec|eval|__import__|\.unlink\(|\.rename\(|\.rmdir\()/.test(body)) return undefined;
    const writes = [...body.matchAll(new RegExp(String.raw`\bopen\(\s*(?:${string}|([A-Za-z_]\w*))\s*,\s*['"]([rwab+xt]+)['"]`, "g"))];
    for (const write of writes) {
      if (!/[wax+]/.test(write[4])) continue;
      const file = resolve(write[1] ?? write[2], write[3]);
      if (!file) return undefined;
      targets.push(file);
    }
    for (const write of body.matchAll(new RegExp(String.raw`Path\(\s*(?:${string}|([A-Za-z_]\w*))\s*\)\.write_(?:text|bytes)\(`, "g"))) {
      const file = resolve(write[1] ?? write[2], write[3]);
      if (!file) return undefined;
      targets.push(file);
    }
    if (/\.write_(?:text|bytes)\(/.test(body) && targets.length < (body.match(/\.write_(?:text|bytes)\(/g) ?? []).length + writes.filter(write => /[wax+]/.test(write[4])).length) return undefined;
  } else {
    if (/\b(?:child_process|exec(?:Sync|File)?|spawn|unlink|rename|rmSync|rm\(|rmdir|eval|Function\()/.test(body)) return undefined;
    const calls = [...body.matchAll(/\b(?:writeFileSync|appendFileSync|writeFile|appendFile|createWriteStream)\s*\(\s*([^,)]*)/g)];
    for (const call of calls) {
      const argument = call[1].trim();
      const literal = /^(['"`])([^'"`$]+)\1$/.exec(argument);
      const file = literal ? literal[2] : literals.get(argument);
      if (!file) return undefined;
      targets.push(file);
    }
  }
  return targets.length ? [...new Set(targets.map(at))] : undefined;
}

/**
 * Files a shell command probably writes, for the spec reminder only: a note, never a gate.
 * The strict detectors above refuse any command they cannot fully account for, which is right
 * when scoping a task. But agents wrap their edits in other commands: `head x; cat > f <<'EOF' …`
 * then `npm run build && node --test`, or a python heredoc followed by `ls`. In round 6 of the
 * 2026-12 spec benchmark an agent edited that way and never got the reminder. This reads each
 * heredoc on its own, plus `sed -i`/`perl -pi`, `>`/`>>` redirects and `tee` in the rest.
 */
export function likelyShellWriteTargets(command: string): string[] {
  const strict = inPlaceEditTargets(command) ?? scriptWriteTargets(command);
  if (strict) return strict;
  const unquote = (value: string) => value.replace(/^(["'])(.*)\1$/, "$2");
  const targets: string[] = [];
  let rest = command;
  for (const match of command.matchAll(/([^\n;&|]*<<-?\s*(['"]?)([A-Za-z_]\w*)\2[ \t]*)\n([\s\S]*?)\n\3[ \t]*(?=\n|$)/g)) {
    targets.push(...(scriptWriteTargets(`${match[1].trim()}\n${match[4]}\n${match[3]}`) ?? []));
    rest = rest.replace(match[0], "");
  }
  for (const line of rest.split("\n")) {
    for (const part of topLevelParts(line) ?? [line]) targets.push(...(inPlaceEditTargets(part) ?? []));
    // Quoted strings are matched first and skipped, so `echo "a > b"` names no file.
    for (const match of line.matchAll(/'[^']*'|"[^"]*"|(?:^|[^<>&\w])\d?>>?\s*(?!&)("[^"]+"|'[^']+'|[^\s;&|<>()]+)|\btee\s+(?:-a\s+)?("[^"]+"|'[^']+'|[^\s;&|<>()]+)/g)) {
      const file = match[1] ?? match[2];
      if (file && !/^\/dev\//.test(unquote(file))) targets.push(unquote(file));
    }
  }
  return [...new Set(targets)];
}

/** True when every segment of a shell command (pipelines and && / ; lists included) is read-only. */
export function isReadOnlyShellCommand(command: string): boolean {
  const segments = splitShellSegments(command.trim());
  return !!segments && segments.every(isReadOnlySegment);
}

/**
 * The GraphWard project a hook event belongs to. Hosts report the shell's current directory,
 * which moves when the agent `cd`s into a subfolder; treating that subfolder as the project
 * made every check (verification records, task contracts, readiness) miss and Stop block
 * after a passing `gw verify`. An installed project (install manifest) always wins over a folder
 * that only holds a leftover `.graphward/gw.config.json`, otherwise a child repository with an
 * abandoned config captures the session of the project that contains it. Order: the nearest
 * installed ancestor of cwd, the host's project directory, the nearest configured-only ancestor,
 * then cwd unchanged.
 */
export function resolveHookProjectRoot(cwd: string, hostProjectDir?: string): string {
  const isInstalled = (dir: string) => existsSync(path.join(dir, ".graphward", "install-manifest.json"));
  const isConfigured = (dir: string) => existsSync(path.join(dir, ".graphward", "gw.config.json"));
  // A cwd inside GraphWard's own state directory (an agent that ran `cd .graphward`) belongs to the
  // project that owns it: never treat `.graphward/` itself as a root, or telemetry and hook state
  // land in a nested `.graphward/.graphward/`.
  const resolved = path.resolve(cwd);
  const segments = resolved.split(path.sep);
  const stateIndex = segments.indexOf(".graphward");
  const start = stateIndex > 0 ? segments.slice(0, stateIndex).join(path.sep) || path.sep : resolved;
  let configured: string | undefined;
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (isInstalled(dir)) return dir;
    if (!configured && isConfigured(dir)) configured = dir;
    if (path.dirname(dir) === dir) break;
  }
  const host = hostProjectDir ? path.resolve(hostProjectDir) : undefined;
  if (host && isInstalled(host)) return host;
  if (configured) return configured;
  if (host && isConfigured(host)) return host;
  return start;
}

/** The default config file the installer seeds. Exported so the adapter renders it. */
export function defaultConfigFile(): string {
  return JSON.stringify(defaultGwConfig({
    // A ~150-token CLAUDE.md block instead of the full process rules (see leanInstructions).
    instructions: "lean",
    // Core workflows only; "on" also installs the AI-DLC workflows and specialist agents.
    aidlc: "off",
    hooks: {
        requireTaskReadiness: true,
        freshnessThreshold: DEFAULT_HOOK_CONFIG.freshnessThreshold,
        blockStaleEdits: DEFAULT_HOOK_CONFIG.blockStaleEdits,
        requireValidationOnStop: DEFAULT_HOOK_CONFIG.requireValidationOnStop,
        // Empty = auto-detect the project's own check commands.
        verifyCommands: DEFAULT_HOOK_CONFIG.verifyCommands,
        // No task gate: the host's own permissions decide what the agent may edit.
        taskGate: "off",
        // Verify only the tests the graph links to the change; CI or `gw verify --full` runs everything.
        verifyScope: "affected",
        // Stop runs those affected tests itself; the agent only fixes failures.
        stopVerify: "auto",
        // Point the agent at the relevant code (CCE + graph) instead of letting it grep.
        promptContext: "auto",
        // One instruction per request: act directly, ask first, or get scope approved in-turn.
        promptTriage: "auto",
    },
  }), null, 2) + "\n";
}

// ---------------------------------------------------------------------------
// Source / validation classification
// ---------------------------------------------------------------------------

const SOURCE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java",
  ".rb", ".php", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".swift", ".kt",
  ".scala", ".sql", ".vue", ".svelte",
]);

/** True for product/source files whose change should be verified — excludes the
 *  intelligence layer, IDE config, and vendored/build output. */
export function isSourceFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (
    normalized.startsWith(".graphward/") ||
    normalized.startsWith(".claude/") ||
    normalized.includes("node_modules/") ||
    normalized.startsWith("dist/") ||
    normalized.startsWith("build/")
  ) {
    return false;
  }
  return SOURCE_EXTENSIONS.has(path.extname(normalized).toLowerCase());
}

/**
 * Whether a shell command *looks* like a check. Retained only as a UX hint: when
 * the agent runs something test-shaped we remind it that a record is what the
 * gate accepts. It is deliberately NOT the gate — see src/verify. The previous
 * gate used exactly this pattern and was satisfied by `rm -rf build`.
 */
const VALIDATION_PATTERN =
  /\b(node\s+--test|deno\s+test|bun\s+test|jest|vitest|mocha|pytest|tox|nox|unittest|eslint|ruff|flake8|pylint|tsc|typecheck|type-check|mypy|pyright|cargo\s+(test|check|clippy)|go\s+(test|vet)|gradle|mvn|rspec|phpunit|dotnet\s+test|npm\s+(test|run\s+\S+)|pnpm\s+\S+|yarn\s+\S+)\b/i;

export function looksLikeValidationCommand(command: string): boolean {
  return VALIDATION_PATTERN.test(command);
}

// ---------------------------------------------------------------------------
// Session-scoped state (pending changes + validation evidence)
// ---------------------------------------------------------------------------

interface SessionState {
  changedFiles: string[];
  validationCommands: string[];
  unavailableValidation?: { identity: string; quote: string; host: HookHost; recordedAt: string };
  /** The exact unverified state Stop last blocked on; blocking it again in the same turn cannot help. */
  stopBlock?: string;
  /** The missing test program this session was already told about. */
  missingRunner?: string;
  /** The session had its first note. Later ones come only with a request for a new feature. */
  guided?: boolean;
  /** Digest of the last "not covered by tests" report, so the same gap is not repeated every turn. */
  reportedGap?: string;
  /** When the user's latest message came (ISO). On hosts that do not report a command's start, what it wrote is newer than this. */
  lookedAt?: string;
  /** Source files this session wrote, with the time (ISO), so another session's shell command is not taken for their writer. */
  editedAt?: Record<string, string>;
  /** Those of them another session's command, running at the same time, may have written. */
  unclear?: string[];
  /** Hosts without a prompt-submit event: digest of the last prompt already observed from a tool event. */
  observedPrompt?: string;
  /** Copilot: the note its prompt hook could not deliver, waiting for the next tool call. */
  pendingNote?: string;
  /** Digest of the last message Stop sent back; some hosts hand it to the prompt hook as if the user wrote it. */
  sentBack?: string;
  /** Failures on these files that were tried once more because the agent's own run had passed. */
  rerun?: { on: string; failures: string[] };
  /** Set when triage sent the latest prompt to the spec/clarify lane; the first edit is reminded once. */
  specPending?: { at: string; lane: string; asked?: boolean; request?: string };
  /** The latest prompt's spec/clarify triage for the whole turn: whether a source edit or a question followed, and whether Stop already sent the agent back. */
  specTurn?: { at: string; lane: string; request?: string; edited?: boolean; asked?: boolean; sentBack?: boolean };
  /** Per edited file: digest of the last edit-audit note, so an unchanged finding is not repeated. */
  auditNotes?: Record<string, string>;
  /** Sub-agent tasks seen in PreToolUse (Task/Agent) and not yet started, oldest first. */
  subagentTasks?: Array<{ type?: string; prompt: string; at: string }>;
  /** Per edited file: digest of the last stale-callers note, so an unchanged finding is not repeated. */
  callerNotes?: Record<string, string>;
  /** The agent's own passing test runs this session (latest last), each bound to the bytes it saw. */
  observedRuns?: import("../verify/observed-run.js").ObservedRun[];
}

const STATE_DIR = ".graphward/.hooks-state";
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

interface ReadOnlySession {
  schemaVersion: 1;
  root: string;
  host: HookHost;
  session: string;
  fingerprint: string;
  eligible: boolean;
}

function readOnlyIdentity(input: HookInput, host: HookHost): string | undefined {
  return typeof input.session_id === "string" && input.session_id.trim() && input.session_id.length <= 4096
    ? digest(JSON.stringify([host, input.session_id])) : undefined;
}

function readOnlyPath(root: string, identity: string): string {
  return path.join(root, STATE_DIR, `readonly-${identity}.json`);
}

async function readOnlyState(root: string, input: HookInput, host: HookHost): Promise<ReadOnlySession | undefined> {
  const identity = readOnlyIdentity(input, host); if (!identity) return undefined;
  try {
    const { checksum, ...state } = JSON.parse(await readFile(readOnlyPath(root, identity), "utf8"));
    if (checksum !== digest(JSON.stringify(state)) || state.schemaVersion !== 1 || state.root !== toCanonicalPath(root) || state.host !== host || state.session !== input.session_id || typeof state.eligible !== "boolean" || !/^[a-f0-9]{64}$/.test(state.fingerprint)) return undefined;
    return state;
  } catch { return undefined; }
}

async function saveReadOnlyState(root: string, identity: string, state: ReadOnlySession): Promise<void> {
  await mkdir(path.join(root, STATE_DIR), { recursive: true });
  await ensureStateGitignored(root);
  const location = readOnlyPath(root, identity); const temporary = `${location}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, JSON.stringify({ ...state, checksum: digest(JSON.stringify(state)) })); await replaceFile(temporary, location); }
  finally { await rm(temporary, { force: true }); }
}

/** Unlike provider indexes, this uses Git's full Stop candidate universe. Errors,
 * unsupported entries, excessive data or races mean no exemption. Local checksums
 * detect corruption; they are not tamper-proof native-host attestations. */
async function stopFingerprint(root: string): Promise<string | undefined> {
  const git = (args: string[]) => new Promise<string>((resolve, reject) => {
    execFile("git", args, { cwd: root, env: hostEnv(), encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
  try {
    const canonicalRoot = toCanonicalPath(root);
    if (toCanonicalPath((await git(["rev-parse", "--show-toplevel"])).trim()) !== canonicalRoot) return undefined;
    const head = (await git(["rev-parse", "HEAD"])).trim();
    const gitDir = canonicalTarget(path.resolve(root, (await git(["rev-parse", "--git-dir"])).trim()));
    const inventory = async () => {
      const files = [...new Set((await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0").filter(file => file && !file.startsWith(".graphward/")))].sort();
      const index = (await git(["ls-files", "--stage", "-z"])).split("\0").filter(record => record && !record.split("\t").slice(1).join("\t").startsWith(".graphward/"));
      if (index.some(record => record.startsWith("160000 "))) throw new Error("Nested repository source coverage is unknown.");
      return { files, index };
    };
    const before = await inventory();
    if (before.files.length > 20_000) return undefined;
    const configFile = (file: string) => /(?:^|\/)(?:package(?:-lock)?\.json|(?:tsconfig|jsconfig)[^/]*\.json|\.gitignore|\.gwignore|\.eiignore|\.gitmodules|[^/]*lock[^/]*|[^/]*\.config\.[cm]?[jt]s)$/.test(file);
    const files = [...new Set([...before.files, ".graphward/gw.config.json", ".graphward/config.json"])].sort();
    let totalBytes = 0;
    const hashes: Array<Array<string | number>> = [];
    for (const file of files) {
      const absolute = path.resolve(root, file);
      const relative = path.relative(canonicalRoot, canonicalTarget(absolute));
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
      try {
        const first = await lstat(absolute);
        if (!first.isFile()) return undefined;
        // Bind other configuration formats and inventory changes by metadata without
        // reading arbitrary private config/assets. Source and known gate config bind bytes.
        if (!isSourceFile(file) && !configFile(file) && !file.startsWith(".graphward/")) {
          hashes.push([file, "metadata", first.mode, first.mtimeMs, first.ctimeMs, first.size, first.ino, first.dev]);
          continue;
        }
        if (first.size > 4 * 1024 * 1024) return undefined;
        totalBytes += first.size; if (totalBytes > 64 * 1024 * 1024) return undefined;
        const bytes = await readFile(absolute); const last = await lstat(absolute);
        if (first.ino !== last.ino || first.dev !== last.dev || first.size !== last.size || first.mtimeMs !== last.mtimeMs || first.ctimeMs !== last.ctimeMs || first.mode !== last.mode || bytes.length !== last.size) return undefined;
        hashes.push([file, digest(bytes), last.mode, last.mtimeMs, last.ctimeMs]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
        hashes.push([file, "missing", 0, 0, 0]);
      }
    }
    if (JSON.stringify(before) !== JSON.stringify(await inventory()) || head !== (await git(["rev-parse", "HEAD"])).trim()) return undefined;
    return digest(JSON.stringify({ root: canonicalRoot, gitDir, head, index: before.index, hashes }));
  } catch { return undefined; }
}

async function startReadOnlySession(root: string, input: HookInput, host: HookHost): Promise<void> {
  if (host === "gemini-cli") return; // only its edits are reported, so the session is not fully tracked
  if ((await loadGwConfig(root)).workflow.mode !== "concise") return;
  const identity = readOnlyIdentity(input, host); if (!identity) return;
  await withLock(root, async () => {
    let exists = false;
    try { await lstat(readOnlyPath(root, identity)); exists = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    // Repeated SessionStart is a resume/collision, never a new baseline.
    const fingerprint = !exists ? await stopFingerprint(root) : undefined;
    await saveReadOnlyState(root, identity, { schemaVersion: 1, root: toCanonicalPath(root), host, session: input.session_id!, fingerprint: fingerprint ?? "0".repeat(64), eligible: !exists && !!fingerprint });
  }, { name: `.readonly-${identity}.lock` });
}

async function notePotentialMutation(root: string, input: HookInput, host: HookHost, effect: ToolEffect): Promise<void> {
  const tool = baseToolName(input.tool_name ?? "");
  const delegated = /(?:spawn_agent|followup_task|send_message|send_input|create_thread|fork_thread|handoff_thread)/.test(tool) || /^(?:Task|Agent|delegate_to_agent)$/i.test(tool);
  const mcp = mcpTool(input.tool_name ?? "");
  const runsChecks = mcp?.server === "graphward" && ["run_gate", "validate_change", "replay_api_snapshot", "capture_api_snapshot", "evaluate_experiment_step"].includes(mcp.tool)
    || effect.kind === "shell" && splitShellSegments(effect.command ?? "")?.some(segment => ["verify", "gate"].includes(graphwardArgs(segment)?.[0] ?? ""));
  const read = effect.kind === "none" || effect.kind === "shell" && effect.command !== undefined && isReadOnlyShellCommand(effect.command);
  if (read && !delegated && !runsChecks) return;
  const identity = readOnlyIdentity(input, host); if (!identity) return;
  await withLock(root, async () => {
    const state = await readOnlyState(root, input, host);
    if (state?.eligible) await saveReadOnlyState(root, identity, { ...state, eligible: false });
  }, { name: `.readonly-${identity}.lock` });
}

function sessionId(input: HookInput): string {
  const raw = input.session_id ?? "default";
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "default";
}

function statePath(root: string, input: HookInput): string {
  return path.join(root, STATE_DIR, `${sessionId(input)}.json`);
}

async function readState(root: string, input: HookInput): Promise<SessionState> {
  try {
    const raw = await readSharedFile(statePath(root, input));
    const parsed = JSON.parse(raw) as Partial<SessionState>;
    return {
      changedFiles: Array.isArray(parsed.changedFiles) ? parsed.changedFiles : [],
      validationCommands: Array.isArray(parsed.validationCommands) ? parsed.validationCommands : [],
      unavailableValidation: parsed.unavailableValidation,
      stopBlock: typeof parsed.stopBlock === "string" ? parsed.stopBlock : undefined,
      missingRunner: typeof parsed.missingRunner === "string" ? parsed.missingRunner : undefined,
      guided: parsed.guided === true,
      reportedGap: typeof parsed.reportedGap === "string" ? parsed.reportedGap : undefined,
      lookedAt: typeof parsed.lookedAt === "string" ? parsed.lookedAt : undefined,
      editedAt: parsed.editedAt && typeof parsed.editedAt === "object" ? parsed.editedAt : undefined,
      unclear: Array.isArray(parsed.unclear) ? parsed.unclear : undefined,
      observedPrompt: typeof parsed.observedPrompt === "string" ? parsed.observedPrompt : undefined,
      pendingNote: typeof parsed.pendingNote === "string" ? parsed.pendingNote : undefined,
      sentBack: typeof parsed.sentBack === "string" ? parsed.sentBack : undefined,
      rerun: parsed.rerun && Array.isArray(parsed.rerun.failures) ? parsed.rerun : undefined,
      specPending: parsed.specPending && typeof parsed.specPending.at === "string" ? parsed.specPending : undefined,
      specTurn: parsed.specTurn && typeof parsed.specTurn.at === "string" ? parsed.specTurn : undefined,
      callerNotes: parsed.callerNotes && typeof parsed.callerNotes === "object" ? parsed.callerNotes : undefined,
      auditNotes: parsed.auditNotes && typeof parsed.auditNotes === "object" ? parsed.auditNotes : undefined,
      subagentTasks: Array.isArray(parsed.subagentTasks) ? parsed.subagentTasks.filter(task => task && typeof task.prompt === "string") : undefined,
      observedRuns: Array.isArray(parsed.observedRuns) ? parsed.observedRuns.filter(run => run && typeof run.command === "string" && run.hashes && typeof run.hashes === "object") : undefined,
    };
  } catch {
    return { changedFiles: [], validationCommands: [] };
  }
}

/**
 * When a spec session was last saved, if that was at or after `at` (an ISO timestamp). The session's
 * own time is compared, not the file's: Linux stamps files with a clock a few milliseconds behind,
 * so a session saved right after the request looked older than it. The file's time only saves
 * reading old sessions.
 */
async function savedSince(file: string, at: string): Promise<string | undefined> {
  try {
    if ((await stat(file)).mtimeMs < Date.parse(at) - 2_000) return undefined;
    const { updatedAt } = JSON.parse(await readFile(file, "utf8")) as { updatedAt?: unknown };
    return typeof updatedAt === "string" && updatedAt >= at ? updatedAt : undefined;
  } catch { return undefined; /* not a session */ }
}

/** True when a spec session's decisions were written at or after `at` (an ISO timestamp). */
async function specSessionSince(root: string, at: string): Promise<boolean> {
  const { SPEC_DIR } = await import("../spec/session.js");
  const { readdir } = await import("node:fs/promises");
  try {
    for (const slug of await readdir(path.join(root, SPEC_DIR))) {
      if (await savedSince(path.join(root, SPEC_DIR, slug, "decisions.json"), at)) return true;
    }
  } catch { /* no specs yet */ }
  return false;
}

/**
 * The latest spec session written at or after `at`, and whether its questions reached the user.
 * `waiting`: something is still open and the user has answered nothing in it since `at`, so the
 * agent opened a session but asked nobody (benchmark round 17, Haiku's vague request, 2 of 2 runs).
 */
async function specSessionState(root: string, at: string): Promise<{ session: import("../spec/session.js").SpecSession; open: boolean; waiting: boolean } | undefined> {
  const { SPEC_DIR, loadSession, nextStep } = await import("../spec/session.js");
  const { readdir } = await import("node:fs/promises");
  let slugs: string[];
  try { slugs = await readdir(path.join(root, SPEC_DIR)); } catch { return undefined; }
  let latest: { slug: string; saved: string } | undefined;
  for (const slug of slugs) {
    const saved = await savedSince(path.join(root, SPEC_DIR, slug, "decisions.json"), at);
    if (saved && (!latest || saved > latest.saved)) latest = { slug, saved };
  }
  if (!latest) return undefined;
  const session = await loadSession(root, latest.slug);
  const open = !session.confirmedAt && !nextStep(session).readyToConfirm;
  const answered = session.nodes.some(node => node.answeredBy === "user" && (node.answeredAt ?? "") >= at);
  return { session, open, waiting: open && !answered };
}

/** One round of questions as the agent should ask them, one per line with its options. */
function roundText(step: import("../spec/session.js").NextStep): string {
  return step.ask.map(question => `- ${question.question} Options: ${question.options.map(option => {
    const label = option.label.replace(/ \(Recommended\)$/, "");
    return option.description && !option.description.startsWith(label) ? `${option.label} (${option.description})` : option.label;
  }).join(" | ")}`).join("\n");
}

/**
 * The user's reply to spec questions the agent put in chat. "Go with your recommendations" or
 * "1a 2b" is no request of its own: triage would call it underspecified and have the agent question
 * the answers. A message that names its own change is left to triage. The agent may also have asked
 * without a session; a spec or clarify turn that ended with no edit was left open either way.
 */
async function specReply(root: string, input: HookInput, text: string): Promise<string | undefined> {
  if (!input.session_id) return undefined;
  const state = await readState(root, input);
  const turn = state.specTurn;
  if (!turn || turn.edited) return undefined;
  const current = await specSessionState(root, turn.at);
  if (current && !current.open) return undefined;
  const { triageRequest, newFeatureIn, answersOpenQuestions } = await import("../aidlc/triage.js");
  // "Ok, next: add dark mode to the settings page" leaves the questions behind.
  if (newFeatureIn(text, { gateOff: true }, true)) return undefined;
  const lane = triageRequest(text, [], { gateOff: true }).lane;
  const plain = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const said = plain(text);
  const picksOption = !!current?.session.nodes.some(node => node.status === "open" && node.options.some(option => {
    const label = plain(option.split(/\s+[—–-]\s+|:\s+/)[0]);
    return label.length > 3 && said.includes(label);
  }));
  // "Better output" is a reply; "Make the drift decision better" is a request of its own, if a vague one.
  const { requestIntent } = await import("../routing/catalog.js");
  const reply = lane === "answer" || lane === "clarify" && requestIntent(text) !== "mutate" || answersOpenQuestions(text, lane);
  if (!reply && !picksOption) return undefined;
  await updateState(root, input, now => ({ ...now, specPending: undefined, specTurn: { ...turn, asked: true } }));
  const own = "If it is a separate request or a question, handle it on its own.";
  if (!current) {
    const request = turn.request ? ` ("${turn.request.replace(/\s+/g, " ").slice(0, 200)}")` : "";
    return `GraphWard: the previous request${request} was left open for the user's answers. If this message answers what you asked, act on it: ask only what is still open, and build once nothing is. Do not ask again what this message settles. ${own}`;
  }
  return `GraphWard: spec session "${current.session.slug}" is waiting for the user's answers. If this message answers them, record them with spec_session (action "answer", slug "${current.session.slug}", each with quote = the user's exact words), then call "next": ask only what is still open, and build once nothing is. Do not ask again what this message settles. ${own}`;
}

/**
 * Starts the spec session for a request the agent began asking about without one: the agent's own
 * questions, the code-grounded suggestions and the contract questions, and returns the first round
 * to ask in their place.
 */
async function startSessionForAsk(root: string, request: string, asked: unknown): Promise<string | undefined> {
  const spec = await import("../spec/session.js");
  const { groundRequest, contractQuestions } = await import("../spec/grounding.js");
  const { RULE_QUESTIONS } = await import("../spec/ask.js");
  const session = await spec.startSession(root, request);
  const resumed = session.nodes.length > 0; // the same request was started before: hand over its next round
  const own = (Array.isArray(asked) ? asked : []).flatMap((item): import("../spec/session.js").CandidateQuestion[] => {
    const question = typeof item?.question === "string" ? item.question.trim() : "";
    // Keep the agent's labels and descriptions as given ("label — description" is how session options
    // carry both); its "(Recommended)" marks the recommended option instead of staying in the label.
    let recommended: number | undefined;
    const options = (Array.isArray(item?.options) ? item.options : []).flatMap((option: unknown) => {
      const raw = typeof option === "string" ? { label: option } : option as { label?: unknown; description?: unknown };
      if (typeof raw?.label !== "string" || !raw.label.trim()) return [];
      const label = raw.label.replace(/\s*\(recommended\)\s*$/i, "").replace(/\s+[—–-]\s+|:\s+/g, ", ").trim();
      const description = typeof raw.description === "string" ? raw.description.trim() : "";
      return [{ text: description ? `${label} — ${description}` : label, recommended: label !== raw.label.trim() }];
    }).slice(0, 4);
    options.forEach((option: { recommended: boolean }, index: number) => { if (option.recommended && recommended === undefined) recommended = index; });
    return question && options.length >= 2 ? [{ category: "behaviour", kind: "decision", question, options: options.map((option: { text: string }) => option.text), ...(recommended !== undefined ? { recommended } : {}) }] : [];
  });
  let suggested: import("../spec/session.js").CandidateQuestion[] = [];
  let files: string[] = [];
  if (!resumed) try {
    const { searchCodeContext } = await import("../providers/cce.js");
    const search = searchCodeContext(root, request, [], { topK: 8 }).then(result => result.chunks.map(chunk => chunk.path));
    files = await Promise.race([search, new Promise<string[]>(resolve => setTimeout(() => resolve([]), 8_000).unref())]);
    suggested = (await groundRequest(root, request, files)).suggested;
  } catch { /* no index: contract questions below still apply */ }
  // The contract questions come first: the graph's "may callers see a change" questions are about
  // files retrieval guessed at, and four of them filled the whole first round in a trial run.
  // The retrieved files ground the behaviour questions (existing messages, settings, record types).
  const contract = resumed ? [] : await contractQuestions(root, request, files, { always: true });
  let current = session;
  for (const candidate of resumed ? own : [...own, ...contract, ...suggested]) {
    try { current = (await spec.addQuestions(root, session.slug, [candidate])).session; } catch { /* one malformed question does not stop the rest */ }
  }
  const step = spec.nextStep(current);
  if (!step.ask.length) return undefined;
  const round = roundText(step);
  return [
    resumed
      ? `GraphWard resumed spec session "${session.slug}" for this request and added your questions. Ask this round instead, in one AskUserQuestion call, as given:`
      : `GraphWard started spec session "${session.slug}" for this request, with your questions and the ones the code raises. Ask this round instead, in one AskUserQuestion call, as given:`,
    round,
    `That round is only the start: together with its answers, add the rules this request leaves open and ask those next. ${RULE_QUESTIONS}`,
    `Then record what the user chose with spec_session (action "answer", slug "${session.slug}"), add follow-ups and skip what does not apply in the same call, and call "next" until readyToConfirm. Never answer for the user.`,
  ].join("\n");
}

/**
 * Once per request: AskUserQuestion after a prompt triaged as spec or clarify, with no spec session
 * started. In the 2026-12 benchmark 7 of 12 agents asked their own questions this way, so the
 * grounded and contract questions never reached the user (requirements drawn out: 0.43–0.57 vs
 * 0.71–1.0 with a session). Sent back once with directions; a second attempt goes through.
 */
async function askReminder(root: string, input: HookInput): Promise<string | undefined> {
  if (!input.session_id) return undefined;
  const state = await readState(root, input);
  const pending = state.specPending;
  if (!pending || pending.asked) return undefined;
  await updateState(root, input, now => ({ ...now, specPending: { ...pending, asked: true } }));
  if (await specSessionSince(root, pending.at)) return undefined;
  // A host still running an MCP server from before spec_session cannot follow the send-back: let it ask.
  const { specSessionAvailable } = await import("../mcp/presence.js");
  if (!await specSessionAvailable(root)) return undefined;
  // Round 4 of the benchmark: agents sent back with directions simply asked again, so the
  // session never started. The hook starts it here and hands over the round to ask instead.
  const started = pending.request ? await startSessionForAsk(root, pending.request, input.tool_input?.questions).catch(() => undefined) : undefined;
  if (started) return started;
  return "GraphWard: not yet. Start a spec_session first (action start, the user's request verbatim). It returns questions grounded in the code, including the contract ones these questions tend to miss (exact output, bad input, empty and failed cases, order and limits). Add your questions to it in the same call, call next, and ask what next returns in one AskUserQuestion. This note appears once; asking again goes through.";
}

/**
 * Once per request: the first source edit after a prompt triaged as an underspecified feature, when
 * no spec session was started or updated since, or one was and its questions never reached the user.
 * - Nothing asked yet: the edit is sent back once with a started session's round (TKT-036), also when
 *   the agent started the session itself and then answered its questions on its own. In round 9b
 *   the same send-back at Stop fixed the wording but cost a second build ($0.22 against $0.15); asking
 *   before the first edit costs no rebuild. The user approves nothing, and the next edit goes through.
 * - The agent already asked (without a session): a note.
 */
async function specReminder(root: string, input: HookInput): Promise<{ message: string; sendBack: boolean } | undefined> {
  if (!input.session_id) return undefined;
  const state = await readState(root, input);
  const pending = state.specPending;
  const turn = state.specTurn;
  if (turn && !turn.asked && !turn.sentBack) {
    await updateState(root, input, now => ({ ...now, specPending: undefined, specTurn: { ...turn, sentBack: true } }));
    const current = await specSessionState(root, turn.at);
    if (current && !current.waiting) return undefined;
    return { message: await sendBackText(root, turn, "edit", current?.session), sendBack: true };
  }
  if (!pending) return undefined;
  await updateState(root, input, now => ({ ...now, specPending: undefined }));
  if (await specSessionSince(root, pending.at)) return undefined;
  return { message: `GraphWard: this is the first edit for a request triaged as ${pending.lane === "spec" ? "a feature it does not fully specify" : "underspecified"}, and no spec_session has been started. Unless the user said to proceed without questions, stop editing and settle the open decisions with the user first (spec_session start → add → next → AskUserQuestion), then continue.`, sendBack: false };
}

/** The send-back for a spec/clarify request nobody was asked about: before the first edit, or at Stop as a backup. */
async function sendBackText(root: string, turn: NonNullable<SessionState["specTurn"]>, when: "edit" | "stop", current?: import("../spec/session.js").SpecSession): Promise<string> {
  const { ASK_IN_CHAT } = await import("../spec/ask.js");
  const what = turn.lane === "spec" ? "a feature it does not fully specify" : "an underspecified change";
  const wording = "including the exact text of every new or changed output line (quote each line as you will print it and ask them to correct the wording)";
  const intro = when === "edit"
    ? `GraphWard: not yet. This request was triaged as ${what}, and nothing has been asked yet. Ask the user before you build, ${wording}, then make the change to their answers. Choosing for them and reporting it afterwards is not asking. Edit again without asking only if the user already said to proceed without questions; say so if they did. ${ASK_IN_CHAT}`
    : `GraphWard: this request was triaged as ${what}, and it was built without asking the user anything. Before you finish, ask the user now and adjust the change to their answers, ${wording}. If the user said to proceed without questions, say so and stop. This send-back happens once. ${ASK_IN_CHAT}`;
  if (current) {
    const { nextStep } = await import("../spec/session.js");
    const step = nextStep(current);
    return step.ask.length
      ? `${intro}\nSpec session "${current.slug}" has these questions open for the user. Ask them as given:\n${roundText(step)}\nThen record what the user chose with spec_session (action "answer", slug "${current.slug}") and call "next". Never answer for the user.`
      : `${intro}\nSpec session "${current.slug}" is open: call spec_session next with that slug, settle what it asks for, and put its questions to the user.`;
  }
  const { specSessionAvailable } = await import("../mcp/presence.js");
  if (!await specSessionAvailable(root)) return `${intro}\nAsk the open decisions in one AskUserQuestion call.`;
  const round = turn.request ? await startSessionForAsk(root, turn.request, undefined).catch(() => undefined) : undefined;
  return round ? `${intro}\n${round}` : `${intro}\nStart a spec_session (action start, the user's request verbatim), call next, and ask what it returns in one AskUserQuestion call.`;
}

/** Records that the spec/clarify-triaged turn edited source or asked the user something. */
async function noteSpecTurn(root: string, input: HookInput, what: "edited" | "asked"): Promise<void> {
  if (!input.session_id) return;
  const state = await readState(root, input);
  if (!state.specTurn || state.specTurn[what]) return;
  await updateState(root, input, now => ({ ...now, specTurn: now.specTurn && { ...now.specTurn, [what]: true } }));
}

/**
 * Once per request, at Stop: a request triaged as an underspecified feature was built without asking
 * the user anything (no AskUserQuestion, no spec session). In spec round 9 both spec-lane agents
 * ignored the lane and the first-edit note and shipped wording the maintainers had rejected, while a
 * plain agent that asked got it right. The agent is sent back to ask; the user approves nothing, and
 * a second Stop goes through. Since TKT-036 the first edit is sent back instead; this is the backup
 * for edits the pre-edit check could not see (a write hidden in a script file, a host without it).
 */
async function specSendBack(root: string, input: HookInput): Promise<string | undefined> {
  if (!input.session_id) return undefined;
  const state = await readState(root, input);
  const turn = state.specTurn;
  if (!turn || turn.sentBack || !turn.edited || turn.asked) return undefined;
  await updateState(root, input, now => ({ ...now, specPending: undefined, specTurn: { ...turn, sentBack: true } }));
  const current = await specSessionState(root, turn.at);
  if (current && !current.waiting) return undefined;
  return sendBackText(root, turn, "stop", current?.session);
}

async function writeState(root: string, input: HookInput, state: SessionState): Promise<void> {
  const dir = path.join(root, STATE_DIR), file = statePath(root, input);
  await mkdir(dir, { recursive: true });
  await ensureStateGitignored(root);
  // Written aside and moved into place: a hook reading at this moment must not find half a file.
  const aside = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  try { await writeFile(aside, JSON.stringify(state), "utf8"); await replaceFile(aside, file); }
  catch { await rm(aside, { force: true }).catch(() => {}); await writeFile(file, JSON.stringify(state), "utf8"); }
}

const stateWrites = new Map<string, Promise<void>>();
/**
 * Changes the session's state as it is now. Hooks of one session run at the same time (parallel tool
 * calls, sub-agents, a Stop that waits minutes for tests), so what a hook read at its start is old by
 * the time it writes. Calls in this process take turns, and so do separate hook processes; one that
 * waits too long goes ahead, since a lost entry is better than a lost answer.
 */
async function updateState(root: string, input: HookInput, change: (now: SessionState) => SessionState): Promise<void> {
  const file = statePath(root, input);
  const turn = (stateWrites.get(file) ?? Promise.resolve()).then(async () => {
    const apply = async () => writeState(root, input, change(await readState(root, input)));
    let release: (() => Promise<void>) | undefined;
    try { release = await acquireLock(root, { directory: path.join(root, STATE_DIR), name: `${path.basename(file, ".json")}.lock`, timeoutMs: 1_500, retryIntervalMs: 10 }); } catch { /* go ahead */ }
    try { await apply(); } finally { await release?.().catch(() => {}); }
  });
  const settled = turn.catch(() => {});
  stateWrites.set(file, settled);
  try { await turn; } finally { if (stateWrites.get(file) === settled) stateWrites.delete(file); }
}

async function unavailableIdentity(root: string, input: HookInput, config: HookConfig, host: HookHost): Promise<string | undefined> {
  if (config.unavailableValidationPolicy !== "allow-explicit" || !input.session_id || config.verifyCommands.length) return undefined;
  const verification = await import("../verify/index.js");
  if ((await verification.detectCheckCommands(root)).length) return undefined;
  const state = await readState(root, input);
  const files = (await verification.isGitWorkTree(root) ? await verification.changedFiles(root) : await verification.withinNonGitScope(root, state.changedFiles)).filter(isSourceFile);
  return digest(JSON.stringify([host, input.session_id, await verification.verificationScopeIdentity(root, files)]));
}

/** Keep ephemeral session state out of version control in the target repo. */
async function ensureStateGitignored(root: string): Promise<void> {
  const gitignorePath = path.join(root, ".graphward", ".gitignore");
  let existing = "";
  try { existing = await readFile(gitignorePath, "utf8"); } catch { /* new file */ }
  if (!existing.includes(".hooks-state/")) {
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    await writeFile(gitignorePath, existing + prefix + ".hooks-state/\n", "utf8");
  }
}

// ---------------------------------------------------------------------------
// Decision constructors + per-host output formatting
// ---------------------------------------------------------------------------

const context = (message: string): HookDecision => ({ kind: "context", message });
const deny = (message: string): HookDecision => ({ kind: "deny", message });
const block = (message: string): HookDecision => ({ kind: "block", message });
const notice = (message: string): HookDecision => ({ kind: "notice", message });

/** Translate a neutral decision into the concrete hook output contract of the host. */
function formatDecision(host: HookHost, event: HookEvent, decision: HookDecision, input: HookInput = {}): HookResult {
  if (host === 'antigravity' || host === 'antigravity-cli') {
    // Antigravity requires `decision` on every PreToolUse answer and treats a failed hook as a
    // block, so even "allow" is spelled out. Stop continues only on `decision: "continue"`;
    // SessionStart and PreInvocation inject steps. PostToolUse can only replace the tool's output,
    // so a note is added below it; versions that do not send the output get none.
    if (event === 'pre-tool-use') return { exitCode: 0, stdout: JSON.stringify(decision.kind === 'deny' ? { decision: 'deny', reason: decision.message } : { decision: 'allow' }) };
    if (decision.kind === 'block') return { exitCode: 0, stdout: JSON.stringify({ decision: 'continue', reason: decision.message }) };
    if (decision.kind === 'context' && event === 'user-prompt-submit') return { exitCode: 0, stdout: JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: decision.message } }] }) };
    if (decision.kind === 'context' && event === 'post-tool-use' && typeof input.tool_output === 'string') return { exitCode: 0, stdout: JSON.stringify({ overwriteResult: [input.tool_output, decision.message].filter(Boolean).join('\n\n') }) };
    if (decision.kind === 'context' && event === 'session-start') return { exitCode: 0, stdout: JSON.stringify({ injectSteps: [{ ephemeralMessage: decision.message }] }) };
    return { exitCode: 0, stdout: '{}' };
  }
  if (decision.kind === "allow") return host === 'cursor' && event === 'pre-tool-use' ? { exitCode: 0, stdout: JSON.stringify({ permission: 'allow' }) } : host === 'cursor' && event === 'user-prompt-submit' ? { exitCode: 0, stdout: JSON.stringify({ continue: true }) } : { exitCode: 0 };
  const message = decision.message ?? "";
  if (host === "github-copilot") {
    // Camel-case events answer with top-level fields; a progress line is what the CLI shows the user.
    if (decision.kind === "context") return { exitCode: 0, stdout: JSON.stringify({ additionalContext: message }) };
    if (decision.kind === "block") return { exitCode: 0, stdout: JSON.stringify({ decision: "block", reason: message }) };
    return { exitCode: 0, stdout: JSON.stringify({ type: "progress", message }) };
  }
  if (decision.kind === "notice") return host === "cursor" ? { exitCode: 0 } : { exitCode: 0, stdout: JSON.stringify({ systemMessage: message }) };

  if (host === "cursor") {
    // Cursor: permission hooks use { permission, agent_message }; stop uses followup_message.
    switch (decision.kind) {
      case "context":
        return {
          exitCode: 0,
          // preToolUse documents no context field, so the note rides on agent_message; sessionStart,
          // beforeSubmitPrompt (seen in Cursor 3.36, not documented) and postToolUse take `additional_context`.
          stdout: JSON.stringify(
            event === "pre-tool-use" ? { permission: "allow", agent_message: message } : { ...(event === "user-prompt-submit" ? { continue: true } : {}), additional_context: message },
          ),
        };
      case "deny":
        return { exitCode: 0, stdout: JSON.stringify({ permission: "deny", agent_message: message }) };
      case "block":
        return { exitCode: 0, stdout: JSON.stringify({ followup_message: message }) };
    }
  }

  // Claude Code, Codex, Command Code and Gemini CLI share this contract; Gemini has its own event names.
  const hookEventName = host === "gemini-cli" && event === "post-tool-use" ? "AfterTool" : host === "gemini-cli" && event === "user-prompt-submit" ? "BeforeAgent" : { "session-start": "SessionStart", "user-prompt-submit": "UserPromptSubmit", "pre-tool-use": "PreToolUse", "post-tool-use": "PostToolUse", stop: "Stop", "subagent-start": "SubagentStart" }[event];
  switch (decision.kind) {
    case "context":
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName,
            additionalContext: message,
          },
        }),
      };
    case "deny":
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: message },
        }),
      };
    case "block":
      return { exitCode: 0, stdout: JSON.stringify({ decision: "block", reason: message }) };
  }
  return { exitCode: 0 };
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------

async function onSessionStart(root: string, input: HookInput, config: HookConfig, host: HookHost): Promise<HookDecision> {
  // After compaction the session goes on: keep its state (the spec turn, observed test runs) and
  // give back what the summary may have lost. Resetting here used to drop the spec turn mid-task.
  if (input.source === "compact") {
    if (config.compactState === "off") return ALLOW;
    const { taskStateNote } = await import("./task-state.js");
    const note = await taskStateNote(root, input.session_id, isSourceFile).catch(() => undefined);
    return note ? context(note) : ALLOW;
  }
  await startReadOnlySession(root, input, host).catch(() => {});
  await clearOldCommandStarts(root).catch(() => {});
  // Fresh session: clear any stale evidence from a previous session id collision. A resumed one keeps
  // the spec questions it left with the user: their next message is the reply. Its test evidence
  // still goes, since files may have changed in between.
  const waiting = input.source === "resume" ? (await readState(root, input)).specTurn : undefined;
  await writeState(root, input, { changedFiles: [], validationCommands: [], ...(waiting ? { specTurn: waiting } : {}) }).catch(() => {});

  // A handoff the user loaded (`graphward handoff load`): the next agent starts from it.
  const handoff = existsSync(path.join(root, ".graphward/flight/received-handoff.json"))
    ? await import("../flight/portable.js").then(module => module.receivedHandoffNote(root)).catch(() => undefined)
    : undefined;

  // The stale-document summary cost ~300 ms and several hundred tokens per session, and agents
  // were told to re-verify docs they never needed. It is shown only in strict mode now.
  if (!config.blockStaleEdits) {
    if (handoff) return context(handoff);
    if (existsSync(path.join(root, ".graphward/knowledge-base"))) return ALLOW;
    // Shown to the user, once a day per project, and never put in the agent's context: agents
    // never acted on it (a short session cannot run the initializer), and as context it cost ~40
    // tokens in every fresh session (benchmark rounds 16 and 17).
    const nudged = path.join(root, ".graphward/.hooks-state/init-nudge");
    try { if (Date.now() - (await stat(nudged)).mtimeMs < 24 * 3_600_000) return ALLOW; } catch { /* never shown */ }
    try { await mkdir(path.dirname(nudged), { recursive: true }); await writeFile(nudged, new Date().toISOString()); } catch { /* best effort */ }
    return notice("GraphWard: this project has no persisted intelligence yet. Ask the agent to run `initialize-graphward` once, so later sessions reuse it instead of re-exploring.");
  }
  const report = await computeFreshness(root, config.freshnessThreshold);
  if (report.scores.length === 0) {
    // No intelligence initialized — nudge, but never block.
    return context(
      ["GraphWard: no persisted intelligence found. Run `initialize-graphward` to document this codebase so future work reuses it instead of re-exploring.", handoff].filter(Boolean).join("\n"),
    );
  }

  // Uncited documents are missing evidence, not proven drift; list them separately so the
  // agent sees which artifacts actually disagree with current source.
  const stale = report.scores.filter((s) => s.action !== "none" && s.status !== "unverifiable").sort((a, b) => a.score - b.score);
  const uncited = report.scores.filter((s) => s.status === "unverifiable");
  const lines = [
    `GraphWard — freshness: ${report.driftDecision} (threshold ${report.threshold}).`,
    `${report.scores.length} intelligence docs; ${stale.length} stale against current source${uncited.length ? `, ${uncited.length} without checkable citations` : ""}.`,
  ];
  if (stale.length > 0) {
    const top = stale.slice(0, 5).map((s) => `  - ${s.docPath} (score ${s.score}, ${s.action})`);
    lines.push("Stale artifacts:", ...top);
    lines.push("Verify these against source before relying on them; run `sync-graphward` to refresh.");
  } else {
    lines.push("All checkable intelligence is fresh — prefer it over re-reading source.");
  }
  if (handoff) lines.push(handoff);
  return context(lines.join("\n"));
}

async function onPreToolUse(root: string, input: HookInput, config: HookConfig, host: HookHost): Promise<HookDecision> {
  if (input.tool_name === "AskUserQuestion") {
    await noteSpecTurn(root, input, "asked").catch(() => {});
    const reminder = await askReminder(root, input).catch(() => undefined);
    return reminder ? deny(reminder) : ALLOW;
  }
  const effect = toolEffect(input);
  // Persist before any allow/deny/foreign-workspace branch: a failed or restored edit
  // still makes session provenance uncertain. The host remains the permission owner.
  await notePotentialMutation(root, input, host, effect);
  if (effect.kind === "shell" && !(effect.command !== undefined && isReadOnlyShellCommand(effect.command))) await noteCommandStart(root, input).catch(() => {});
  if (effect.kind === "none") return ALLOW;
  if (effect.kind === "shell" && effect.command !== undefined && isReadOnlyShellCommand(effect.command)) return ALLOW;

  // hooks.taskGate unset or "off": no task gate; the host's own permissions decide.
  if (isGated(config) && config.requireTaskReadiness && existsSync(path.join(root, '.graphward/install-manifest.json'))) {
    // GraphWard governs this project only. A session or command working directory outside
    // it (another workspace root, another repo) is left to the host's own permissions; one
    // inside it (Antigravity run_command with Cwd=backend/) is this project.
    const allPaths = effect.kind === "edit" ? effect.paths : [];
    for (const file of allPaths) {
      const lexical = path.relative(path.resolve(root), path.resolve(root, file));
      if (lexical !== ".." && !lexical.startsWith(`..${path.sep}`) && !path.isAbsolute(lexical) && !isInsideProject(root, file)) return deny(`Mutation target resolves outside this project through a symlink: ${file}`);
    }
    const toolCwd = input.tool_input?.Cwd ?? input.tool_input?.cwd ?? input.tool_input?.workdir;
    const hasProjectTarget = allPaths.some(file => isInsideProject(root, file));
    if (!hasProjectTarget && (input.cwd && !isInsideProject(root, input.cwd) || typeof toolCwd === "string" && !isInsideProject(root, toolCwd))) return ALLOW;
    // File edits that target nothing inside the project root (agent memory, scratch files,
    // other repos) are left to the host instead of being denied as "outside confirmed scope".
    const paths = allPaths.filter(file => isInsideProject(root, file));
    if (allPaths.length > 0 && paths.length === 0) return context(`GraphWard: ${allPaths.join(", ")} is outside this project; not governed by the task gate.`);
    const reportingOnly = effect.kind === "edit" && paths.length > 0 && paths.every(file => {
      const isReport = (relative: string) => /^\.graphward\/(?:reports|handoffs)\//.test(relative.replace(/\\/g, "/"));
      return isReport(path.relative(path.resolve(root),path.resolve(root,file))) && isReport(path.relative(toCanonicalPath(root),canonicalTarget(path.resolve(root,file))));
    });
    let readiness = await checkTaskReadiness(root, { host, sessionId: input.session_id, files: paths, ...(reportingOnly ? { stage: "requirements" as const } : {}) });
    let autoNote = "";
    // hooks.taskGate = "auto-low-risk" | "auto": scope the request from the user's own prompt
    // to the files being edited, instead of sending the agent through propose -> prepare first.
    const shellTargets = effect.kind === "shell" && effect.command !== undefined ? (inPlaceEditTargets(effect.command) ?? scriptWriteTargets(effect.command))?.filter(file => isInsideProject(root, path.resolve(root, file))) : undefined;
    const autoTargets = effect.kind === "edit" ? paths : shellTargets ?? [];
    if (!readiness.ready && autoTargets.length && !reportingOnly && (config.taskGate === "auto-low-risk" || config.taskGate === "auto")) {
      const auto = await autoScopeForEdit(root, host, input.session_id ?? "", autoTargets);
      if (auto.ok) {
        readiness = await checkTaskReadiness(root, { host, sessionId: input.session_id, files: autoTargets });
        if (readiness.ready) autoNote = auto.created ? `GraphWard scoped task ${auto.taskId} from the user's request to the edited file(s); later edits extend it automatically.` : "";
      } else autoNote = ` Automatic scoping did not apply: ${auto.reason}.`;
    }
    if (!readiness.ready && input.facts) input.facts.held = "approval";
    if (!readiness.ready) return deny(`GraphWard task readiness blocked this mutation: ${readiness.blockers.join(' ')}${autoNote}. Discover → clarify → confirm scope → prepare_task_context → implement → validate.`);
    if (autoNote) return context(autoNote);
    if (effect.kind === "edit" && !paths.length) return deny('Mutation payload does not expose a supported target.');
  }

  if (effect.kind === "shell") {
    // Agents also edit through the shell (python/sed/heredocs). In the 2026-12 spec benchmark one
    // skipped the questions that way, so a shell write to a source file gets the same reminder.
    // The loose reading is fine here: at worst it adds one note while a spec is pending.
    const writes = effect.command !== undefined ? likelyShellWriteTargets(effect.command) : [];
    const source = writes.filter(file => isInsideProject(root, path.resolve(root, file)) && isSourceFile(path.relative(root, path.resolve(root, file)).replace(/\\/g, "/")));
    if (source.length) await noteSpecTurn(root, input, "edited").catch(() => {});
    const reminder = source.length ? await specReminder(root, input).catch(() => undefined) : undefined;
    if (reminder?.sendBack && input.facts) input.facts.held = "questions";
    return reminder ? (reminder.sendBack ? deny(reminder.message) : context(reminder.message)) : ALLOW;
  }
  if (effect.kind !== "edit") return ALLOW;
  const targetPath = input.tool_input?.file_path ?? effect.paths[0];
  if (!targetPath || !isInsideProject(root, targetPath)) return ALLOW;
  const rel = path.relative(toCanonicalPath(root), canonicalTarget(path.resolve(root, targetPath))).replace(/\\/g, "/");
  if (!isSourceFile(rel)) return ALLOW; // editing docs/config/intelligence is always fine
  await noteSpecTurn(root, input, "edited").catch(() => {});
  const reminder = await specReminder(root, input).catch(() => undefined);
  if (reminder?.sendBack) { if (input.facts) input.facts.held = "questions"; return deny(reminder.message); }
  // Per-edit "documentation is stale" notes repeated five lines on every edit and the agent
  // learned to ignore them. Only strict mode (blockStaleEdits) still checks freshness here.
  if (!config.blockStaleEdits) {
    if (config.editContext === "off") return reminder ? context(reminder.message) : ALLOW;
    // A comment-only edit (a typo fix) cannot break an importer or a test: no edit context.
    const toolInput = input.tool_input as { old_string?: unknown; new_string?: unknown; replace_all?: unknown; edits?: unknown } | undefined;
    const proposed = Array.isArray(toolInput?.edits) ? toolInput.edits as Array<{ old_string?: unknown; new_string?: unknown; replace_all?: unknown }> : toolInput && "old_string" in toolInput ? [toolInput] : [];
    if (proposed.length && await (await import("../verify/trivial-change.js")).proposedEditIsCommentOnly(root, rel, proposed).catch(() => false)) return reminder ? context(reminder.message) : ALLOW;
    const { editContextFor } = await import("./edit-context.js");
    const note = await editContextFor(root, rel, sessionId(input)).catch(() => undefined);
    const message = [reminder?.message, note].filter(Boolean).join("\n\n");
    return message ? context(message) : ALLOW;
  }

  // Non-strict mode only reports documents describing this file, so only score those;
  // the full scan (one git lookup per cited source per document) cost ~2s per edit.
  const report = await computeFreshness(root, config.freshnessThreshold, config.blockStaleEdits ? {} : { citing: rel });
  if (report.scores.length === 0 || report.driftDecision === "Proceed") return ALLOW;

  const stale = report.scores.filter((s) => s.action !== "none" && s.status !== "unverifiable").sort((a, b) => a.score - b.score);
  // Only interrupt with documents that actually describe the file being edited;
  // repeating the global stale list on every edit is noise the agent learns to ignore.
  const relevant = stale.filter((s) => s.staleSources.some((source) => source.file === rel) || s.deletedSources.includes(rel));
  const strict = config.blockStaleEdits && report.driftDecision === "Block implementation";
  const listed = strict && relevant.length === 0 ? stale : relevant;
  if (listed.length === 0) return ALLOW;
  const detail = [
    strict ? `GraphWard flags stale documentation (${report.driftDecision}).` : `GraphWard: documentation describing ${rel} is stale; verify it against source before relying on it.`,
    "Affected artifacts:",
    ...listed.slice(0, 5).map((s) => `  - ${s.docPath} (score ${s.score})`),
    `Sync with \`sync-graphward\` (or \`${runtimeCommand()} freshness .\`) after this change.`,
  ].join("\n");

  if (strict) return deny(detail);
  return context(detail);
}

async function onPostToolUse(root: string, input: HookInput, host: HookHost): Promise<HookDecision> {
  await notePotentialMutation(root, input, host, toolEffect(input));
  const tool = input.tool_name ?? "";
  const state = await readState(root, input);
  // What this call adds to the session's state; applied at the end to the state as it is then.
  const added: { callerNotes: Record<string, string>; auditNotes: Record<string, string>; validation?: string; observed?: import("../verify/observed-run.js").ObservedRun } = { callerNotes: {}, auditNotes: {} };

  // Edits are still recorded, but only as a hint for messaging. The Stop gate
  // derives the real change set from git, so edits this matcher never sees
  // (sed -i, patch, a subagent) are still covered.
  const shell = SHELL_TOOLS.test(baseToolName(tool));
  const byShell = await shellEditedFiles(root, input, state, shell).catch(() => ({ files: [], unclear: [] }));
  const edits = [...new Set([...editedFiles(root, input), ...byShell.files])];
  const sources = edits.filter(isSourceFile);
  for (const rel of sources) if (!state.changedFiles.includes(rel)) state.changedFiles.push(rel);
  if (input.facts && sources.length) Object.assign(input.facts, { edited: sources.map(file => digest(file).slice(0, 8)), ...(shell ? { shell: true } : {}) });
  const editedAt = new Date().toISOString();
  if (shell) {
    const command = input.tool_input?.command ?? "";
    if (command && looksLikeValidationCommand(command)) {
      added.validation = command.slice(0, 200);
      added.observed = await observePassingRun(root, command, input.tool_response, state).catch(() => undefined);
    }
  }
  // Start the affected tests once the edits go quiet, so Stop usually finds them done.
  if (edits.length && state.changedFiles.length) await startEarlyVerify(root).catch(() => {});

  // An edit that removed a function or changed its parameters: list the callers it left behind.
  const notes: string[] = [];
  const settings = edits.length ? await loadHookConfig(root) : {} as HookConfig;
  const noted = sources.slice(0, MAX_NOTED_FILES), started = Date.now();
  const callers = noted.some(file => /\.(?:[cm]?[jt]sx?|py)$/.test(file)) && settings.callerCheck !== "off" ? await (async () => {
    const { staleCallNotes } = await import("./signature-guard.js");
    const { loadGraph } = await import("./edit-context.js");
    return staleCallNotes(root, noted, await loadGraph(root) as never);
  })().catch(() => undefined) : undefined;
  for (const edited of noted) {
    if (callers) {
      const { text: found, key = "" } = callers.get(edited) ?? {};
      if ((state.callerNotes?.[edited] ?? "") !== key) {
        added.callerNotes[edited] = key;
        if (found) { notes.push(found); if (input.facts) input.facts.callers = true; }
      }
    }
    // The model-free audit rules on the lines this edit changed (TKT-037).
    // A codemod can write many files: the agent waits for this, so the later ones are left to the end of the turn.
    if (/\.(?:[cm]?[jt]sx?)$/.test(edited) && settings.editAudit !== "off" && Date.now() - started < 3_000) {
      const { editAuditNote } = await import("./edit-audit.js");
      const found = await editAuditNote(root, edited).catch(() => undefined);
      const key = found ? digest(found) : "";
      if ((state.auditNotes?.[edited] ?? "") !== key) {
        added.auditNotes[edited] = key;
        if (found) notes.push(found);
      }
    }
  }

  if (edits.length || added.validation || added.observed) await updateState(root, input, now => ({
    ...now,
    changedFiles: [...new Set([...now.changedFiles, ...sources])],
    ...(edits.length ? { editedAt: Object.fromEntries([...Object.entries(now.editedAt ?? {}).filter(([file]) => !sources.includes(file)), ...sources.map(file => [file, editedAt] as const)].slice(-200)), unclear: [...(now.unclear ?? []).filter(file => !sources.includes(file)), ...byShell.unclear].slice(-200) } : {}),
    ...(added.validation && !now.validationCommands.includes(added.validation) ? { validationCommands: [...now.validationCommands, added.validation] } : {}),
    ...(added.observed ? { observedRuns: [...(now.observedRuns ?? []), added.observed].slice(-5) } : {}),
    callerNotes: { ...now.callerNotes, ...added.callerNotes },
    auditNotes: { ...now.auditNotes, ...added.auditNotes },
  })).catch(() => {});
  return notes.length ? context(notes.join("\n")) : ALLOW; // tracking is otherwise invisible
}

/**
 * The agent's own test run, when the host shows it passed: bound to the changed source files' bytes
 * at that moment. Stop reuses it instead of running the same tests again (see verify/observed-run.ts).
 */
async function observePassingRun(root: string, command: string, response: unknown, state: SessionState): Promise<import("../verify/observed-run.js").ObservedRun | undefined> {
  const observed = await import("../verify/observed-run.js");
  if (!observed.responseSucceeded(response) || !observed.testSummaryPassed(observed.responseText(response))) return undefined;
  const verify = await import("../verify/index.js");
  // Configuration files too: a run of the whole suite before one of them changed says nothing about it.
  const files = await verify.isGitWorkTree(root) ? await verify.changedFiles(root) : state.changedFiles;
  return { command: command.slice(0, 2000), hashes: await verify.hashFiles(root, files), at: new Date().toISOString() };
}

/** Test depths and time budget the Stop hook verifies with; the early run uses the same. */
export function stopRunSettings(config: HookConfig): { fullDepth: number; directDepth: number; budget: number; focus: boolean } {
  const fullDepth = typeof config.affectedTestDepth === "number" ? config.affectedTestDepth : 2;
  const directDepth = Math.min(fullDepth, typeof config.stopTestDepth === "number" && config.stopTestDepth >= 1 ? config.stopTestDepth : 1);
  const budget = typeof config.stopVerifyTimeoutMs === "number" && config.stopVerifyTimeoutMs > 0 ? config.stopVerifyTimeoutMs : DEFAULT_STOP_VERIFY_MS;
  // hooks.stopTestDepth set to the full depth asks for every affected test at Stop.
  const focus = !(typeof config.stopTestDepth === "number" && config.stopTestDepth >= fullDepth);
  return { fullDepth, directDepth, budget, focus };
}

/** What Stop would run for `candidates`: direct tests first, the whole selection when a file has none. */
export async function stopPlan(root: string, candidates: string[], config: HookConfig, changed?: string[]): Promise<StopPlan> {
  const verify = await import("../verify/index.js");
  const { fullDepth, directDepth, focus } = stopRunSettings(config);
  const required = config.verifyCommands.length > 0 ? config.verifyCommands : await verify.requiredCheckCommands(root);
  changed ??= await stopChanges(root, candidates);
  const planAt = verify.affectedRunPlanner(root, required, changed);
  let depth = directDepth;
  let plan = await planAt(depth, focus);
  if (!plan.ok && depth < fullDepth) { depth = fullDepth; plan = await planAt(depth, focus); }
  if (!plan.ok) {
    // One config file or untested file must not keep the other files' tests from running. The direct
    // tests come first here too, where looking further would leave the same files without a test.
    const left = (tried: typeof plan) => tried.ok && tried.selection.uncovered ? JSON.stringify(Object.values(tried.selection.uncovered).flat().sort()) : undefined;
    const full = await planAt(depth, focus, [], true), direct = directDepth < depth ? await planAt(directDepth, focus, [], true) : full;
    if (left(direct) !== undefined && left(direct) === left(full)) { plan = direct; depth = directDepth; } else plan = full;
  }
  return { plan, depth, required, changed };
}
type StopPlan = { plan: import("../verify/index.js").AffectedRunPlan; depth: number; required: string[]; changed: string[] };

/** What Stop looks at: the source files to verify and every other file changed since HEAD. */
async function stopChanges(root: string, candidates: string[]): Promise<string[]> {
  const verify = await import("../verify/index.js");
  return await verify.isGitWorkTree(root) ? (await verify.changedFiles(root)).filter(file => !isSourceFile(file) || candidates.includes(file)) : candidates;
}

/** The agent's own passing runs of this session that saw today's bytes, latest first. */
async function runsOnTheseBytes(root: string, state: SessionState, candidates: string[]): Promise<import("../verify/observed-run.js").ObservedRun[]> {
  if (!state.observedRuns?.length) return [];
  const current = await (await import("../verify/index.js")).hashFiles(root, candidates);
  return [...state.observedRuns].reverse().filter(run => candidates.every(file => run.hashes[file] === current[file]));
}

const MAX_RERUNS = 3;
const NO_RUNS: OwnRuns = { runs: [], covers: false };
interface OwnRuns { runs: import("../verify/observed-run.js").ObservedRun[]; covers: boolean; contradicts?: SessionState["rerun"] }
/**
 * The agent's own passing runs next to the last run on record, when that failed on these same bytes.
 * A pass from before the failure proves nothing about the tests in it. One of the same tests since
 * then says that the cause may be gone: a package was installed, a service started. If it `covers`
 * all of them, that settles it. If it only `contradicts`, the tests run again, but once for each
 * failure: a test that passes only in the agent's own environment would otherwise block every time.
 */
async function ownRunsAgainstLast(root: string, state: SessionState, candidates: string[]): Promise<OwnRuns> {
  const runs = await runsOnTheseBytes(root, state, candidates);
  if (!runs.length) return { runs, covers: false };
  const verify = await import("../verify/index.js");
  const last = (await verify.readRecords(root)).find(record => record.origin !== "background");
  if (last?.verdict !== "fail" || !last.affectedSelection || !(await verify.sameInputs(root, last, await stopChanges(root, candidates)))) return { runs, covers: false };
  const { commandCovers, testsAlreadyPassed } = await import("../verify/observed-run.js");
  const { tests, replacements, uncovered } = last.affectedSelection, commands = last.commands.map(run => run.command);
  const since = runs.filter(run => run.at > last.createdAt);
  if (!uncovered && since.some(run => commandCovers(root, run.command, { commands, tests, replacements }, last.requiredCommands ?? commands, verify.isLintCommand))) return { runs: since, covers: true };
  // The early run works beside the agent; two test runs at once can disturb each other.
  const passed = (last.origin === "early" ? runs : since).flatMap(run => testsAlreadyPassed(root, run.command, { commands, tests }));
  if (!passed.length) return { runs: since, covers: false };
  const on = digest(JSON.stringify(last.files)), failure = digest((last.commands.find(run => run.exitCode !== 0)?.outputTail ?? "").split("\n").filter(line => /\bnot ok\b|[✖✕×]|\bFAIL|Error\b/.test(line)).join("\n").replace(/[\d.]+/g, ""));
  const before = state.rerun?.on === on ? state.rerun.failures : [];
  return { runs: since, covers: false, contradicts: before.includes(failure) || before.length >= MAX_RERUNS ? undefined : { on, failures: [...before, failure] } };
}

/**
 * What the agent's own passing runs this session, on today's bytes, are worth: whether one covers
 * everything Stop would run, and otherwise which of Stop's test files need not run again.
 */
async function observedRunCovers(root: string, fresh: import("../verify/observed-run.js").ObservedRun[], { plan, depth, required, changed }: StopPlan, config: HookConfig): Promise<{ covers: boolean; passed: string[] }> {
  if (!fresh.length || !plan.ok) return { covers: false, passed: [] };
  const verify = await import("../verify/index.js");
  const { commandCovers, testsAlreadyPassed } = await import("../verify/observed-run.js");
  // Where the plan leaves part of the change out, only the project's own whole test command says more
  // than the plan, and only when nothing at all changed since.
  const whole = plan.selection.uncovered ? await verify.hashFiles(root, [...new Set([...changed, ...fresh.flatMap(run => Object.keys(run.hashes))])]) : undefined;
  const ownTests = Object.fromEntries(Object.keys(plan.selection.replacements ?? {}).map(test => [test, test]));
  const covers = whole
    ? fresh.some(run => Object.entries(whole).every(([file, hash]) => run.hashes[file] === hash) && commandCovers(root, run.command, { commands: required, tests: [], replacements: ownTests }, required, verify.isLintCommand))
    : fresh.some(run => commandCovers(root, run.command, { commands: plan.commands, tests: plan.selection.tests, replacements: plan.selection.replacements }, required, verify.isLintCommand));
  if (covers && !whole && (depth < stopRunSettings(config).fullDepth || plan.selection.focusedFrom)) await startWiderRun(root, required, changed, stopRunSettings(config).fullDepth, plan.selection.tests).catch(() => {});
  return { covers, passed: covers ? [] : [...new Set(fresh.flatMap(run => testsAlreadyPassed(root, run.command, { commands: plan.commands, tests: plan.selection.tests })))] };
}

const EARLY_DISABLED = () => process.env.GRAPHWARD_NO_BACKGROUND_VERIFY === "1" || (!!process.env.NODE_TEST_CONTEXT && process.env.GRAPHWARD_BACKGROUND_VERIFY !== "1");

/**
 * After an edit, a detached `gw verify` (origin "early") waits until the edits go quiet and then runs
 * exactly what Stop would. Every edit starts one; all but the last find newer bytes and exit.
 */
async function startEarlyVerify(root: string): Promise<void> {
  if (EARLY_DISABLED()) return;
  const config = await loadHookConfig(root);
  if (config.stopVerify !== "auto" || config.verifyScope !== "affected" || config.earlyVerify === "off" || !config.requireValidationOnStop) return;
  const verify = await import("../verify/index.js");
  const invocation = resolveRuntimeInvocation();
  const child = spawn(invocation.command, [...invocation.args, "verify", root], { cwd: backgroundCwd(), detached: true, windowsHide: true, stdio: "ignore", env: backgroundEnv(root, { [verify.VERIFY_ORIGIN_ENV]: "early" }) });
  child.on("error", () => {});
  child.unref();
}

/** How long an early run waits for the edits to stop before it starts. */
export const EARLY_QUIET_MS = 4_000;

/**
 * The early run itself (`gw verify` with GRAPHWARD_VERIFY_ORIGIN=early). Waits for quiet, steps aside
 * for a live run, and skips bytes a passing record already covers.
 */
export async function runEarlyVerify(root: string, quietMs = EARLY_QUIET_MS): Promise<"ran" | "superseded" | "covered" | "unplanned" | "off"> {
  const config = await loadHookConfig(root);
  if (config.stopVerify !== "auto" || config.verifyScope !== "affected" || config.earlyVerify === "off") return "off";
  const verify = await import("../verify/index.js");
  const sources = async () => (await verify.isGitWorkTree(root) ? await verify.changedFiles(root) : []).filter(isSourceFile);
  const before = await verify.hashFiles(root, await sources());
  await new Promise(resolve => setTimeout(resolve, quietMs));
  const files = await sources();
  if (JSON.stringify(await verify.hashFiles(root, files)) !== JSON.stringify(before)) return "superseded";
  // One run at a time: a live run on these bytes decides them; a newer edit's run will follow.
  if (await verify.runningVerification(root)) return "superseded";
  const trivial = await (await import("../verify/trivial-change.js")).commentOnlyChanges(root, files);
  const candidates = files.filter(file => !trivial.has(file));
  if (!candidates.length || (await verify.coverageFor(root, candidates)).covered) return "covered";
  if (await verify.currentPartialPass(root, await stopChanges(root, candidates))) return "covered";
  const { plan, depth, required, changed } = await stopPlan(root, candidates, config);
  if (!plan.ok) return "unplanned";
  const { budget, fullDepth, focus } = stopRunSettings(config);
  const { record } = await verify.runVerification(root, {
    commands: config.verifyCommands.length > 0 ? config.verifyCommands : undefined,
    affected: true, affectedOnly: true, changedFiles: changed, provenance: "agent",
    timeoutMs: budget, budgetMs: budget, affectedDepth: depth, affectedFocus: focus, affectedPartial: !!plan.selection.uncovered, origin: "early",
  });
  if (record.verdict === "pass" && (depth < fullDepth || record.affectedSelection?.focusedFrom)) await startWiderRun(root, required, changed, fullDepth, record.affectedSelection?.tests ?? [], !!plan.selection.uncovered).catch(() => {});
  return "ran";
}

/** Remembers a sub-agent's task until its SubagentStart event, which carries only the agent type. */
async function noteSubagentTask(root: string, input: HookInput): Promise<void> {
  const type = typeof input.tool_input?.subagent_type === "string" ? input.tool_input.subagent_type : undefined;
  const task = { ...(type ? { type } : {}), prompt: String(input.tool_input?.prompt).slice(0, 4000), at: new Date().toISOString() };
  // Ten minutes is far longer than the gap between a Task call and its sub-agent's start.
  await updateState(root, input, now => ({ ...now, subagentTasks: [...(now.subagentTasks ?? []).filter(item => Date.now() - Date.parse(item.at) < 10 * 60_000), task].slice(-8) }));
}

/**
 * SubagentStart: the sub-agent gets the context pack for its own task, as the main agent got one
 * for the user's prompt. Explore and general-purpose sub-agents otherwise search from nothing, and
 * stronger models hand them more of the work. The task text comes from the Task/Agent call that
 * started it: the oldest pending one of the same agent type, else the oldest pending one.
 */
async function onSubagentStart(root: string, input: HookInput, config: HookConfig, host: HookHost): Promise<HookDecision> {
  if (config.promptContext !== "auto" || config.subagentContext === "off") return ALLOW;
  const state = await readState(root, input);
  const pending = state.subagentTasks ?? [];
  if (!pending.length) return ALLOW;
  const type = typeof input.agent_type === "string" ? input.agent_type : undefined;
  const index = Math.max(0, pending.findIndex(task => type !== undefined && task.type === type));
  const [task] = pending.splice(index, 1);
  await updateState(root, input, now => ({ ...now, subagentTasks: (now.subagentTasks ?? []).filter(item => item.at !== task.at || item.prompt !== task.prompt) })).catch(() => {});
  const pack = await promptContextFor(root, task.prompt, config, host);
  return pack ? context(pack.text.replace(/^GraphWard context for this request/, "GraphWard context for your task")) : ALLOW;
}

/** Context pack for a prompt, or undefined when not wanted, empty, failing or too slow. Never throws. */
async function promptContextFor(root: string, prompt: string, config: HookConfig, host: HookHost): Promise<import("../context/prompt-context.js").PromptContext | undefined> {
  try {
    const { buildPromptContext, wantsPromptContext } = await import("../context/prompt-context.js");
    if (!wantsPromptContext(prompt)) return undefined;
    const limit = typeof config.promptContextTimeoutMs === "number" && config.promptContextTimeoutMs > 0 ? config.promptContextTimeoutMs : 15_000;
    // Abort, not just race: a still-running CCE search would keep the hook process alive.
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(undefined); }, limit); });
    const pack = await Promise.race([buildPromptContext(root, prompt, { budgetTokens: typeof config.promptContextTokens === "number" ? config.promptContextTokens : 1200, signal: controller.signal, verifiesAtStop: verifiesAtStop(config, root, host) }), timeout]);
    if (timer) clearTimeout(timer);
    return pack;
  } catch { return undefined; }
}

/**
 * In-hook affected verification for hooks.stopVerify = "auto". Agents told to "run gw verify"
 * started long suites and then polled them, re-reading their whole context each time (one
 * benchmark run spent $1.87 that way). Verifying here costs no model tokens. It only ever runs
 * graph-selected tests within a bounded budget; anything needing the full suite returns
 * "unavailable" so the caller falls back to instructing the agent.
 */
/**
 * After the direct tests pass, the wider selection (tests reaching a changed file through other
 * modules) runs in a detached `gw verify`, so the turn ends now. Its record is marked "background".
 */
async function startWiderRun(root: string, required: string[], changed: string[], depth: number, ran: string[], partial = false): Promise<void> {
  // Off on request, and inside a test runner unless a test opts in: a detached run would outlive
  // the test's temporary project.
  if (process.env.GRAPHWARD_NO_BACKGROUND_VERIFY === "1" || (process.env.NODE_TEST_CONTEXT && process.env.GRAPHWARD_BACKGROUND_VERIFY !== "1")) return;
  const verify = await import("../verify/index.js");
  const wider = await verify.planAffectedRun(root, required, changed, depth, false, [], partial);
  if (!wider.ok || wider.selection.tests.every(test => ran.includes(test))) return;
  if (await verify.runningVerification(root)) return;
  try {
    const invocation = resolveRuntimeInvocation();
    const child = spawn(invocation.command, [...invocation.args, "verify", root], {
      cwd: backgroundCwd(), detached: true, windowsHide: true, stdio: "ignore",
      env: backgroundEnv(root, { [verify.VERIFY_ORIGIN_ENV]: "background" }),
    });
    child.on("error", () => {});
    child.unref();
  } catch { /* best effort: CI or gw verify still covers the wider tests */ }
}

const BACKGROUND_REPORTED = ".graphward/.hooks-state/background-reported";

/**
 * A failed background run on the source files that are still here, not yet reported. Reported once per
 * record across sessions, also after a commit; editing the files makes it stale, and the next Stop
 * re-tests them. `outdated`: a configuration file changed since, which can be the whole fix, so the
 * wider tests have to run again before anything is said.
 */
async function unreportedBackgroundFailure(root: string, files: string[]): Promise<{ message?: string; outdated?: boolean }> {
  const verify = await import("../verify/index.js");
  const record = (await verify.readRecords(root))[0];
  if (!record || record.origin !== "background" || record.verdict !== "fail") return {};
  // A background run that timed out found no failure; blocking on it would loop on slow suites.
  if (record.commands.some(item => item.timedOut)) return {};
  let reported = "";
  try { reported = (await readFile(path.join(root, BACKGROUND_REPORTED), "utf8")).trim(); } catch { /* none yet */ }
  if (reported === record.createdAt) return {};
  const { affectsEveryTest } = await import("../verify/impact.js");
  const hashes = Object.fromEntries(Object.entries(record.files).map(([file, value]) => [file, typeof value === "string" ? value : value.hash]));
  const sources = Object.keys(hashes).filter(file => isSourceFile(file) && !affectsEveryTest(file) && (!files.length || files.includes(file)));
  if (!sources.length || (await verify.differingFiles(root, sources, hashes)).length) return {};
  const settings = [...new Set([...Object.keys(hashes), ...await verify.isGitWorkTree(root) ? await verify.changedFiles(root) : []])].filter(affectsEveryTest);
  if ((await verify.differingFiles(root, settings, hashes)).length) return { outdated: true };
  try { await mkdir(path.dirname(path.join(root, BACKGROUND_REPORTED)), { recursive: true }); await writeFile(path.join(root, BACKGROUND_REPORTED), record.createdAt); } catch { /* repeat is harmless */ }
  const run = record.commands.find(item => item.exitCode !== 0 || item.timedOut || item.error);
  const tail = (run?.outputTail ?? "").trim().split("\n").slice(-12).join("\n");
  const message = [
    `GraphWard: the wider affected tests (${record.affectedSelection?.tests.length ?? "?"} test file(s), run in the background after the direct tests passed) ${run?.timedOut ? "timed out" : "FAILED"} on the current code:`,
    run ? `\`${run.command.length > 160 ? `${run.command.slice(0, 157)}...` : run.command}\` exited ${run.exitCode}` : "",
    tail,
    "Fix this before relying on the change; the next Stop re-tests what you edit.",
  ].filter(Boolean).join("\n");
  return { message };
}

/** How the tests at the end of a turn came out. `gap` says what was not verified, however the message words it. */
interface StopRun { kind: "pass" | "partial" | "fail" | "unavailable"; message: string; gap?: string; why?: HookFacts["why"]; missingRunner?: string }

/**
 * The tests of this change at the end of a turn: the earlier result where a run would see the same
 * again, otherwise a new run. `fresh` are the agent's own passing runs on these bytes that count;
 * `again` says that one of them contradicts the failure on record.
 */
async function verifyAtStop(root: string, candidates: string[], config: HookConfig, fresh: import("../verify/observed-run.js").ObservedRun[], again: boolean): Promise<StopRun> {
  const verify = await import("../verify/index.js");
  const { fullDepth, budget, focus } = stopRunSettings(config);
  const failure = (record: import("../verify/index.js").VerificationRecord, cached: boolean) => {
    const run = record.commands.find(item => item.exitCode !== 0 || item.timedOut || item.error);
    const tail = (run?.outputTail ?? "").trim().split("\n").slice(-14).join("\n");
    return [
      `GraphWard ran the affected tests for your change (${record.affectedSelection?.tests.length ?? 0} test file(s)) and they ${run?.timedOut ? "timed out" : "failed"}${cached ? " (unchanged since the last run, so not re-run)" : ""}:`,
      run ? `\`${run.command.length > 160 ? `${run.command.slice(0, 157)}...` : run.command}\` exited ${run.exitCode}` : "",
      tail,
      "Fix the failure, then finish again: the Stop hook re-runs the affected tests itself. You do not need to run the test suite or `gw verify`.",
    ].filter(Boolean).join("\n");
  };
  // A run that timed out or saw files change says nothing about the code: it is "not verified",
  // never a failure, whether it just ran or is reused below.
  const absent = (record: import("../verify/index.js").VerificationRecord) => record.commands.filter(run => !verify.isLintCommand(run.command)).map(run => verify.missingRunner(run)).find(Boolean);
  const inconclusive = (record: import("../verify/index.js").VerificationRecord): Pick<StopRun, "message" | "gap" | "why"> | undefined => {
    const missing = absent(record);
    if (missing) return { message: `The tests could not start: \`${missing}\` is not installed here, or not on the PATH your coding agent was started with.`, gap: missing, why: "runner-missing" };
    if (record.commands.some(run => run.timedOut)) return { message: `The affected tests did not finish within the ${Math.round(budget / 1000)} s Stop budget.`, gap: [...candidates].sort().join("\n"), why: "timed-out" };
    if (record.changedDuringChecks?.length) return { message: `Files changed while GraphWard verified them (${record.changedDuringChecks.slice(0, 3).join(", ")}); verification must see a stable tree.`, gap: [...record.changedDuringChecks].sort().join("\n"), why: "files-changed" };
    // The affected tests passed and only a whole-project lint failed. Lint runs over every file,
    // so a failure often predates the change; blocking on it stalled agents on unrelated lint debt.
    const failed = record.commands.filter(run => run.exitCode !== 0 || run.error);
    if (failed.length === 1 && verify.isLintCommand(failed[0].command) && record.commands.some(run => !verify.isLintCommand(run.command) && run.exitCode === 0)) {
      const tail = (failed[0].outputTail ?? "").trim().split("\n").slice(-6).join("\n");
      const left = record.affectedSelection?.uncovered && verify.describeUncovered(record.affectedSelection.uncovered);
      return { message: `The affected tests passed, but \`${failed[0].command}\` failed. It checks the whole project, so this may predate your change:\n${tail}${left ? `\nNot covered by the tests: ${left}.` : ""}`, gap: JSON.stringify([failed[0].command, left]), why: "lint-failed" };
    }
    return undefined;
  };
  const partial = (record: import("../verify/index.js").VerificationRecord): StopRun => {
    const { tests, agentPassed = [], uncovered, focusedFrom } = record.affectedSelection!;
    const count = tests.length + agentPassed.length;
    const passed = focusedFrom && focusedFrom > count ? `${count} of ${focusedFrom} affected test files passed, the ones closest to the change.` : `${count} affected test file${count === 1 ? "" : "s"} passed.`;
    return { kind: "partial", message: `${passed} Not covered by them: ${verify.describeUncovered(uncovered!)}.`, gap: JSON.stringify(uncovered) };
  };
  // Before planning, which reads the whole graph: turns that change nothing should cost nothing.
  const inputs = await stopChanges(root, candidates);
  // Stopping again without changing anything must not pay for the same failing run twice. A
  // background failure is reported on its own, once.
  const last = (await verify.readRecords(root)).find(record => record.origin !== "background");
  const reuse = !again && !fresh.some(run => run.at > (last?.createdAt ?? "") && last?.verdict !== "fail");
  const earlier = reuse ? await verify.currentPartialPass(root, inputs) : undefined;
  if (earlier) return partial(earlier);
  // A program that was missing may be there now, and changed checks may give another answer.
  if (reuse && last?.verdict === "fail" && last.mode === "impact" && last.affectedSelection && !absent(last) && !last.changedDuringChecks?.length && await verify.sameInputs(root, last, inputs)) {
    const reason = inconclusive(last);
    return reason ? { ...reason, kind: "unavailable", message: `${reason.message} (Unchanged since that run, so not re-run.)` } : { kind: "fail", message: failure(last, true) };
  }
  // Direct tests first: they catch a broken module in seconds. A file only tested through another
  // module has no direct test, so the whole selection runs at Stop as before.
  const planned = await stopPlan(root, candidates, config, inputs), { plan, depth, required, changed } = planned;
  if (!plan.ok) return { kind: "unavailable", message: `GraphWard could not verify this change with affected tests (${plan.reason}), so it needs the full checks.`, gap: plan.reason, why: /can affect every test/.test(plan.reason) ? "config-changed" : /mapped tests|needs tests/.test(plan.reason) ? "no-tests" : /test command/.test(plan.reason) ? "no-command" : "not-started" };
  // The agent already ran these tests on these bytes and the host saw them pass.
  const own = await observedRunCovers(root, fresh, planned, config).catch(() => ({ covers: false, passed: [] as string[] }));
  if (own.covers) return { kind: "pass", message: "" };
  let record: import("../verify/index.js").VerificationRecord;
  try {
    ({ record } = await verify.runVerification(root, {
      commands: config.verifyCommands.length > 0 ? config.verifyCommands : undefined,
      affected: true, affectedOnly: true, changedFiles: changed, provenance: "agent",
      timeoutMs: budget, budgetMs: budget, affectedDepth: depth, affectedFocus: focus, affectedSkip: again ? [] : own.passed, affectedPartial: !!plan.selection.uncovered,
    }));
  } catch (error) {
    return { kind: "unavailable", message: `GraphWard could not run the affected tests itself (${error instanceof Error ? error.message : String(error)}).`, gap: "error", why: "not-started" };
  }
  if (record.verdict === "pass" && record.requiredChecksSatisfied && (await verify.coverageFor(root, candidates)).covered) {
    if (depth < fullDepth || record.affectedSelection?.focusedFrom) await startWiderRun(root, required, changed, fullDepth, [...record.affectedSelection?.tests ?? [], ...record.affectedSelection?.agentPassed ?? []]);
    return { kind: "pass", message: "" };
  }
  if (record.verdict === "pass" && record.affectedSelection?.uncovered) {
    if (depth < fullDepth || record.affectedSelection.focusedFrom) await startWiderRun(root, required, changed, fullDepth, [...record.affectedSelection.tests, ...record.affectedSelection.agentPassed ?? []], true);
    return partial(record);
  }
  const reason = inconclusive(record);
  if (reason) return { ...reason, kind: "unavailable", missingRunner: absent(record) };
  return { kind: "fail", message: failure(record, false) };
}

async function onStop(root: string, input: HookInput, config: HookConfig, host: HookHost): Promise<HookDecision> {
  // Always record real token telemetry at session end (best-effort, never blocks).
  if (typeof input.transcript_path === "string" && input.transcript_path) {
    try {
      const { recordFromTranscript } = await import("../telemetry/index.js");
      await recordFromTranscript(root, input.transcript_path, sessionId(input));
    } catch { /* best-effort */ }
  }

  // Before verification: a feature built on guesses should be asked about, not verified first.
  const sendBack = await specSendBack(root, input).catch(() => undefined);
  if (sendBack) return block(sendBack);

  if (!config.requireValidationOnStop) return ALLOW;
  // A repeated Stop attempt is not validation evidence. The host may set
  // stop_hook_active after a block; keep evaluating the deterministic record.

  const { changedFiles, coverageFor, detectCheckCommands, isGitWorkTree, withinNonGitScope } = await import("../verify/index.js");

  // Derive the change set from git, not from what the tool matcher happened to see.
  // Fall back to hook-tracked edits only when git is unavailable (e.g. no repo); a clean
  // Git tree means everything was committed, not that the change set is unknown.
  // Outside Git, only files a receipt can bind count (nested repos' .gitignore applies).
  const state = await readState(root, input);
  const inGit = await isGitWorkTree(root);
  const sourceChanges = (inGit ? await changedFiles(root) : await withinNonGitScope(root, state.changedFiles)).filter(isSourceFile);
  if (sourceChanges.length === 0) return ALLOW; // no source changed
  // Comments and blank lines cannot change behaviour: building and testing a comment typo fix
  // cost ~100 s per turn. Only provable cases are skipped (see verify/trivial-change.ts).
  const trivial = inGit ? await (await import("../verify/trivial-change.js")).commentOnlyChanges(root, sourceChanges) : new Set<string>();
  const candidates = sourceChanges.filter(file => !trivial.has(file));
  if (candidates.length === 0) return ALLOW; // comment-only edits

  if ((await loadGwConfig(root)).workflow.mode === "concise") {
    const baseline = await readOnlyState(root, input, host);
    if (baseline?.eligible) {
      const fingerprint = await stopFingerprint(root);
      if (fingerprint && fingerprint === baseline.fingerprint) return ALLOW;
    }
  }

  const hashes = await (await import("../verify/index.js")).hashFiles(root, candidates).catch(() => ({}));
  const ended = (tests: HookFacts["tests"], why?: HookFacts["why"]) => { if (input.facts) Object.assign(input.facts, { tests, on: digest(JSON.stringify(hashes)).slice(0, 12), ...(why ? { why } : {}) }); };
  // A wider background run failed on these exact bytes: report it once, even though the direct
  // tests' pass record still covers them.
  const backgroundFailure = await unreportedBackgroundFailure(root, candidates);
  if (backgroundFailure.message) { ended("fail"); return block(backgroundFailure.message); }

  const coverage = await coverageFor(root, candidates);
  if (coverage.covered) {
    if (backgroundFailure.outdated) {
      const { required, changed } = await stopPlan(root, candidates, config);
      await startWiderRun(root, required, changed, stopRunSettings(config).fullDepth, [], true).catch(() => {});
    }
    ended("pass");
    return ALLOW; // a passing record vouches for these exact bytes
  }

  const verify = await import("../verify/index.js");
  // A verify on exactly these bytes is already running. Blocking cannot make it finish sooner; a
  // later Stop is judged by the record it writes. This ends the turn, it does not verify it.
  let running = await verify.runningVerification(root);
  let editedSince = running ? await verify.differingFiles(root, candidates, running.files) : [];
  // An early run (started when the edits went quiet) on these bytes is Stop's own run started
  // sooner: wait for it within the Stop budget and use its record. One on older bytes is stopped.
  if (running?.origin === "early") {
    if (!editedSince.length) {
      const until = Date.now() + stopRunSettings(config).budget;
      while (Date.now() < until && (await verify.runningVerification(root))?.token === running.token) await new Promise(resolve => setTimeout(resolve, 250));
    } else {
      try { process.kill(running.pid, "SIGTERM"); } catch { /* already gone */ }
      const until = Date.now() + 5_000;
      while (Date.now() < until && (await verify.runningVerification(root))?.token === running.token) await new Promise(resolve => setTimeout(resolve, 100));
    }
    if ((await coverageFor(root, candidates)).covered) { ended("pass"); return ALLOW; }
    running = await verify.runningVerification(root);
    editedSince = running ? await verify.differingFiles(root, candidates, running.files) : [];
  }
  if (running && !editedSince.length) {
    const minutes = Math.max(0, Math.round((Date.now() - Date.parse(running.startedAt)) / 60_000));
    return notice(`GraphWard: not verified yet. A verification of this change is still running (${minutes} min, process ${running.pid}); its result decides whether the change is verified.`);
  }

  // Blocking twice on an unchanged state only loops: the agent was told, and nothing it did
  // changed the files or produced a new record. End the turn with the truth instead. This is
  // never evidence: no record is written and the next turn's Stop blocks again.
  // Configuration files count: correcting only tsconfig.json can be the whole fix.
  const stateKey = async () => digest(JSON.stringify([await verify.hashFiles(root, inGit ? await changedFiles(root) : candidates), (await verify.readRecords(root))[0]?.createdAt ?? null]));
  const own = verifiesAtStop(config, root, host) ? await ownRunsAgainstLast(root, state, candidates).catch(() => undefined) ?? NO_RUNS : NO_RUNS;
  if (own.covers) { ended("pass"); return ALLOW; }
  if (input.stop_hook_active && state.stopBlock && !own.contradicts && state.stopBlock === await stateKey()) {
    return notice(`GraphWard: NOT VERIFIED. This turn ended with ${candidates.length} changed source file(s) that have no passing verification (${coverage.uncovered.slice(0, 3).join(", ") || candidates.slice(0, 3).join(", ")}${Math.max(coverage.uncovered.length, 0) > 3 ? ", …" : ""}). Run \`${runtimeCommand()} verify ${quoteShellArgument(root)}\` before relying on this change.`);
  }
  const blockOnce = async (message: string) => {
    const stopBlock = await stateKey();
    await updateState(root, input, now => ({ ...now, stopBlock })).catch(() => {});
    return block(message);
  };
  let autoNote: string | undefined;
  // On Antigravity this matters most: it moves a long `gw verify` to the background and the agent
  // polls it on every turn.
  if (verifiesAtStop(config, root, host)) {
    if (own.contradicts) await updateState(root, input, now => ({ ...now, rerun: own.contradicts })).catch(() => {});
    const auto = await verifyAtStop(root, candidates, config, own.runs, !!own.contradicts);
    // Tests that ran out of time or passed before a lint error did run.
    ended(auto.kind !== "unavailable" ? auto.kind : auto.why === "lint-failed" ? "partial" : auto.why === "timed-out" ? "timed-out" : "not-run", auto.why);
    if (auto.kind === "pass") return ALLOW;
    if (auto.kind === "fail") return blockOnce(auto.message);
    // Nothing in the project can fix a program this machine lacks, so say it once, not every turn.
    if (auto.missingRunner && !config.stopBlockUnverified) {
      if (state.missingRunner === auto.missingRunner) return ALLOW;
      await updateState(root, input, now => ({ ...now, missingRunner: auto.missingRunner })).catch(() => {});
      return notice(`GraphWard: your changes are not tested. ${auto.message} Start the agent from the environment that has it, or set \`verifyCommands\` under \`hooks\` in .graphward/gw.config.json. Shown once per session.`);
    }
    // A change the affected tests could not cover in time is reported, not blocked: blocking sent
    // agents into multi-minute full-suite runs on every turn. CI or `gw verify` covers it. The same
    // gap is reported once per session.
    if (!config.stopBlockUnverified) {
      const gap = digest(JSON.stringify([auto.kind, auto.why, auto.gap ?? auto.message]));
      if (state.reportedGap === gap) return ALLOW;
      await updateState(root, input, now => ({ ...now, reportedGap: gap })).catch(() => {});
      return notice(`GraphWard: ${auto.kind === "partial" ? "" : "not verified in this turn. "}${auto.message} Run \`${runtimeCommand()} verify ${quoteShellArgument(root)}\` or rely on CI before shipping.`);
    }
    autoNote = auto.message;
  }
  const records = await (await import("../verify/index.js")).readRecords(root);
  const lastFailed = records.find((r) => r.verdict === "fail");
  const checks = config.verifyCommands.length > 0
    ? config.verifyCommands
    : await detectCheckCommands(root);
  if (!checks.length && state.unavailableValidation?.host === host && state.unavailableValidation.identity === await unavailableIdentity(root, input, config, host)) return ALLOW;

  const reason: string[] = [
    "GraphWard: these source changes have no passing verification record.",
    ...(autoNote ? [autoNote] : []),
    "Validation must be a fact this tool produced, not a command that looked test-shaped.",
    "Unverified files:",
    ...coverage.uncovered.slice(0, 8).map((f) => `  - ${f}`),
  ];
  if (coverage.uncovered.length > 8) reason.push(`  …and ${coverage.uncovered.length - 8} more`);
  if (coverage.uncovered.length === 0) reason.push("  (none by content — every file matches the last passing record, but that record was made at a different commit or project root; records are bound to HEAD, so re-run verification after committing or switching branches.)");

  if (lastFailed && records[0] === lastFailed) {
    const failing = lastFailed.commands.find((c) => c.exitCode !== 0);
    if (failing && !verify.missingRunner(failing)) {
      reason.push(`The last run FAILED: \`${failing.command}\` exited ${failing.exitCode}.`);
      if (failing.outputTail) reason.push(failing.outputTail.trim().split("\n").slice(-6).join("\n"));
    }
  }
  if (running) reason.push(`A verification is running (process ${running.pid}), but it started before ${editedSince.slice(0, 3).join(", ")} changed, so its result cannot cover this change. Stop it or let it finish, then verify again.`);
  const expected = await verify.expectedDurationMs(root);
  const long = expected !== undefined && expected > FOREGROUND_LIMIT_MS;
  reason.push(
    checks.length > 0
      ? `Run \`${runtimeCommand()} verify ${quoteShellArgument(root)}\` once (${config.verifyScope === "affected" ? "affected tests when the graph covers every changed file, otherwise " : ""}${checks.join(", ")}). ${long
        ? `The last full run took about ${Math.ceil(expected! / 60_000)} minutes, longer than a foreground command may run: start it once in the background (Claude Code: run_in_background) and end your turn. Stop lets the turn end while it runs, and you continue when it finishes.`
        : "It can take minutes: run it once in the foreground with a long timeout (up to 10 minutes) and read its result. If the host moves it to the background, leave it running and end your turn; Stop lets the turn end while it runs."} Do not poll it or start it again; an interrupted run reuses the checks it already passed.`
      : `No check command could be detected. Configure \`hooks.verifyCommands\` in .graphward/gw.config.json.${config.unavailableValidationPolicy === "allow-explicit" ? " If checks are genuinely unavailable, state 'Validation is unavailable; no check commands are configured.' This records an unavailable outcome for this session and exact source; it never establishes a pass." : " Validation remains unavailable under the current blocking policy; an explicit hooks.unavailableValidationPolicy=allow-explicit policy permits a scoped honest unavailable outcome."}`,
  );
  return blockOnce(reason.join("\n"));
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export function parseHookInput(raw: string): HookInput {
  try {
    const parsed = JSON.parse(raw) as HookInput;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Normalize a host's raw hook stdin JSON into the neutral HookInput shape.
 * Claude Code already matches. Cursor uses different field names and *granular*
 * events (afterFileEdit / afterShellExecution), which we translate into the
 * generic tool_name/tool_input the handlers expect. Field mappings unknown to us
 * fail safe (absent → the relevant enforcement no-ops, never a false block).
 */
export function normalizeInput(host: HookHost, raw: string): HookInput {
  const obj = parseHookInput(raw) as Record<string, unknown>;
  if (host === 'antigravity' || host === 'antigravity-cli') {
    const tool = obj.toolCall as { name?: string; args?: Record<string, unknown> } | undefined;
    const roots = obj.workspacePaths;
    const args = tool?.args ?? {};
    const wrapped = tool?.name === 'call_mcp_tool';
    const server = args.ServerName ?? args.serverName ?? args.server_name;
    const name = args.ToolName ?? args.toolName ?? args.tool_name;
    const nested = args.Arguments ?? args.arguments ?? args.args;
    const input = wrapped && nested && typeof nested === 'object' && !Array.isArray(nested) ? nested as Record<string, unknown> : args;
    const toolName = wrapped && typeof server === 'string' && typeof name === 'string' ? `mcp__${server}__${name}` : tool?.name;
    // Antigravity has no stop_hook_active: executionNum counts the Stop runs a block caused within
    // one prompt (0 on the first, reset by the next prompt), like Cursor's loop_count.
    const repeated = obj.stop_hook_active === true || obj.continuationActive === true || (typeof obj.executionNum === 'number' && obj.executionNum > 0);
    return { session_id: obj.conversationId as string | undefined, cwd: Array.isArray(roots) ? roots[0] : undefined, tool_name: toolName, tool_input: { ...input, file_path: (input.TargetFile ?? input.file_path ?? (wrapped ? undefined : input.Path)) as string | undefined, command: (input.CommandLine ?? input.command) as string | undefined }, transcript_path: obj.transcriptPath as string | undefined, ...(typeof obj.result === 'string' && !obj.error ? { tool_output: obj.result } : {}), ...(typeof obj.rootConversationId === 'string' && obj.rootConversationId && obj.rootConversationId !== obj.conversationId ? { subagent: true } : {}), ...(repeated ? { stop_hook_active: true } : {}), ...(typeof obj.lastUserInput === 'string' && obj.lastUserInput.trim() ? { prompt: obj.lastUserInput } : {}) };
  }
  const tools = EDIT_AND_STOP_HOSTS[host];
  if (tools) {
    // Copilot sends camelCase, and its tool arguments as an object or as JSON text.
    const rawName = obj.tool_name ?? obj.toolName;
    const rawArgs = obj.tool_input ?? obj.toolArgs;
    const args = (typeof rawArgs === "string" ? parseHookInput(rawArgs) : rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
    const text = (...values: unknown[]) => values.find((value): value is string => typeof value === "string" && value.length > 0);
    return {
      session_id: text(obj.session_id, obj.sessionId),
      cwd: text(obj.cwd),
      hook_event_name: text(obj.hook_event_name),
      transcript_path: text(obj.transcript_path, obj.transcriptPath),
      stop_hook_active: obj.stop_hook_active === true,
      source: text(obj.source),
      prompt: text(obj.prompt),
      ...(typeof rawName === "string" ? { tool_name: Object.hasOwn(tools, rawName) ? tools[rawName] : rawName, tool_input: { ...args, file_path: text(args.file_path, args.path, args.filePath, args.absolute_path), command: text(args.command) } } : {}),
    };
  }
  if (host !== "cursor") return obj as HookInput;

  const eventName = typeof obj.hook_event_name === "string" ? obj.hook_event_name : undefined;
  const roots = obj.workspace_roots;
  const cwd = Array.isArray(roots) && typeof roots[0] === "string" ? (roots[0] as string) : (obj.cwd as string | undefined);
  const base: HookInput = {
    session_id: (obj.conversation_id ?? obj.generation_id ?? obj.session_id) as string | undefined,
    cwd,
    hook_event_name: eventName,
    transcript_path: typeof obj.transcript_path === "string" ? obj.transcript_path : undefined,
    ...(typeof obj.prompt === "string" ? { prompt: obj.prompt } : {}),
    // Cursor counts the follow-ups its Stop hook already caused instead of sending a flag.
    stop_hook_active: obj.stop_hook_active === true || (typeof obj.loop_count === "number" && obj.loop_count > 0),
  };
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  if (eventName === "afterFileEdit" || eventName === "afterTabFileEdit") {
    base.tool_name = "Edit";
    base.tool_input = { file_path: str(obj.file_path) ?? str(obj.path) };
  } else if (eventName === "afterShellExecution") {
    base.tool_name = "Bash";
    base.tool_input = { command: str(obj.command) };
    base.tool_response = { success: typeof obj.exit_code === "number" ? obj.exit_code === 0 : true };
  } else if (eventName === "preToolUse" || eventName === "postToolUse" || obj.tool_input || obj.tool_name) {
    const tool = obj.tool as Record<string, unknown> | undefined;
    const args = (obj.tool_input ?? obj.args) as Record<string, unknown> | undefined;
    base.tool_name = str(obj.tool_name) ?? str(tool?.name);
    base.tool_input = { ...args, file_path: str(obj.file_path) ?? str(obj.path) ?? str(args?.file_path) ?? str(args?.path), command: str(obj.command) ?? str(args?.command) };
  }
  return base;
}

/**
 * Cursor and Copilot also run the hooks in `.claude/settings.json`. When their own GraphWard hook
 * file handles the event, Claude Code's copy stays silent, so notes and tests do not come twice.
 * A file from before the prompt hook was added still keeps the prompt event silent.
 */
function handledByOwnHooks(event: HookEvent, root: string, input: HookInput): boolean {
  // `cursor_version` is in every Cursor payload. Copilot's Claude-style payload has a `timestamp`
  // and no `permission_mode`; Claude Code sends no timestamp.
  const file = typeof input.cursor_version === "string" ? ".cursor/hooks.json"
    : typeof input.timestamp === "string" && input.permission_mode === undefined ? ".github/hooks/graphward.json" : undefined;
  if (!file) return false;
  try {
    const own = readFileSync(path.join(root, file), "utf8");
    return own.includes(`hook ${event} --host `) || event === "user-prompt-submit" && own.includes("hook stop --host ");
  } catch { return false; }
}

/** What a new request gets: the triage, and the files, tests and importers it concerns. */
/** How the project's task gate changes the triage of a request. */
async function gateOptions(root: string): Promise<import("../aidlc/triage.js").TriageOptions> {
  const gate = await (await import("../aidlc/task-contract.js")).taskGateMode(root);
  return { autoApproveConcrete: gate !== "confirm", autoApproveAll: gate === "auto" || gate === "off", gateOff: gate === "off" };
}

async function onUserPrompt(root: string, input: HookInput, config: HookConfig, host: HookHost): Promise<HookDecision> {
  const observed = await observeUserPrompt(root, host, input.session_id ?? '', typeof input.prompt === 'string' ? input.prompt : '');
  if (typeof input.prompt === "string" && /^Validation is unavailable; no check commands are configured\.?$/i.test(input.prompt.trim())) {
    const identity = await unavailableIdentity(root, input, config, host);
    if (identity) { const state = await readState(root, input); state.unavailableValidation = {identity, quote:input.prompt,host,recordedAt:new Date().toISOString()}; await writeState(root, input, state); }
  }
  if (host === "claude-code" && typeof input.prompt === "string") {
    const { recordUserPrompt } = await import("../spec/answers.js");
    await recordUserPrompt(root, input.session_id, input.prompt).catch(() => undefined);
  }
  const confirmedNote = observed.confirmed ? `GraphWard scope confirmed for task ${"taskId" in observed ? observed.taskId : ""}. Prepare current context before implementation.` : "";
  const rawPrompt = typeof input.prompt === "string" ? input.prompt : "";
  // `/graphward feature <request>`: triage forces the spec lane; everything else sees the request itself.
  const { explicitFeature } = await import("../aidlc/triage.js");
  const featureRequest = explicitFeature(rawPrompt);
  const promptText = featureRequest ?? rawPrompt;
  // A trivial request names its own target (a file and the text to change), so its pack would be
  // dropped below anyway: decide that first and skip the search. Triage needs the pack only to
  // word clarifying questions, which a trivial request never gets.
  let trivialRequest = false;
  // Before the length check below: "1a 2b" is a short reply, and it settles the open questions.
  const reply = config.promptTriage === "auto" && promptText && !observed.confirmed && featureRequest === undefined ? await specReply(root, input, rawPrompt).catch(() => undefined) : undefined;
  if (config.promptTriage === "auto" && promptText && !observed.confirmed && featureRequest === undefined && !reply) {
    const { triageRequest } = await import("../aidlc/triage.js");
    trivialRequest = triageRequest(rawPrompt, []).trivial;
  }
  // Later in a conversation the agent knows more about the task than a note can tell it: few of the
  // files named there were used, and "make the change directly" was often beside the point.
  const later = featureRequest === undefined && !reply && (await readState(root, input)).guided === true;
  const newFeature = later ? (await import("../aidlc/triage.js")).newFeatureIn(rawPrompt, await gateOptions(root)) : undefined;
  const quiet = later && !newFeature;
  // An answer needs no code search; a question the user asks back ("which files import it?") does.
  const pack = config.promptContext === "auto" && promptText && !trivialRequest && !quiet && (!reply || /\?\s*$/.test(rawPrompt)) ? await promptContextFor(root, promptText, config, host) : undefined;
  let guidance: string | undefined = reply;
  let packText = pack?.text;
  if (config.promptTriage === "auto" && promptText && !observed.confirmed && !reply) {
    const { triageRequest, triageInstruction } = await import("../aidlc/triage.js");
    const { wantsPromptContext } = await import("../context/prompt-context.js");
    if (featureRequest !== undefined || wantsPromptContext(promptText)) {
      const options = await gateOptions(root);
      const triage = triageRequest(newFeature ?? rawPrompt, pack?.pointers ?? [], options);
      // The approval gate, where a project still uses it, needs its line whenever it will hold an edit.
      const speaks = !later || !options.autoApproveConcrete || triage.lane === "confirm" || triage.lane === "clarify" && !options.autoApproveAll || !quiet && (triage.lane === "spec" || triage.lane === "clarify");
      guidance = speaks ? triageInstruction(triage, { host, sessionId: input.session_id ?? "" }) : undefined;
      // The contract questions travel with the note too, so they reach the user even when the
      // agent asks without a session (7 of 12 benchmark runs did).
      if (triage.lane === "spec" && guidance) {
        const { contractQuestions } = await import("../spec/grounding.js");
        const files = [...new Set((pack?.pointers ?? []).map(pointer => pointer.path))];
        const contract = await contractQuestions(root, promptText, files, { always: true }).catch(() => []);
        if (contract.length) guidance += `\nThe request leaves these open; include them in the session unless the user already answered them:\n${contract.map(question => `- ${question.question} Options: ${(question.options ?? []).join(" | ")}`).join("\n")}`;
      }
      if ((triage.lane === "spec" || triage.lane === "clarify") && guidance) {
        const { specSessionAvailable } = await import("../mcp/presence.js");
        if (!await specSessionAvailable(root)) guidance += "\nIf this session has no spec_session tool (its GraphWard server predates it), ask these decisions directly in one AskUserQuestion call instead, then build from the user's answers.";
      }
      // Remembered so the first edit can point out that the questions were skipped.
      if (input.session_id) {
        const state = await readState(root, input);
        const pending = guidance && (triage.lane === "spec" || triage.lane === "clarify") ? { at: new Date().toISOString(), lane: triage.lane, request: promptText.slice(0, 4000) } : undefined;
        // A vague message GraphWard says nothing about does not answer what is still open.
        if (!(quiet && !guidance && triage.lane === "clarify") && (pending || state.specPending || state.specTurn)) await updateState(root, input, now => ({ ...now, specPending: pending, specTurn: pending }));
      }
      if (triage.trivial) packText = undefined; // the request already names its target
    }
  }
  // `/graphward audit [area]`: run the model-free scan here, so its findings reach the agent
  // even if it never calls the audit tool. Bounded, like the other prompt-time work.
  const { explicitAudit } = await import("../aidlc/triage.js");
  const auditArea = explicitAudit(rawPrompt);
  if (auditArea !== undefined) {
    const { scanArea, auditNote } = await import("../audit/index.js");
    const scan = await Promise.race([scanArea(root, auditArea).catch(() => undefined), new Promise<undefined>(resolve => { const timer = setTimeout(resolve, AUDIT_SCAN_MS) as unknown as { unref?: () => void }; timer.unref?.(); })]);
    guidance = scan ? auditNote(scan) : "The GraphWard audit scan did not finish in time; call the `audit` tool with action scan.";
    packText = undefined;
  }
  const backgroundFailure = (await unreportedBackgroundFailure(root, []).catch(() => undefined))?.message;
  const note = [backgroundFailure, confirmedNote, guidance, packText].filter(Boolean).join("\n\n");
  // "Concrete chore, make the change directly" told the agent nothing about the code: the next request still may.
  // Copilot drops what comes with the prompt; there the note counts once `lateNote` handed it over.
  if ((packText || guidance && !trivialRequest) && !later && input.session_id && host !== "github-copilot") await updateState(root, input, now => ({ ...now, guided: true })).catch(() => {});
  if (packText && pack?.covered) await import("./edit-context.js").then(module => module.skipEditContext(root, pack.covered!, sessionId(input))).catch(() => {});
  return note ? context(note) : ALLOW;
}

/**
 * The same note on every host. Claude Code, Codex, Cursor and Gemini CLI have an event per prompt.
 * - Antigravity's PreInvocation runs before every model call, so each prompt is answered once.
 * - Copilot drops what its prompt hook returns: the note is kept for the first tool call after it.
 * - Command Code has no prompt event: `lateNote` reads the prompt from the session file, which has it
 *   only after the first tool call (seen in 1.100), so the note comes with the second.
 * A failure GraphWard sent back comes round as a prompt on hosts that continue that way; a
 * sub-agent's task is not the user's request. Neither gets a note.
 */
async function promptNote(root: string, input: HookInput, config: HookConfig, host: HookHost): Promise<HookDecision> {
  // Not a message of the user's, or one that was counted before.
  const skipped = () => { if (input.facts) input.facts.repeat = true; return ALLOW; };
  const antigravity = host === "antigravity" || host === "antigravity-cli";
  if (typeof input.prompt === "string") {
    if (input.subagent === true) return skipped();
    const before = await readState(root, input), seen = digest(input.prompt);
    if (antigravity && before.observedPrompt === seen || host !== "claude-code" && host !== "codex" && before.sentBack === digest(input.prompt.trim())) return skipped();
    if (antigravity) await updateState(root, input, now => ({ ...now, observedPrompt: seen }));
    const typed = typedPrompt(input.prompt);
    if (typed === undefined) { if (input.facts) input.facts.automatic = true; return ALLOW; }
    // Files written from here on are this turn's; what was there before is not the next command's.
    await updateState(root, input, now => ({ ...now, lookedAt: new Date().toISOString() })).catch(() => {});
    if (typed !== input.prompt) input = { ...input, prompt: typed };
  }
  if (host === "claude-code" || host === "codex") return onUserPrompt(root, input, config, host);
  if (typeof input.prompt !== "string" || !input.prompt.trim()) return skipped();
  const decision = await onUserPrompt(root, input, config, host);
  if (host !== "github-copilot") return decision;
  await updateState(root, input, now => ({ ...now, pendingNote: decision.kind === "context" ? decision.message : undefined }));
  return ALLOW;
}

/** The note that could not come with the prompt, for an early tool result after it (Copilot, Command Code). */
async function lateNote(root: string, input: HookInput, config: HookConfig, host: HookHost): Promise<string | undefined> {
  const state = await readState(root, input);
  if (host === "github-copilot") {
    if (!state.pendingNote) return undefined;
    await updateState(root, input, now => ({ ...now, pendingNote: undefined, guided: true }));
    if (input.facts) input.facts.note = true;
    return state.pendingNote;
  }
  if (host !== "commandcode" || !input.transcript_path) return undefined;
  const prompt = await lastUserPrompt(input.transcript_path);
  if (!prompt || state.observedPrompt === digest(prompt)) return undefined;
  await updateState(root, input, now => ({ ...now, observedPrompt: digest(prompt) }));
  const asked: HookFacts = {};
  const decision = await promptNote(root, { ...input, prompt, facts: asked }, config, host);
  if (input.facts && !asked.repeat) Object.assign(input.facts, asked.automatic ? { automatic: true } : { request: true }, decision.kind === "context" ? { note: true } : {});
  return decision.kind === "context" ? decision.message : undefined;
}

/** The latest message the user typed, from the end of a Command Code session file; its layout is not documented, so anything unexpected gives no note. */
async function lastUserPrompt(file: string): Promise<string | undefined> {
  try {
    const { open } = await import("node:fs/promises");
    const handle = await open(file, "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, 512 * 1024);
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
      for (const line of buffer.toString("utf8", 0, bytesRead).split("\n").reverse()) {
        if (!line.includes('"user"')) continue;
        let message: { role?: string; content?: unknown; meta?: { source?: string } } | undefined;
        try { message = JSON.parse(line).message; } catch { continue; }
        if (message?.role !== "user" || message.meta?.source !== "user") continue;
        const parts = Array.isArray(message.content) ? message.content as Array<{ type?: string; text?: unknown }> : [];
        const text = typeof message.content === "string" ? message.content : parts.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n");
        if (text.trim()) return text;
      }
    } finally { await handle.close(); }
  } catch { /* no session file: no note */ }
  return undefined;
}

/**
 * The code graph is not committed, so a fresh clone or worktree has GraphWard's hooks and settings
 * but no graph, and every note and affected-test run would stay empty. Build it once, detached.
 */
async function buildMissingGraph(root: string): Promise<void> {
  if (existsSync(path.join(root, ".graphward/graph/dependency-graph.json")) || !existsSync(path.join(root, ".graphward/gw.config.json"))) return;
  if (process.env.NODE_TEST_CONTEXT && process.env.GRAPHWARD_BACKGROUND_GRAPH !== "1") return;
  const { startBackgroundGraphBuild } = await import("../context/preparation.js");
  await startBackgroundGraphBuild(root);
}

/** An error's class and code for the log; its message can name the project's files. */
function errorName(error: unknown): string {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  return [name, code].filter((part): part is string => typeof part === "string" && /^[\w.-]{1,60}$/.test(part)).join(" ") || "Error";
}

/**
 * Run a hook event. Managed mutation failures deny; advisory event failures
 * remain unavailable rather than certifying readiness.
 */
export async function runHook(event: HookEvent, root: string, input: HookInput, host: HookHost = "claude-code"): Promise<HookResult> {
  const facts: HookFacts = {};
  try {
    if (host === "claude-code" && handledByOwnHooks(event, root, input)) return { exitCode: 0 };
    input = { ...input, facts };
    const config = await loadHookConfig(root);
    if (event === "session-start" || event === "user-prompt-submit") await buildMissingGraph(root).catch(() => {});
    let decision: HookDecision;
    switch (event) {
      case "session-start": decision = await onSessionStart(root, input, config, host); break;
      case "user-prompt-submit": decision = await promptNote(root, input, config, host); break;
      case "pre-tool-use": {
        // Antigravity has no prompt-submit event but sends the prompt (lastUserInput) with every tool
        // call. Observe each new prompt once, as UserPromptSubmit would, so prompt-derived scoping and
        // a pasted approval challenge work there too.
        if ((host === "antigravity" || host === "antigravity-cli") && typeof input.prompt === "string" && typedPrompt(input.prompt) !== undefined && input.session_id) {
          const state = await readState(root, input);
          const promptDigest = digest(input.prompt);
          if (state.observedPrompt !== promptDigest) {
            await observeUserPrompt(root, host, input.session_id, input.prompt);
            await updateState(root, input, now => ({ ...now, observedPrompt: promptDigest }));
          }
        }
        if ((input.tool_name === "Task" || input.tool_name === "Agent") && typeof input.tool_input?.prompt === "string") await noteSubagentTask(root, input).catch(() => {});
        decision = await onPreToolUse(root, input, config, host); break;
      }
      case "subagent-start": decision = await onSubagentStart(root, input, config, host); break;
      case "post-tool-use": {
        if (input.tool_name === 'AskUserQuestion') await noteSpecTurn(root, input, "asked").catch(() => {});
        if (input.tool_name === 'AskUserQuestion' && host === 'claude-code') {
          const { recordAskResponse } = await import("../spec/answers.js");
          await recordAskResponse(root, input.session_id, input.tool_input?.questions, input.tool_response, input.tool_input).catch(() => 0);
        }
        const confirmation = input.tool_name === 'AskUserQuestion' ? await observeNativeQuestionResponse(root, host, input.session_id ?? '', input.tool_input?.questions, input.tool_response) : { confirmed: false };
        decision = confirmation.confirmed ? context('GraphWard requirements confirmed by native user response. Prepare current implementation context.') : await onPostToolUse(root, input, host);
        if (EDIT_AND_STOP_HOSTS[host]) {
          const late = await lateNote(root, input, config, host).catch(() => undefined);
          // Nothing runs before an edit here, so this is where the turn is seen to have changed source.
          if (editedFiles(root, input).some(isSourceFile)) await noteSpecTurn(root, input, "edited").catch(() => {});
          if (late) decision = context([late, decision.kind === "context" ? decision.message : ""].filter(Boolean).join("\n\n"));
        }
        break;
      }
      case "stop":
        decision = await onStop(root, input, config, host);
        if (decision.kind === "block" && host !== "claude-code" && host !== "codex") await updateState(root, input, now => ({ ...now, sentBack: digest((decision.message ?? "").trim()) })).catch(() => {});
        break;
      default:              decision = ALLOW;
    }
    if (event === 'session-start' && decision.kind === 'context' && isGated(config)) decision.message += `\nGraphWard native host: ${host}; parent session ID: ${input.session_id ?? 'unavailable'}. Bind propose_task_contract to this host/session. Task APIs are documented in .graphward/providers/tool-contracts.json.`;
    if (existsSync(path.join(root, '.graphward/install-manifest.json'))) {
      // A round of questions that is replaced holds back no edit.
      if (event === "pre-tool-use" && decision.kind === "deny" && input.tool_name !== "AskUserQuestion") facts.held ??= "other";
      await recordEvent(root, { host, sessionId: input.session_id, event, tool: input.tool_name, decision: decision.kind, ...facts, processId: process.pid, parentProcessId: process.ppid });
    }
    return formatDecision(host, event, decision, input);
  } catch (error) {
    if (existsSync(path.join(root, '.graphward/install-manifest.json'))) await recordEvent(root, { host, sessionId: input.session_id, event, tool: input.tool_name, decision: "error", ...facts, error: errorName(error) }).catch(() => {});
    // Without a task gate, a GraphWard error must never stop the agent's tool call.
    if (event === 'pre-tool-use' && existsSync(path.join(root, '.graphward/install-manifest.json')) && isGated(await loadHookConfig(root))) return formatDecision(host, event, deny(`GraphWard readiness failed: ${String(error)}`));
    if (event === "stop" && input.stop_hook_active && (await loadHookConfig(root)).requireValidationOnStop) return formatDecision(host, event, notice(`GraphWard: NOT VERIFIED. Verification is unavailable: ${String(error)}`));
    if (event === "stop" && (await loadHookConfig(root)).requireValidationOnStop) return formatDecision(host, event, block(`GraphWard verification is unavailable: ${String(error)}. Resolve the unsupported source target or verification error, then run \`${runtimeCommand()} verify ${quoteShellArgument(root)}\`.`));
    return { exitCode: 0 };
  }
}
