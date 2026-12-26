import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { isIdeId } from "../adapters/index.js";
import { install, uninstall, update } from "../installer/index.js";
import { doctor } from "../validation/index.js";
import { generateDashboardHTML } from "../visualizer/index.js";
import { IDE_IDS, type FileAction, type IdeId, type OperationResult } from "../types.js";
import { packageVersion } from "../version.js";
import { createPromptOverwrite } from "./prompt-overwrite.js";
export { createPromptOverwrite };
import type { ProviderName } from "../providers/types.js";
import type { ProviderPolicy } from "../config/index.js";

type Command = "initialize" | "providers" | "install" | "update" | "sync" | "doctor" | "uninstall" | "visualize" | "create" | "map" | "mcp" | "freshness" | "git-analysis" | "user-profile" | "hook" | "gate" | "snapshot" | "verify" | "claims" | "context" | "telemetry" | "setup" | "ask" | "guard" | "health" | "impact" | "who-calls" | "preflight" | "postflight" | "evidence-record" | "evidence-check" | "experiment" | "aidlc" | "handoff" | "learn" | "prune" | "resources" | "audit" | "skill";

const COMMANDS: Command[] = ["initialize", "providers", "install", "create", "update", "sync", "doctor", "uninstall", "visualize", "map", "mcp", "freshness", "git-analysis", "user-profile", "hook", "gate", "snapshot", "verify", "claims", "context", "telemetry", "setup", "ask", "guard", "health", "impact", "who-calls", "preflight", "postflight", "evidence-record", "evidence-check", "experiment", "aidlc", "handoff", "learn", "prune", "resources", "audit", "skill"];

interface Options {
  command: Command;
  root: string;
  ides: IdeId[];
  yes: boolean;
  dryRun: boolean;
  force: boolean;
  json: boolean;
  openBrowser: boolean;
  graphType: string;
  update_: boolean;
  files: string[];
  threshold: number;
  window: number;
  hookEvent?: string;
  gateName?: string;
  base: string;
  positional?: string;   // action (claims) or task (context)
  positionals: string[];
  intent?: string;
  id?: string;
  full?: boolean;
  impactOnly?: boolean;
  transitive?: boolean;
  statement?: string;
  evidence?: string;
  confidence?: string;
  author?: string;
  budget: number;
  strict: boolean;
  host: string;
  failOn?: string;
  providerPolicy?: ProviderPolicy;
  offline: boolean;
  requireProviders?: boolean;
  expertMode: boolean;
  providerAction?: "status" | "install" | "repair" | "upgrade" | "expose" | "hide" | "purge" | "index";
  providerName?: ProviderName;
  note?: string;
  targetIde?: string;
  /** handoff: where to write the portable packet. */
  out?: string;
  markdown?: boolean;
  withoutRequest?: boolean;
  title?: string;
  rule?: string;
  description?: string;
  topic?: string;
  trigger?: string;
  area?: string;
  ttlDays: number;
  share: boolean;
  provenance?: "human" | "agent" | "unknown";
  unit?: string;
  inputPath?: string;
  volatilePaths: string[];
  sensitivePaths: string[];
}

function usage(all = false): string {
  const simple = `graphward — gives your coding agent a map of your codebase.

Usage:
  graphward                 Set up this project (interactive), or update it if already set up
  graphward status          Check that GraphWard is healthy and its knowledge is current
  graphward update          Refresh the agent integration and the code graph
  graphward verify          Run the tests affected by your changes (--full for everything)
  graphward audit [area]    Find logic, business and security problems without a model (CI)
  graphward audit record|reviewed|prove|dismiss …  Write to the findings log from a shell
  graphward uninstall       Remove GraphWard from this project

Options:
  --yes                     Don't ask; use detected agents and the built-in search
  --ide <id>                Choose agents yourself (repeatable): ${IDE_IDS.join(", ")}
  --full                    Add the semantic search: downloads tools once, takes minutes to index
  --lightweight             Built-in search only (the default); download nothing
  --plugin                  For the Claude Code plugin: keep its hooks, skills and MCP server out of the project
  --json                    Machine-readable output (status, verify)
  --version, --help         Show the version or this help

Run \`graphward --help --all\` for the advanced commands.
`;
  if (!all) return simple;
  const core = `Advanced commands (still supported; most are used by GraphWard's own hooks and skills):

Usage:
  graphward install [path] [--ide <id>...] [--yes] [--dry-run] [--force]
  graphward initialize [path] [--providers auto|full|native] [--offline] [--require-providers] [--yes] [--dry-run] [--force]
  graphward providers status|install|repair|upgrade|expose|hide|purge [graphify|cce] [path]
  graphward create [path] [--ide <id>...] [--yes]
  graphward update [path] [--dry-run] [--force]
  gw sync [path] [--files a,b] [--json]
  graphward health [path] [--strict] [--json]
  graphward doctor [path] [--json]
  graphward uninstall [path] [--dry-run] [--force]
  graphward visualize [path] [--open]
  gw map [path] [--type dependency] [--update] [--files a,b,c]
  graphward mcp [path]
  gw freshness [path] [--threshold 60] [--json]
  gw git-analysis [path] [--window 90] [--json]
  gw user-profile [path] [--json]
  gw hook <event> [path]   (internal: driven by IDE lifecycle hooks)
  gw gate <name> [path] [--base <ref>] [--fail-on error|warning] [--json]
  gw snapshot capture|replay [path] --unit <name> --input <exchange.json> --files <response-source,...> [--volatile a,b] [--sensitive a,b]
  gw verify [path] [--full|--impact] [--provenance human|agent|unknown] [--json]
  gw claims verify [path] [--json] [--strict]
  gw claims derive [path] [--json]
  gw claims add --statement "..." --evidence "src/a.ts:10-20,src/b.ts" --author "name" [path]
  gw claims list [path] [--json]
  gw context "<task>" [path] [--files a,b] [--budget 2000] [--json]
  gw prune [path] [--ttl-days 30] [--json]
  gw resources [--json]
  graphward telemetry [path] [--json]

IDE ids: ${IDE_IDS.join(", ")}
Hook events: session-start, pre-tool-use, post-tool-use, stop
Gates: env-vars, dead-exports, api-diff, migration-lint
`;
  return simple + "\n" + core + `
Advanced commands (the 4 verbs above orchestrate these; use directly if you want):
  install / create / update / uninstall [path] [--ide <id>...] [--dry-run] [--force]
  map [path] [--type dependency] [--update] [--files a,b,c]
  impact <file...> [--json]            who-calls <symbol> [--transitive] [--json]
  verify [path] [--strict] [--json]    visualize [path] [--open]
  preflight --intent "<s>" [file...]   postflight [--id <flight>] [--strict]
  handoff create --out <file.json> [--note "<s>"] [--files a,b]   pack the uncommitted work for another clone
  handoff create --markdown            the same as text for a pull request
  handoff load <file.json>             apply it here and tell the next agent session
  handoff get [<file.json>]            show a packet, with checks that no longer hold marked stale
  evidence-record [path]               evidence-check [path] [--strict] [--json]
  freshness [path] [--threshold 60]    git-analysis [path] [--window 90]
  experiment candidates|history [path] [--json]
  aidlc gate|clarify|state [phase|prompt] [path] [--json]
  skill [name] [path]                  print an internal skill that a workflow names, or list them
  user-profile [path] [--json]         prune [path] [--ttl-days 30] [--json]
`;
}

/** `handoff load <file>` and `handoff get <file>` name a packet, not a project directory. */
const takesHandoffFile = (command: string, action: string | undefined) => command === "handoff" && (action === "load" || action === "get");

function parseArgs(args: string[]): Options {
  let command: Command = "install";
  const remaining = [...args];
  if (remaining.includes("--help") || remaining.includes("-h")) {
    output.write(usage(remaining.includes("--all")));
    process.exit(0);
  }
  if (remaining[0] === "status") remaining[0] = "health"; // `status` is the simple name for health
  if (remaining[0] && (COMMANDS as string[]).includes(remaining[0])) {
    command = remaining.shift() as Command;
  } else if (remaining[0] && !remaining[0].startsWith("-")) {
    throw new Error(`Unknown command "${remaining[0]}". Run graphward --help for supported commands.`);
  } else if (remaining.length > 0) {
    // An omitted command means install only when every flag is an install flag; a stray
    // `gw --json` or a mistyped option must not silently write adapters into the project.
    const installFlags = new Set(["--ide", "--yes", "-y", "--dry-run", "--force"]);
    const unexpected = remaining.find((arg, index) => arg.startsWith("-") && !installFlags.has(arg) && !arg.startsWith("--ide=") && !(remaining[index - 1] === "--ide"));
    if (unexpected) throw new Error(`No command given and "${unexpected}" is not a setup option. Name the command explicitly. Run graphward --help for supported commands.`);
  }
  const ides: IdeId[] = [];
  let target: string | undefined;
  let yes = false;
  let dryRun = false;
  let force = false;
  let json = false;
  let openBrowser = false;
  let graphType = "dependency";
  let update_ = false;
  let files: string[] = [];
  let threshold = 60;
  let window_ = 90;
  let hookEvent: string | undefined;
  let gateName: string | undefined;
  let base = "HEAD";
  let positional: string | undefined;
  let statement: string | undefined;
  let evidence: string | undefined;
  let confidence: string | undefined;
  let author: string | undefined;
  let budget = 2000;
  let strict = false;
  let host = "claude-code";
  let failOn: string | undefined;
  let providerPolicy: ProviderPolicy | undefined;
  let offline = false;
  let requireProviders: boolean | undefined;
  let expertMode = false;
  let providerAction: Options["providerAction"];
  let providerName: ProviderName | undefined;
  const positionals: string[] = [];
  let intent: string | undefined;
  let id: string | undefined;
  let full = false;
  let impactOnly = false;
  let transitive = false;
  let note: string | undefined;
  let targetIde: string | undefined;
  let out: string | undefined;
  let markdown = false;
  let withoutRequest = false;
  let title: string | undefined;
  let rule: string | undefined;
  let description: string | undefined;
  let topic: string | undefined;
  let trigger: string | undefined;
  let area: string | undefined;
  let ttlDays = 30;
  let share = false;
  let provenance: "human" | "agent" | "unknown" | undefined;
  let unit: string | undefined;
  let inputPath: string | undefined;
  let volatilePaths: string[] = [];
  let sensitivePaths: string[] = [];

  for (let index = 0; index < remaining.length; index += 1) {
    const arg = remaining[index];
    if (arg === "--ide") {
      const value = remaining[++index];
      if (!value) throw new Error("--ide requires a value.");
      for (const ide of value.split(",")) {
        if (!isIdeId(ide)) throw new Error(`Unknown IDE "${ide}". Supported: ${IDE_IDS.join(", ")}.`);
        ides.push(ide);
      }
    } else if (arg.startsWith("--ide=")) {
      const value = arg.slice("--ide=".length);
      for (const ide of value.split(",")) {
        if (!isIdeId(ide)) throw new Error(`Unknown IDE "${ide}". Supported: ${IDE_IDS.join(", ")}.`);
        ides.push(ide);
      }
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--providers") {
      const value = remaining[++index];
      if (value !== "auto" && value !== "full" && value !== "native") throw new Error("--providers requires auto, full, or native.");
      providerPolicy = value;
    } else if (arg.startsWith("--providers=")) {
      const value = arg.slice("--providers=".length);
      if (value !== "auto" && value !== "full" && value !== "native") throw new Error("--providers requires auto, full, or native.");
      providerPolicy = value;
    } else if (arg === "--offline") {
      offline = true;
    } else if (arg === "--require-providers") {
      requireProviders = true;
    } else if (arg === "--share") {
      share = true;
    } else if (arg === "--expert") {
      expertMode = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--open") {
      openBrowser = true;
    } else if (arg === "--impact") {
      impactOnly = true;
    } else if (arg === "--full") {
      full = true;
    } else if (arg === "--transitive") {
      transitive = true;
    } else if (arg === "--intent") {
      intent = remaining[++index];
    } else if (arg.startsWith("--intent=")) {
      intent = arg.slice("--intent=".length);
    } else if (arg === "--id") {
      id = remaining[++index];
    } else if (arg.startsWith("--id=")) {
      id = arg.slice("--id=".length);
    } else if (arg === "--type") {
      const value = remaining[++index];
      if (!value) throw new Error("--type requires a value.");
      graphType = value;
    } else if (arg.startsWith("--type=")) {
      graphType = arg.slice("--type=".length);
    } else if (arg === "--update") {
      update_ = true;
    } else if (arg === "--files") {
      const value = remaining[++index];
      if (!value) throw new Error("--files requires a value.");
      files = value.split(",").map((f) => f.trim()).filter(Boolean);
    } else if (arg.startsWith("--files=")) {
      files = arg.slice("--files=".length).split(",").map((f) => f.trim()).filter(Boolean);
    } else if (arg === "--threshold") {
      const value = remaining[++index];
      if (!value) throw new Error("--threshold requires a value.");
      threshold = parseInt(value, 10);
    } else if (arg.startsWith("--threshold=")) {
      threshold = parseInt(arg.slice("--threshold=".length), 10);
    } else if (arg === "--window") {
      const value = remaining[++index];
      if (!value) throw new Error("--window requires a value.");
      window_ = parseInt(value, 10);
    } else if (arg.startsWith("--window=")) {
      window_ = parseInt(arg.slice("--window=".length), 10);
    } else if (arg === "--base") {
      const value = remaining[++index];
      if (!value) throw new Error("--base requires a value.");
      base = value;
    } else if (arg.startsWith("--base=")) {
      base = arg.slice("--base=".length);
    } else if (arg === "--statement") {
      statement = remaining[++index];
    } else if (arg.startsWith("--statement=")) {
      statement = arg.slice("--statement=".length);
    } else if (arg === "--evidence") {
      evidence = remaining[++index];
    } else if (arg.startsWith("--evidence=")) {
      evidence = arg.slice("--evidence=".length);
    } else if (arg === "--author") {
      author = remaining[++index];
    } else if (arg.startsWith("--author=")) {
      author = arg.slice("--author=".length);
    } else if (arg === "--confidence") {
      confidence = remaining[++index];
    } else if (arg.startsWith("--confidence=")) {
      confidence = arg.slice("--confidence=".length);
    } else if (arg === "--budget") {
      budget = parseInt(remaining[++index] ?? "", 10);
    } else if (arg.startsWith("--budget=")) {
      budget = parseInt(arg.slice("--budget=".length), 10);
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--host") {
      host = remaining[++index] ?? host;
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    } else if (arg === "--fail-on") {
      const value = remaining[++index];
      if (!value) throw new Error("--fail-on requires a value.");
      failOn = value;
    } else if (arg.startsWith("--fail-on=")) {
      failOn = arg.slice("--fail-on=".length);
    } else if (arg === "--note") {
      note = remaining[++index];
    } else if (arg.startsWith("--note=")) {
      note = arg.slice("--note=".length);
    } else if (arg === "--target-ide" || arg === "--target") {
      targetIde = remaining[++index];
    } else if (arg.startsWith("--target-ide=") || arg.startsWith("--target=")) {
      targetIde = arg.slice(arg.indexOf("=") + 1);
    } else if (arg === "--out") {
      out = remaining[++index];
      if (!out) throw new Error("--out requires a file path.");
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else if (arg === "--markdown") {
      markdown = true;
    } else if (arg === "--no-request") {
      withoutRequest = true;
    } else if (arg === "--title") {
      title = remaining[++index];
    } else if (arg.startsWith("--title=")) {
      title = arg.slice("--title=".length);
    } else if (arg === "--ttl-days") {
      const value = remaining[++index];
      if (!value) throw new Error("--ttl-days requires a number.");
      ttlDays = parseInt(value, 10);
    } else if (arg.startsWith("--ttl-days=")) {
      ttlDays = parseInt(arg.slice("--ttl-days=".length), 10);
    } else if (arg === "--rule") {
      rule = remaining[++index];
    } else if (arg.startsWith("--rule=")) {
      rule = arg.slice("--rule=".length);
    } else if (arg === "--description") {
      description = remaining[++index];
    } else if (arg.startsWith("--description=")) {
      description = arg.slice("--description=".length);
    } else if (arg === "--topic") {
      topic = remaining[++index];
    } else if (arg.startsWith("--topic=")) {
      topic = arg.slice("--topic=".length);
    } else if (arg === "--trigger") {
      trigger = remaining[++index];
    } else if (arg.startsWith("--trigger=")) {
      trigger = arg.slice("--trigger=".length);
    } else if (arg === "--area") {
      area = remaining[++index];
    } else if (arg.startsWith("--area=")) {
      area = arg.slice("--area=".length);
    } else if (arg === "--unit") {
      unit = remaining[++index];
    } else if (arg.startsWith("--unit=")) {
      unit = arg.slice("--unit=".length);
    } else if (arg === "--input") {
      inputPath = remaining[++index];
    } else if (arg.startsWith("--input=")) {
      inputPath = arg.slice("--input=".length);
    } else if (arg === "--volatile") {
      volatilePaths = (remaining[++index] ?? "").split(",").filter(Boolean);
    } else if (arg.startsWith("--volatile=")) {
      volatilePaths = arg.slice("--volatile=".length).split(",").filter(Boolean);
    } else if (arg === "--sensitive") {
      sensitivePaths = (remaining[++index] ?? "").split(",").filter(Boolean);
    } else if (arg.startsWith("--sensitive=")) {
      sensitivePaths = arg.slice("--sensitive=".length).split(",").filter(Boolean);
    } else if (arg === "--provenance") {
      const val = remaining[++index];
      if (val === "human" || val === "agent" || val === "unknown") provenance = val;
    } else if (arg.startsWith("--provenance=")) {
      const val = arg.slice("--provenance=".length);
      if (val === "human" || val === "agent" || val === "unknown") provenance = val as any;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option "${arg}".`);
    } else if (command === "hook" && hookEvent === undefined) {
      hookEvent = arg;
    } else if (command === "gate" && gateName === undefined) {
      gateName = arg;
    } else if ((command === "claims" || command === "context" || command === "experiment" || command === "aidlc" || command === "handoff" || command === "learn" || command === "snapshot" || command === "skill") && positional === undefined) {
      positional = arg;
    } else if (command === "providers" && providerAction === undefined) {
      if (!["status", "install", "repair", "upgrade", "expose", "hide", "purge", "index"].includes(arg)) throw new Error(`Unknown providers action "${arg}".`);
      providerAction = arg as Options["providerAction"];
    } else if (command === "providers" && providerName === undefined && (arg === "graphify" || arg === "cce")) {
      providerName = arg;
    } else if (!target) {
      target = arg;
      if (command === "aidlc" || command === "experiment" || command === "ask" || command === "guard" || command === "impact" || command === "who-calls" || command === "audit" || takesHandoffFile(command, positional)) {
        positionals.push(arg);
      }
    } else {
      positionals.push(arg);
      if (!target) target = arg;
    }
  }
  // For commands whose positionals are a payload (not a path), the root is cwd.
  const positionalIsPayload = command === "impact" || command === "who-calls" || command === "preflight" || command === "ask" || command === "guard" || command === "aidlc" || command === "audit" || takesHandoffFile(command, positional);
  return {
    command,
    root: path.resolve(positionalIsPayload ? process.cwd() : (target ?? process.cwd())),
    ides: [...new Set(ides)],
    yes,
    dryRun,
    force,
    json,
    openBrowser,
    graphType,
    update_,
    files,
    threshold,
    window: window_,
    hookEvent,
    gateName,
    base,
    positional,
    positionals,
    intent,
    id,
    full,
    impactOnly,
    transitive,
    statement,
    evidence,
    confidence,
    author,
    budget: Number.isNaN(budget) ? 2000 : budget,
    strict,
    host,
    failOn,
    providerPolicy,
    offline,
    requireProviders,
    expertMode,
    providerAction,
    providerName,
    note,
    targetIde,
    out,
    markdown,
    withoutRequest,
    title,
    rule,
    description,
    topic,
    trigger,
    area,
    ttlDays,
    share,
    provenance,
    unit,
    inputPath,
    volatilePaths,
    sensitivePaths,
  };
}

async function selectIdes(options: Options, readline: any): Promise<IdeId[]> {
  if (options.ides.length > 0) {
    return options.ides;
  }
  const { detectIdes } = await import("../orchestrators/setup.js");
  const detected = detectIdes(options.root);
  if (options.yes || !readline) {
    if (detected.length > 0) return detected;
    output.write("No AI IDE detected (no project markers, no globally installed IDE config). Installing the generic adapter — slash commands like /graphward will not be available. Re-run with --ide <id> to target your IDE.\n");
    return ["generic"];
  }
  const defaultChoices = detected.length > 0 ? detected.join(", ") : "generic";
  output.write(`\nSelect target AI IDE adapter(s):\n${IDE_IDS.map((ide, i) => `  ${i + 1}. ${ide}${detected.includes(ide) ? " (auto-detected)" : ""}`).join("\n")}\n`);
  const answer = (await readline.question(`Adapter numbers or names, comma-separated [${defaultChoices}]: `)) as string;
  const rawChoices = answer.trim().length === 0 ? (detected.length > 0 ? detected : ["generic"]) : answer.split(",").map((part: string) => part.trim());
  const mapped = rawChoices.map((choice: string) => {
    const numbered = Number.parseInt(choice, 10);
    const candidate = Number.isNaN(numbered) ? choice : IDE_IDS[numbered - 1];
    if (!candidate || !isIdeId(candidate)) throw new Error(`Unknown IDE selection "${choice}". Supported: ${IDE_IDS.join(", ")}.`);
    return candidate;
  });
  return [...new Set(mapped)] as IdeId[];
}

function printActions(actions: FileAction[]): void {
  for (const action of actions) {
    const detail = action.message ? ` - ${action.message}` : "";
    output.write(`${action.status.padEnd(9)} ${action.path}${detail}\n`);
  }
}

function printResult(label: string, result: OperationResult, dryRun: boolean): void {
  printActions(result.actions);
  const prefix = dryRun ? "Dry run:" : `${label}:`;
  output.write(`${prefix} ${result.changed} changed, ${result.conflicts} conflict(s).\n`);
  if (!dryRun && result.actions.some(action => action.path === '.codex/hooks.json' && ['created', 'updated', 'unchanged'].includes(action.status))) output.write('Codex: review and trust the exact generated hook definitions with /hooks in a trusted project before relying on edit guardrails. Installation alone does not enable enforcement.\n');
}

async function readStdin(): Promise<string> {
  if (input.isTTY) return ""; // no piped payload
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Flags `graphward` accepts without a command (the setup flow). */
function startInvocation(args: string[]): { yes: boolean; ides: IdeId[]; profile?: "full" | "lightweight"; offline: boolean; plugin?: boolean } | undefined {
  const parsed: ReturnType<typeof startInvocation> & object = { yes: false, ides: [], offline: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--yes" || arg === "-y") parsed.yes = true;
    else if (arg === "--lightweight" || arg === "--full") {
      const profile = arg === "--full" ? "full" : "lightweight";
      if (parsed.profile && parsed.profile !== profile) throw new Error("Choose one: --full or --lightweight.");
      parsed.profile = profile;
    }
    else if (arg === "--offline") parsed.offline = true;
    else if (arg === "--plugin") parsed.plugin = true;
    else if (arg === "--ide" || arg.startsWith("--ide=")) {
      const value = arg === "--ide" ? args[++index] : arg.slice("--ide=".length);
      if (!value) throw new Error("--ide requires a value.");
      for (const ide of value.split(",")) {
        if (!isIdeId(ide)) throw new Error(`Unknown IDE "${ide}". Supported: ${IDE_IDS.join(", ")}.`);
        parsed.ides.push(ide);
      }
    } else return undefined;
  }
  return parsed;
}

/** `status` / `update` in their simple form: a target path and the few flags they document. */
function simpleCommand(args: string[], allowed: string[]): { root: string; flags: Set<string> } | undefined {
  const flags = new Set<string>();
  let root: string | undefined;
  for (const arg of args) {
    if (allowed.includes(arg)) flags.add(arg);
    else if (!arg.startsWith("-") && root === undefined) root = arg;
    else return undefined;
  }
  return { root: path.resolve(root ?? process.cwd()), flags };
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const { Ui } = await import("./ui.js");
  const start = startInvocation(args);
  if (start) {
    const ui = new Ui(input, output);
    if (!args.length && !ui.interactive) { output.write(usage()); return; }
    if (!ui.interactive && !start.yes) throw new Error("No terminal to ask in: run `graphward --yes` to set up with the detected agents, or see `graphward --help`.");
    const { runStart } = await import("./setup-flow.js");
    process.exitCode = await runStart(ui, { root: process.cwd(), version: await packageVersion(), yes: start.yes, ides: start.ides, profile: start.profile, offline: start.offline, plugin: start.plugin });
    return;
  }
  if (args[0] === "status") {
    const simple = simpleCommand(args.slice(1), ["--json"]);
    if (simple) {
      if (simple.flags.has("--json")) {
        const { runHealth } = await import("../orchestrators/health.js");
        const health = await runHealth(simple.root);
        output.write(`${JSON.stringify(health.json, null, 2)}\n`);
        process.exitCode = health.ok ? 0 : 1;
        return;
      }
      const { runStatus } = await import("./setup-flow.js");
      process.exitCode = await runStatus(new Ui(input, output), simple.root, { version: await packageVersion() });
      return;
    }
  }
  if (args[0] === "update") {
    const simple = simpleCommand(args.slice(1), ["--force"]);
    if (simple) {
      const { runUpdate } = await import("./setup-flow.js");
      process.exitCode = await runUpdate(new Ui(input, output), { root: simple.root, version: await packageVersion(), force: simple.flags.has("--force") });
      return;
    }
  }
  if (process.argv.length === 3 && process.argv[2] === "--version") {
    output.write(`${await packageVersion()}\n`);
    return;
  }
  const options = parseArgs(process.argv.slice(2));

  if (options.command === "hook") {
    const { runHook, normalizeInput, isHookEvent, isHookHost } = await import("../hooks/index.js");
    const event = options.hookEvent ?? "";
    if (!isHookEvent(event)) {
      // Unknown event — fail safe (allow) rather than break the host session.
      process.exitCode = 0;
      return;
    }
    const host = isHookHost(options.host) ? options.host : "claude-code";
    const payload = normalizeInput(host, await readStdin());
    // The host passes the project directory as cwd; honour it over the process cwd.
    const { resolveHookProjectRoot } = await import("../hooks/index.js");
    const explicit = options.root !== process.cwd();
    const root = explicit ? path.resolve(options.root) : resolveHookProjectRoot(payload.cwd ?? process.cwd(), process.env.CLAUDE_PROJECT_DIR);
    const result = await runHook(event, root, payload, host);
    if (result.stdout) output.write(`${result.stdout}\n`);
    process.exitCode = result.exitCode;
    return;
  }

  const version = await packageVersion();
  let readline: any = null;
  const usePrompt = !options.yes && input.isTTY;
  if (usePrompt) {
    readline = createInterface({ input, output });
  }

  const promptOverwrite = createPromptOverwrite(readline);

  if (options.command === "providers") {
    const { PROVIDER_NAMES, providerStatus, installProvider, inspectProjectProviderRuns, prepareProviders, purgeProjectProviderCache } = await import("../providers/index.js");
    const { setProviderExpertMode } = await import("../config/index.js");
    const action = options.providerAction ?? "status";
    if (action === "expose" || action === "hide") {
      if (action === "expose" && !options.expertMode) {
        output.write("Raw provider evidence is an expert surface. Re-run `providers expose --expert` to enable it explicitly.\n");
        process.exitCode = 2;
      } else {
        await setProviderExpertMode(options.root, action === "expose");
        output.write(action === "expose" ? "Expert provider tools enabled for the GraphWard MCP server.\n" : "Expert provider tools hidden; consolidated GraphWard tools remain available.\n");
      }
      if (readline) readline.close();
      return;
    }
    if (action === "index") {
      // Full, unbounded CCE index build. prepare_task_context runs this detached when the
      // index is missing or stale, so a slow first index never blocks a task.
      const { runCceIndex, clearCceBackgroundJob } = await import("../providers/cce.js");
      try {
        const result = await runCceIndex(options.root, { onProgress: message => process.stderr.write(message + "\n") });
        output.write(`${result.message}\n`);
        process.exitCode = result.ok ? 0 : 1;
      } finally { await clearCceBackgroundJob(options.root); }
      if (readline) readline.close();
      return;
    }
    if (action === "purge") {
      await purgeProjectProviderCache(options.root);
      output.write("Removed the project-local provider indexes and manifests. Shared provider installations were preserved.\n");
      if (readline) readline.close();
      return;
    }
    const names = options.providerName ? [options.providerName] : [...PROVIDER_NAMES];
    if (action === "install" || action === "repair" || action === "upgrade") {
      const statuses = [];
      for (const name of names) statuses.push(await installProvider(name, { dryRun: options.dryRun }));
      if (!options.dryRun) await prepareProviders(options.root, { installMissing: false });
      if (options.json) output.write(`${JSON.stringify(statuses, null, 2)}\n`);
      else for (const status of statuses) output.write(`${status.displayName}: ${status.health} — ${status.message}\n`);
      process.exitCode = statuses.some((status) => status.health !== "healthy" && !options.dryRun) ? 1 : 0;
      if (readline) readline.close();
      return;
    }
    const { loadGwConfig } = await import("../config/index.js");
    const providerConfig = await loadGwConfig(options.root);
    const disabled = providerConfig.providers.policy === "native";
    const [statuses, projectRuns] = await Promise.all([
      Promise.all(names.map((name) => providerStatus(name, { disabled }))),
      inspectProjectProviderRuns(options.root, { disabled }),
    ]);
    const selectedRuns = projectRuns.filter((status) => names.includes(status.name));
    if (options.json) output.write(`${JSON.stringify({ policy: providerConfig.providers.policy, requireProviders: providerConfig.providers.requireProviders, binaries: statuses, projectRuns: selectedRuns }, null, 2)}\n`);
    else {
      for (const status of statuses) output.write(`${status.displayName} binary: ${status.health} — ${status.message}\n`);
      for (const status of selectedRuns) output.write(`${status.name} project state: ${status.health} — ${status.message}\n`);
    }
    const hardFailure = statuses.some((status) => status.health === "error") || (providerConfig.providers.requireProviders && (statuses.some((status) => status.health !== "healthy") || selectedRuns.some((status) => status.health !== "current")));
    process.exitCode = hardFailure ? 1 : 0;
    if (readline) readline.close();
    return;
  }

  if (options.command === "initialize") {
    const ides = await selectIdes(options, readline);
    const { runInitialization } = await import("../orchestrators/initialize.js");
    const onProgress = options.json ? undefined : (msg: string) => output.write(`  ${msg}\n`);
    const result = await runInitialization(options.root, {
      ides,
      packageVersion: version,
      policy: options.providerPolicy,
      offline: options.offline,
      requireProviders: options.requireProviders,
      dryRun: options.dryRun,
      force: options.force,
      expertMode: options.expertMode,
      promptOverwrite,
      onProgress,
    });
    if (options.json) output.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (!options.dryRun && result.generationBriefPath) {
      output.write(`Initialization evidence is ready. Run the installed initialize-graphward workflow to synthesize and validate GraphWard-owned knowledge from ${result.generationBriefPath}.\n`);
    }
    process.exitCode = result.ok ? 0 : 1;
    if (readline) readline.close();
    return;
  }

  if (options.command === "setup") {
    const ides = await selectIdes(options, readline);
    const { runSetup, mcpRegistrationHint } = await import("../orchestrators/setup.js");
    const result = await runSetup(options.root, {
      ides,
      packageVersion: version,
      dryRun: options.dryRun,
      force: options.force,
      promptOverwrite,
    });
    if (options.json) {
      output.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      for (const line of result.logs) output.write(`  ${line}\n`);
      if (!options.dryRun) output.write(mcpRegistrationHint(options.root, result.ides));
    }
    process.exitCode = result.installOp.conflicts > 0 ? 1 : 0;
    if (readline) readline.close();
    return;
  }

  if (options.command === "ask") {
    const { runAsk } = await import("../orchestrators/ask.js");
    const query = options.positionals.join(" ").trim();
    if (!query) {
      output.write("Usage: graphward ask \"<question>\" | <file...>\n");
      process.exitCode = 1;
      if (readline) readline.close();
      return;
    }
    const result = await runAsk(options.root, query, options.positionals, { full: options.full });
    output.write(options.json ? `${JSON.stringify(result.json, null, 2)}\n` : result.text);
    if (readline) readline.close();
    return;
  }

  if (options.command === "guard") {
    const { preflight, postflight, renderFlightReport } = await import("../flight/index.js");
    const intent = options.intent || options.positionals[0];
    const isPreflight = options.positionals.length > 0 || !!options.intent;
    if (isPreflight) {
      const files = options.intent ? options.positionals : options.positionals.slice(1);
      const { ensureFreshGraph } = await import("../graph/index.js");
      await ensureFreshGraph(options.root);
      const record = await preflight(options.root, { intent, files });
      try {
        const { recordEvidenceHashes } = await import("../evidence/index.js");
        if (existsSync(path.join(options.root, ".graphward", "knowledge-base"))) await recordEvidenceHashes(options.root);
      } catch { /* best-effort */ }
      if (options.json) {
        output.write(`${JSON.stringify(record, null, 2)}\n`);
      } else {
        output.write(`Flight opened: ${record.id}\n  Intent: ${record.intent}\n`);
        output.write(`  Declared files (${record.declaredFiles.length}): ${record.declaredFiles.join(", ") || "none"}\n`);
        output.write(`  Predicted radius: ${record.predictedRadius.files.length} file(s), ${record.predictedRadius.direct.length} direct dependent(s)\n`);
        output.write("  …make your edits, then run `graphward guard` to audit.\n");
      }
    } else {
      const result = await postflight(options.root, {});
      if ("error" in result) {
        output.write(`${result.error}\n`);
        process.exitCode = 1;
        if (readline) readline.close();
        return;
      }
      output.write(options.json ? `${JSON.stringify(result.record, null, 2)}\n` : renderFlightReport(result.record, result.report));
      if (options.strict && result.report.verdict === "flagged") process.exitCode = 1;
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "health") {
    const { runHealth } = await import("../orchestrators/health.js");
    const result = await runHealth(options.root);
    output.write(options.json ? `${JSON.stringify(result.json, null, 2)}\n` : result.text);
    if (options.openBrowser) {
      const { generateDashboardHTML } = await import("../visualizer/index.js");
      const html = await generateDashboardHTML(options.root);
      const outPath = path.join(options.root, ".graphward", "dashboard.html");
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, html, "utf8");
      output.write(`  Dashboard: ${outPath}\n`);
    }
    if (options.strict && !result.ok) process.exitCode = 1;
    if (readline) readline.close();
    return;
  }

  if (options.command === "skill") {
    const { engineList, engineText } = await import("../adapters/index.js");
    const name = options.positional;
    if (!name) { output.write(engineList()); return; }
    const text = await engineText(options.root, name);
    if (text === undefined) throw new Error(`No skill named "${name}". Run graphward skill for the list.`);
    output.write(text);
    return;
  }

  if (options.command === "freshness") {
    const { writeFreshnessReport } = await import("../freshness/index.js");
    const { reportPath, report } = await writeFreshnessReport(options.root, options.threshold);
    if (options.json) {
      output.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      output.write(`Freshness report: ${reportPath}\n`);
      output.write(`  ${report.scores.length} documents scanned\n`);
      output.write(`  Drift decision: ${report.driftDecision}\n`);
      const stale = report.scores.filter((s) => s.action !== "none");
      if (stale.length > 0) {
        output.write(`  ${stale.length} document(s) need attention:\n`);
        for (const s of stale) output.write(`    ${s.score.toString().padStart(3)} ${s.docPath}\n`);
      }
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "verify") {
    const { runVerification, changedFiles, runningVerification, readRecords, requiredCheckCommands, differingFiles, VERIFYING_ENV, VERIFY_ORIGIN_ENV } = await import("../verify/index.js");
    const { loadHookConfig, runEarlyVerify } = await import("../hooks/index.js");
    // Started by the post-edit hook: wait for quiet, then run what Stop would. Never prints.
    if (process.env[VERIFY_ORIGIN_ENV] === "early") { await runEarlyVerify(options.root).catch(() => undefined); if (readline) readline.close(); return; }
    const config = await loadHookConfig(options.root);
    const cf = await changedFiles(options.root);
    // Progress goes to stderr: a background run must show what it is doing before it finishes.
    const progress = (message: string) => { if (!options.json) process.stderr.write(`${message}\n`); };
    // Two runs of one suite only slow each other down: wait for the live one, and take its result
    // when it checked the same commands on the bytes that are here now.
    let joined: Awaited<ReturnType<typeof runVerification>> | undefined;
    const live = process.env[VERIFYING_ENV] ? undefined : await runningVerification(options.root);
    if (live) {
      progress(`A verification of this project is already running (process ${live.pid}, started ${live.startedAt}); waiting for it.`);
      while ((await runningVerification(options.root))?.token === live.token) await new Promise(resolve => setTimeout(resolve, 1000));
      const finished = (await readRecords(options.root))[0];
      if (!options.full && !options.impactOnly && finished && Date.parse(finished.createdAt) >= Date.parse(live.startedAt)
        // A run that vouches for part of the change only is not what was asked for here.
        && !finished.affectedSelection?.uncovered && JSON.stringify(finished.plannedCommands) === JSON.stringify(await requiredCheckCommands(options.root)) && !(await differingFiles(options.root, Object.keys(live.files), live.files)).length) {
        progress("Using its result.");
        joined = { record: finished, receipt: finished, noCommands: finished.commands.length === 0 };
      }
    }
    const interrupt = new AbortController();
    const stop = () => interrupt.abort();
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
    let outcome: Awaited<ReturnType<typeof runVerification>>;
    try { outcome = joined ?? await runVerification(options.root, {
      commands: config.verifyCommands.length > 0 ? config.verifyCommands : undefined,
      timeoutMs: typeof config.verifyTimeoutMs === "number" ? config.verifyTimeoutMs : undefined,
      mode: options.impactOnly && !options.full ? "impact" : "baseline",
      affected: !options.full && !options.impactOnly && config.verifyScope === "affected",
      changedFiles: cf,
      // The wider affected tests Stop left for later; they never grow into the whole suite.
      ...(process.env[VERIFY_ORIGIN_ENV] === "background" ? { origin: "background" as const, affectedOnly: true, affectedPartial: true } : {}),
      provenance: options.provenance ?? "unknown",
      resume: !options.full,
      signal: interrupt.signal,
      onProgress: progress,
    }); } catch (error) {
      if (!interrupt.signal.aborted) throw error;
      progress("Verification interrupted; checks that already passed are kept for the next run.");
      process.exitCode = 130;
      if (readline) readline.close();
      return;
    } finally { for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, stop); }
    const { record, noCommands } = outcome;
    if (options.json) {
      output.write(`${JSON.stringify(record, null, 2)}\n`);
    } else if (noCommands) {
      output.write("No check commands detected. Set hooks.verifyCommands in .graphward/gw.config.json.\n");
    } else {
      for (const run of record.commands) {
        output.write(`${run.exitCode === 0 ? "PASS" : "FAIL"}  ${run.command}  (${run.durationMs}ms${run.passedAt ? `, reused from ${run.passedAt}` : ""})\n`);
      }
      const covered = Object.keys(record.files).length;
      const scope = record.affectedSelection ? `affected tests (${record.affectedSelection.tests.length} file(s))` : "required baseline";
      if (record.selectionReason && (record.affectedSelection || config.verifyScope === "affected")) output.write(`Scope: ${record.selectionReason}\n`);
      output.write(`Verdict: ${record.verdict.toUpperCase()} — ${record.requiredChecksSatisfied ? `${scope} covers ${covered} changed file(s)` : "local check result only; required baseline remains unverified"}.\n`);
      if (record.verdict === "fail") {
        const failing = record.commands.find((r) => r.exitCode !== 0);
        if (failing?.outputTail) output.write(`${failing.outputTail.trimEnd()}\n`);
      }
    }
    process.exitCode = record.verdict === "pass" ? 0 : 1;
    if (readline) readline.close();
    return;
  }

  if (options.command === "gate") {
    const { runGate, isGateName, GATE_NAMES } = await import("../gates/index.js");
    if (!options.gateName || !isGateName(options.gateName)) {
      output.write(`Unknown gate "${options.gateName ?? ""}". Available: ${GATE_NAMES.join(", ")}.\n`);
      process.exitCode = 2;
      if (readline) readline.close();
      return;
    }
    if (options.failOn && !["error", "warning", "info"].includes(options.failOn)) {
      throw new Error(`--fail-on must be error, warning, or info (got "${options.failOn}").`);
    }
    const result = await runGate(options.gateName, options.root, {
      base: options.base,
      failOn: options.failOn as "error" | "warning" | "info" | undefined,
    });
    if (options.json) {
      output.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const icon = { error: "🔴", warning: "🟡", info: "🔵" } as const;
      output.write(`Gate ${result.gate}: ${result.status.toUpperCase()} — ${result.summary}\n`);
      for (const f of result.findings) {
        const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
        output.write(`  ${icon[f.severity]} ${f.message}${loc}\n`);
      }
    }
    process.exitCode = result.status === "fail" || (result.status === "unavailable" && result.required) ? 1 : 0;
    if (readline) readline.close();
    return;
  }

  if (options.command === "snapshot") {
    const action = options.positional;
    if ((action !== "capture" && action !== "replay") || !options.unit || !options.inputPath || (action === "capture" && !options.files.length)) {
      output.write("Usage: gw snapshot capture|replay [path] --unit <name> --input <exchange.json> --files <response-source,...> [--volatile a,b] [--sensitive a,b]\n");
      process.exitCode = 2;
      if (readline) readline.close();
      return;
    }
    const { captureApiSnapshot, replayApiSnapshot } = await import("../gates/api-snapshot.js");
    const inputFile = path.resolve(process.cwd(), options.inputPath);
    const exchange = JSON.parse(await readFile(inputFile, "utf8"));
    const result = action === "capture"
      ? await captureApiSnapshot(options.root, options.unit, exchange, { volatilePaths: options.volatilePaths, sensitivePaths: options.sensitivePaths, sourceFiles: options.files })
      : await replayApiSnapshot(options.root, options.unit, exchange);
    output.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${action === "capture" ? "Captured" : "Replayed"} API snapshot '${options.unit}'.\n`);
    if (action === "replay" && "status" in result && result.status === "fail") process.exitCode = 1;
    if (readline) readline.close();
    return;
  }

  if (options.command === "claims") {
    const claims = await import("../claims/index.js");
    const action = options.positional ?? "verify";
    if (action === "add") {
      if (!options.statement || !options.evidence || !options.author) {
        output.write('claims add records an ASSERTED (unchecked) claim and requires --statement "..." --evidence "path:start-end,path2" --author "name".\nDerived facts are not hand-authored — run `claims derive` to compute them.\n');
        process.exitCode = 2;
        if (readline) readline.close();
        return;
      }
      try {
        const claim = await claims.addClaim(options.root, {
          statement: options.statement,
          evidence: claims.parseEvidenceSpec(options.evidence),
          author: options.author,
        });
        output.write(options.json
          ? `${JSON.stringify(claim, null, 2)}\n`
          : `Added ${claim.id} (asserted — not machine-checked): ${claim.statement}\n`);
      } catch (error) {
        output.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      }
    } else if (action === "list") {
      const store = await claims.loadClaims(options.root);
      if (options.json) output.write(`${JSON.stringify(store, null, 2)}\n`);
      else {
        output.write(`${store.claims.length} claim(s):\n`);
        for (const c of store.claims) output.write(`  ${c.id} [${c.kind ?? "asserted"}] ${c.statement}\n`);
      }
    } else if (action === "derive") {
      const { added, removed, total } = await claims.deriveClaims(options.root);
      output.write(options.json
        ? `${JSON.stringify({ added, removed, total }, null, 2)}\n`
        : `Derived ${total} fact(s) from source (+${added} new, -${removed} no longer true). Asserted claims left untouched.\n`);
    } else { // verify
      const report = await claims.verifyClaims(options.root);
      output.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : claims.renderVerifyReport(report));
      // A refuted derived fact is a real contradiction with the source and fails strict mode.
      if (options.strict && report.refuted + report.stale + report.missing > 0) process.exitCode = 1;
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "context") {
    const { getEngineeringContext } = await import("../context/orchestrator.js");
    const task = options.positional ?? "";
    if (!task) {
      output.write('context requires a task, e.g. context "add rate limiting" --files src/auth.ts\n');
      process.exitCode = 2;
      if (readline) readline.close();
      return;
    }
    const pack = await getEngineeringContext(options.root, { task, files: options.files, budget: options.budget });
    if (options.json) {
      output.write(`${JSON.stringify(pack, null, 2)}\n`);
    } else {
      output.write(pack.markdown);
      output.write(`\n<!-- ${pack.tokenAllocation.used}/${pack.tokenAllocation.budget} evidence tokens; confidence: ${pack.overallConfidence.toFixed(2)}; CCE fallback: ${pack.providers.cce.fallback} -->\n`);
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "telemetry") {
    const { aggregate, renderReport } = await import("../telemetry/index.js");
    const report = await aggregate(options.root);
    output.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report));
    if (readline) readline.close();
    return;
  }

  if (options.command === "git-analysis") {
    const { runGitAnalysis } = await import("../git-analysis/index.js");
    const { reportPath, analysis } = await runGitAnalysis(options.root, options.window);
    if (options.json) {
      output.write(`${JSON.stringify(analysis, null, 2)}\n`);
    } else {
      output.write(`Git analysis report: ${reportPath}\n`);
      output.write(`  ${analysis.commitsAnalyzed} commits in last ${analysis.windowDays} days\n`);
      output.write(`  ${analysis.hotspots.length} hotspots, ${analysis.coupling.length} coupled pairs\n`);
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "user-profile") {
    const { runUserProfile } = await import("../user-profile/index.js");
    const { profile, profilePath, isCI } = await runUserProfile(options.root);
    if (isCI) {
      output.write("CI environment detected — personal profile skipped.\n");
      output.write("Team preferences at .graphward/memory/team-preferences.md still apply.\n");
    } else if (options.json) {
      output.write(`${JSON.stringify(profile, null, 2)}\n`);
    } else {
      output.write(`User profile: ${profilePath}\n`);
      output.write(`  Identity: ${profile.identity.email}${profile.identity.gitHubUsername ? ` (GitHub: ${profile.identity.gitHubUsername})` : ""}\n`);
      output.write(`  Commits analysed: ${profile.gitSignals.totalCommits}\n`);
      output.write(`  Primary language: ${profile.gitSignals.primaryLanguage}\n`);
      output.write(`  Test ratio: ${Math.round(profile.gitSignals.testCommitRatio * 100)}% of commits include test files\n`);
      output.write(`  Inferred test preference: ${profile.engineeringPreferences.tests}\n`);
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "map") {
    const { buildGraph } = await import("../graph/index.js");
    const result = await buildGraph(options.root, {
      update: options.update_,
      files: options.files.length > 0 ? options.files : undefined,
      // A hook-started background rebuild never runs indexers; an explicit `gw map` does.
      scipIndexers: process.env.GRAPHWARD_BACKGROUND_INDEX !== "1",
    });
    output.write(`Graph built: ${result.graphPath}\n`);
    output.write(`  ${result.nodeCount} nodes, ${result.edgeCount} edges (${result.fileCount} source files scanned)\n`);
    if (result.wasIncremental) output.write("  [incremental update]\n");
    for (const run of result.scipIndexers ?? []) {
      if (run.skipped === "not-installed") continue;
      output.write(`  ${run.tool}: ${run.skipped === "current" ? "index current" : run.ok ? `indexed in ${(run.elapsedMs / 1000).toFixed(1)} s` : `failed (${run.detail}); graph built without it`}\n`);
    }
    if (result.scip?.indexes.length) output.write(`  SCIP: ${result.scip.edgesAdded} call edges added, ${result.scip.edgesConfirmed} confirmed\n`);
    if (readline) readline.close();
    return;
  }

  if (options.command === "impact") {
    const { ensureFreshGraph, analyzeImpact } = await import("../graph/index.js");
    const files = options.files.length > 0 ? options.files : options.positionals;
    if (files.length === 0) {
      output.write("Usage: graphward impact <file...> [--json]\n");
      process.exitCode = 1;
      if (readline) readline.close();
      return;
    }
    const fresh = await ensureFreshGraph(options.root);
    const result = await analyzeImpact(options.root, files);
    if (options.json) {
      output.write(`${JSON.stringify(fresh.staleWarning ? { ...result, staleWarning: fresh.staleWarning } : result, null, 2)}\n`);
    } else {
      output.write(`Impact of changing: ${files.join(", ")}\n`);
      if (fresh.staleWarning) output.write(`  ⚠ ${fresh.staleWarning}\n`);
      output.write(`  Direct (${result.direct.length}): ${result.direct.slice(0, 20).join(", ") || "none"}\n`);
      output.write(`  Indirect (${result.indirect.length}): ${result.indirect.slice(0, 20).join(", ") || "none"}\n`);
      if (result.testsToRun.length > 0) output.write(`  Tests to run (${result.testsToRun.length}): ${result.testsToRun.join(", ")}\n`);
      for (const note of result.riskNotes) output.write(`  ⚠ ${note}\n`);
      if (result.direct.length === 0 && result.indirect.length === 0) {
        output.write("  No dependents found (or no graph — run `map` first).\n");
      }
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "audit" && ["record", "reviewed", "prove", "dismiss"].includes(options.positionals[0] ?? "")) {
    // The same log writes as the MCP tool, for agents that only have a shell (subagents, other IDEs).
    const audit = await import("../audit/index.js");
    const [action, ...rest] = options.positionals;
    try {
      let result: unknown;
      if (action === "record") {
        if (!rest[0]) throw new Error("Usage: graphward audit record '<finding JSON: category, severity, file, line, title, example?, fix?, ask?>'");
        result = await audit.recordFinding(options.root, JSON.parse(rest[0]) as import("../audit/index.js").ModelFinding);
      } else if (action === "reviewed") {
        if (!rest.length) throw new Error("Usage: graphward audit reviewed '<route key or file>' ['<route key or file>' ...]");
        const scope = await audit.auditScope(options.root, "all");
        result = await audit.markReviewed(options.root, rest, await audit.inventoryFor(options.root, scope.files));
      } else if (action === "prove") {
        if (rest.length < 2) throw new Error("Usage: graphward audit prove <id> <test file> ['<command>']");
        result = await audit.proveFinding(options.root, rest[0], rest[1], rest[2]);
      } else {
        if (rest.length < 3) throw new Error("Usage: graphward audit dismiss <id> <file:line> '<reason>'");
        result = await audit.dismissFinding(options.root, rest[0], rest.slice(2).join(" "), rest[1]);
      }
      output.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      output.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "audit") {
    // Model-free audit for CI: rules plus the findings log; exits 1 while a high-severity finding is open.
    const { scanArea } = await import("../audit/index.js");
    const scan = await scanArea(options.root, options.positionals[0]);
    const blocking = scan.active.filter(finding => finding.severity === "high" && (finding.status === "open" || finding.status === "confirmed"));
    if (options.json) {
      output.write(`${JSON.stringify(scan, null, 2)}\n`);
    } else {
      output.write(`GraphWard audit: ${scan.area}, ${scan.files} file(s), ${scan.ms} ms\n`);
      for (const finding of scan.active) output.write(`  ${finding.id}  ${finding.severity.padEnd(6)} ${finding.status.padEnd(9)} ${finding.file}:${finding.line}  ${finding.title}${finding.ask && finding.status === "open" ? "  [needs your intent]" : ""}\n`);
      if (scan.remembered.length) output.write(`  ${scan.remembered.length} earlier answer(s) still apply (not raised again).\n`);
      if (!scan.active.length) output.write("  No findings.\n");
      output.write(`Findings log: .graphward/findings/README.md\n`);
    }
    if (blocking.length) process.exitCode = 1;
    if (readline) readline.close();
    return;
  }

  if (options.command === "who-calls") {
    const { ensureFreshGraph, whoCalls } = await import("../graph/index.js");
    const name = options.positionals[0];
    if (!name) {
      output.write("Usage: graphward who-calls <symbol> [--transitive] [--json]\n");
      process.exitCode = 1;
      if (readline) readline.close();
      return;
    }
    const fresh = await ensureFreshGraph(options.root);
    const result = await whoCalls(options.root, name, { transitive: options.transitive });
    if (options.json) {
      output.write(`${JSON.stringify(fresh.staleWarning ? { ...result, staleWarning: fresh.staleWarning } : result, null, 2)}\n`);
    } else {
      if (result.unresolved) {
        output.write(`${result.unresolved}\n`);
      } else {
        output.write(`Callers of ${name} (${result.matched.length} definition(s), ${result.callers.length} caller(s)):\n`);
        for (const c of result.callers) {
          output.write(`  ${c.label}  [${c.confidence}]  ${c.evidence[0] ?? ""}\n`);
        }
        if (result.callers.length === 0) output.write("  No callers found in the graph.\n");
        if (result.alsoUsedIn) output.write(`Also used in (no call edge in the graph):\n${result.alsoUsedIn.map(use => `  ${use}\n`).join("")}`);
      }
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "preflight") {
    const { preflight } = await import("../flight/index.js");
    if (!options.intent) {
      output.write("Usage: graphward preflight --intent \"<what you're changing>\" [file...]\n");
      process.exitCode = 1;
      if (readline) readline.close();
      return;
    }
    const files = options.files.length > 0 ? options.files : options.positionals;
    const record = await preflight(options.root, { intent: options.intent, files });
    if (options.json) {
      output.write(`${JSON.stringify(record, null, 2)}\n`);
    } else {
      output.write(`Flight opened: ${record.id}\n`);
      output.write(`  Intent: ${record.intent}\n`);
      output.write(`  Declared files (${record.declaredFiles.length}): ${record.declaredFiles.join(", ") || "none"}\n`);
      output.write(`  Predicted radius: ${record.predictedRadius.files.length} file(s), ${record.predictedRadius.direct.length} direct / ${record.predictedRadius.indirect.length} indirect dependents\n`);
      output.write(`  Run \`graphward postflight --id ${record.id}\` after editing.\n`);
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "postflight") {
    const { postflight, renderFlightReport } = await import("../flight/index.js");
    const result = await postflight(options.root, { id: options.id || undefined });
    if ("error" in result) {
      output.write(`${result.error}\n`);
      process.exitCode = 1;
      if (readline) readline.close();
      return;
    }
    if (options.json) {
      output.write(`${JSON.stringify(result.record, null, 2)}\n`);
    } else {
      output.write(renderFlightReport(result.record, result.report));
    }
    if (options.strict && result.report.verdict === "flagged") process.exitCode = 1;
    if (readline) readline.close();
    return;
  }

  if (options.command === "handoff") {
    const { createSessionHandoff, getSessionHandoff, listActiveFlights } = await import("../flight/index.js");
    const subAction = options.positional || "create";
    if (!["create", "get", "list", "load"].includes(subAction)) throw new Error(`Unknown handoff action "${subAction}". Use create, get, list or load.`);
    const portable = await import("../flight/portable.js");
    const packetFile = options.positionals[0];

    if (subAction === "load") {
      if (!packetFile) throw new Error("Usage: graphward handoff load <file.json>");
      const loaded = await portable.loadPortableHandoff(options.root, packetFile);
      if (options.json) {
        output.write(`${JSON.stringify({ id: loaded.handoff.id, applied: loaded.applied, leftOut: loaded.handoff.leftOut, checks: loaded.checks, review: loaded.review }, null, 2)}\n`);
      } else {
        output.write(`Loaded ${loaded.handoff.id} (from ${loaded.handoff.base.commit.slice(0, 7)}${loaded.handoff.base.branch ? ` on ${loaded.handoff.base.branch}` : ""}).\n`);
        output.write(loaded.applied.length ? `  Applied, not committed: ${loaded.applied.join(", ")}\n` : "  It carries no uncommitted changes.\n");
        for (const item of loaded.handoff.leftOut) output.write(`  Not in it: ${item.path} (${item.reason})\n`);
        for (const check of loaded.checks) output.write(`  Check ${check.verdict !== "pass" ? "FAILED" : check.notCovered ? `passed for part of the change (not covered: ${check.notCovered})` : "passed"}: ${check.commands.join(" && ")}${check.status === "stale" ? ` — stale: ${check.reason}` : " — recorded on these exact files"}\n`);
        if (loaded.review.length) output.write(`  Look at these before you start an agent or install; they change what runs on its own: ${loaded.review.join(", ")}\n`);
        output.write("  The next agent session here is told about it.\n");
      }
      if (readline) readline.close();
      return;
    }

    if (subAction === "get" && packetFile && !(existsSync(packetFile) && statSync(packetFile).isDirectory())) {
      const packet = await portable.readPortableHandoff(path.resolve(options.root, packetFile));
      if ("version1" in packet) {
        output.write(`${JSON.stringify(packet.version1, null, 2)}\n`);
      } else {
        const checks = await portable.checkStatuses(options.root, packet.checks, packetFile);
        output.write(options.json ? `${JSON.stringify({ ...packet, checks }, null, 2)}\n` : portable.renderHandoffMarkdown(packet, checks));
      }
      if (readline) readline.close();
      return;
    }

    if (subAction === "create" && (options.out || options.markdown)) {
      const packet = await portable.createPortableHandoff(options.root, { note: options.note, intent: options.intent, files: options.files, out: options.out, withoutRequest: options.withoutRequest, force: options.force });
      if (!options.out) output.write(portable.renderHandoffMarkdown(packet));
      else {
        const markdownFile = options.markdown || /\.md$/i.test(options.out);
        const written = await portable.writePortableHandoff(options.root, packet, markdownFile && !/\.md$/i.test(options.out) ? `${options.out}.md` : options.out);
        if (options.json) output.write(`${JSON.stringify({ id: packet.id, path: written, files: packet.changes.files, leftOut: packet.leftOut, checks: packet.checks.length }, null, 2)}\n`);
        else {
          output.write(`Wrote ${written}\n  Starts from ${packet.base.commit.slice(0, 7)}${packet.base.branch ? ` on ${packet.base.branch}` : ""}; ${packet.changes.files.length} uncommitted file(s)${markdownFile ? " named" : " packed"}, ${packet.checks.length} recorded check(s).\n`);
          for (const item of packet.leftOut) output.write(`  Left out: ${item.path} (${item.reason})\n`);
          if (!markdownFile) {
            if (packet.request?.length || packet.answers?.length) output.write(`  It quotes what you wrote in the session (${packet.request?.length ?? 0} message(s), ${packet.answers?.length ?? 0} answer(s)); read it before you share it, or use --no-request.\n`);
            output.write(`  In another clone: graphward handoff load ${path.basename(written)}\n`);
          }
        }
      }
      if (readline) readline.close();
      return;
    }

    if (subAction === "list") {
      const flights = await listActiveFlights(options.root);
      if (options.json) {
        output.write(`${JSON.stringify(flights, null, 2)}\n`);
      } else {
        output.write(`Active flights (${flights.length}):\n`);
        for (const f of flights) {
          output.write(`  [${f.id}] ${f.intent} (declared: ${f.declaredFiles.join(", ") || "none"})\n`);
        }
        if (flights.length === 0) output.write("  No active flights.\n");
      }
      if (readline) readline.close();
      return;
    }

    if (subAction === "get") {
      const packet = await getSessionHandoff(packetFile ? path.resolve(options.root, packetFile) : options.root, options.id);
      if (options.json) {
        output.write(`${JSON.stringify(packet, null, 2)}\n`);
      } else if (!packet) {
        output.write("No session handoff found.\n");
      } else {
        output.write(`Session Handoff: ${packet.sessionId} (${packet.createdAt})\n`);
        if (packet.targetIde) output.write(`  Target IDE: ${packet.targetIde}\n`);
        if (packet.note) output.write(`  Note: ${packet.note}\n`);
        output.write(`  Dirty files (${packet.dirtyFiles.length}): ${packet.dirtyFiles.join(", ") || "none"}\n`);
        if (packet.activeFlight) output.write(`  Active flight: ${packet.activeFlight.id} (${packet.activeFlight.intent})\n`);
      }
      if (readline) readline.close();
      return;
    }

    const packet = await createSessionHandoff(options.root, {
      sessionId: options.id,
      sourceIde: options.host,
      targetIde: options.targetIde,
      note: options.note,
      intent: options.intent,
      files: options.files.length > 0 ? options.files : undefined,
    });
    if (options.json) {
      output.write(`${JSON.stringify(packet, null, 2)}\n`);
    } else {
      output.write(`Created session handoff: ${packet.sessionId}\n`);
      output.write(`  Dirty files: ${packet.dirtyFiles.length}\n`);
      output.write(`  Saved to .graphward/flight/session-handoff.json\n`);
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "learn") {
    const { recordLearnedPattern, promoteLearnedPattern, migrateLegacyRegressionPatterns, logUncertaintyEvent, queryProjectMemory } = await import("../learning/index.js");
    const subAction = options.positional || "query";

    if (subAction === "promote") {
      if (!options.id || !options.author || !options.description) throw new Error("learn promote requires --id, --author, and --description rationale.");
      const res = await promoteLearnedPattern(options.root, options.id, { reviewer: options.author, rationale: options.description, promote: true });
      output.write(options.json ? `${JSON.stringify(res, null, 2)}\n` : `Learning proposal ${res.id}: ${res.status} (${res.path})\n`);
      if (readline) readline.close();
      return;
    }

    if (subAction === "migrate-legacy") {
      const res = await migrateLegacyRegressionPatterns(options.root);
      output.write(options.json ? `${JSON.stringify(res, null, 2)}\n` : `Legacy regression migration: ${res.migrated} migrated, ${res.conflicts} conflicts.\n`);
      if (readline) readline.close();
      return;
    }

    if (subAction === "pattern") {
      const type = (options.graphType as any) || "convention";
      const title = options.title || options.positionals[0] || "Learned Pattern";
      const rule = options.rule || options.statement || "Follow project convention.";
      const description = options.description || "Captured from agent learning.";
      const res = await recordLearnedPattern(options.root, {
        type: ["convention", "regression", "constraint"].includes(type) ? type : "convention",
        title,
        rule,
        description,
        targetFiles: options.files.length > 0 ? options.files : undefined,
      });
      if (options.json) {
        output.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        output.write(`Proposed ${type} pattern "${title}" at ${res.path}; incremental-sync must review and promote it.\n`);
      }
      if (readline) readline.close();
      return;
    }

    if (subAction === "uncertainty") {
      const trigger = options.trigger || options.positionals[0] || "Code ambiguity";
      const area = options.area || "general";
      const description = options.description || "Uncertainty encountered during session.";
      const res = await logUncertaintyEvent(options.root, {
        trigger,
        area,
        description,
        severity: (options.failOn as any) || "medium",
      });
      if (options.json) {
        output.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        output.write(`Logged uncertainty event ${res.id}\n`);
      }
      if (readline) readline.close();
      return;
    }

    const res = await queryProjectMemory(options.root, {
      file: options.files?.[0],
      topic: options.topic || options.positionals[0],
    });
    if (options.json) {
      output.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      output.write(`Project Memory Query Results:\n`);
      output.write(`Conventions (${res.conventions.length}):\n${res.conventions.map((c) => `  - ${c}`).join("\n") || "  (none)"}\n`);
      output.write(`Constraints (${res.constraints.length}):\n${res.constraints.map((c) => `  - ${c}`).join("\n") || "  (none)"}\n`);
      output.write(`Regressions (${res.regressions.length}):\n${res.regressions.map((c) => `  - ${c}`).join("\n") || "  (none)"}\n`);
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "prune") {
    const { pruneExpired } = await import("../experiment/ledger.js");
    const result = await pruneExpired(options.root, options.ttlDays);
    if (options.json) {
      output.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      output.write(`Pruned ${result.pruned} expired constraints. ${result.remaining} remaining.\n`);
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "resources") {
    const { ResourceGovernor } = await import("../governor/resource-governor.js");
    const governor = new ResourceGovernor();
    if (options.json) {
      output.write(`${JSON.stringify(governor.getMetrics(), null, 2)}\n`);
    } else {
      output.write(`${governor.formatResourceReport()}\n`);
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "experiment") {
    const { generateExperimentCandidates, loadExperiments, renderExperimentHistory } = await import("../experiment/index.js");
    const subAction = options.positional || options.positionals[0] || "candidates";
    if (subAction === "candidates") {
      const candidates = await generateExperimentCandidates(options.root, { focusFile: options.files[0] });
      if (options.json) {
        output.write(`${JSON.stringify(candidates, null, 2)}\n`);
      } else {
        output.write(`Graph-Guided Autoresearch Candidates (${candidates.length}):\n\n`);
        for (const c of candidates) {
          output.write(`• [Score: ${c.score}] ${c.targetFile}${c.symbol ? `:${c.symbol}` : ""}\n`);
          output.write(`  Category: ${c.category} | Direct dependents: ${c.directDependents}\n`);
          output.write(`  Rationale: ${c.rationale}\n`);
          output.write(`  Hypothesis: ${c.suggestedHypothesis}\n\n`);
        }
      }
    } else if (subAction === "history") {
      const history = await loadExperiments(options.root, { targetFile: options.files[0] });
      if (options.json) {
        output.write(`${JSON.stringify(history, null, 2)}\n`);
      } else {
        output.write(`${renderExperimentHistory(history)}\n`);
      }
    } else {
      output.write(`Unknown experiment action "${subAction}". Expected "candidates" or "history".\n`);
      process.exitCode = 1;
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "aidlc") {
    const { checkPhaseGate, assessPromptClarity, loadAidlcState, saveAidlcState } = await import("../aidlc/index.js");
    const subAction = options.positional || options.positionals[0] || "gate";
    if (subAction === "confirm-task" || subAction === "accept-reduced-context") {
      if (!options.id || !options.unit) throw new Error("Use --id <taskId> --host <host> --unit <native-session-id> for interactive operator confirmation.");
      const { confirmTaskInteractively } = await import("../aidlc/task-contract.js");
      const receipt = await confirmTaskInteractively(options.root, options.id, { host: options.host, sessionId: options.unit }, subAction === "accept-reduced-context");
      output.write(JSON.stringify({ taskId: receipt.taskId, confirmationAssurance: receipt.confirmation?.assurance, degradedDecision: receipt.degradedDecision }) + "\n");
    } else if (subAction === "prepare-task") {
      const { prepareTaskContext } = await import("../context/preparation.js");
      const { bindTaskContext } = await import("../aidlc/task-contract.js");
      const receipt = await prepareTaskContext(options.root, { retry: options.force, onProgress: message => process.stderr.write(message + "\n") });
      const bound = options.id ? await bindTaskContext(options.root, options.id) : undefined;
      // The full context pack is retrievable with `gw context`; printing it here produced 100K+ of output.
      const context = bound ? { taskId: bound.task.taskId, revision: bound.task.revision, risk: bound.context.risk, overallConfidence: bound.context.overallConfidence, stopReason: bound.context.stopReason, requiresDecision: bound.context.requiresDecision === true, unknowns: bound.context.unknowns, tokenAllocation: bound.context.tokenAllocation } : undefined;
      output.write(JSON.stringify({ receipt, context }, null, 2) + "\n");
      if (["blocked", "cancelled"].includes(receipt.status)) process.exitCode = 1;
    } else if (subAction === "gate") {
      const validPhases = ["discovery", "inception", "construction", "operations"];
      const targetPhase = (options.positionals.find((p) => validPhases.includes(p)) || "inception") as any;
      const result = await checkPhaseGate(options.root, targetPhase, options.id);
      if (options.json) {
        output.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        output.write(`AI-DLC Gate: ${result.phase.toUpperCase()} [${result.status.toUpperCase()}] (Score: ${result.score}/100)\n\n`);
        if (result.missingPrerequisites.length > 0) {
          output.write("Missing Prerequisites:\n");
          for (const m of result.missingPrerequisites) output.write(`  ✗ ${m}\n`);
        }
        if (result.blockingQuestions.length > 0) {
          output.write("Blocking Questions:\n");
          for (const q of result.blockingQuestions) output.write(`  ⚠ ${q}\n`);
        }
        if (result.recommendations.length > 0) {
          output.write("\nRecommendations:\n");
          for (const r of result.recommendations) output.write(`  • ${r}\n`);
        }
      }
      if (options.strict && result.status === "blocked") process.exitCode = 1;
    } else if (subAction === "clarify") {
      const promptText = options.positionals.join(" ").trim();
      const { loadGwConfig } = await import("../config/index.js");
      const config = await loadGwConfig(options.root);
      const { shouldClarify } = await import("../aidlc/clarification.js");
      const { queryProjectMemory } = await import("../learning/index.js");
      const { readFile } = await import("node:fs/promises");
      let graph: any = { nodes: [], edges: [], schemaVersion: "1.0", graphType: "dependency", generatedAt: new Date().toISOString(), scope: "project", unknowns: [] };
      try {
        const graphData = await readFile(path.join(options.root, ".graphward", "graph", "dependency-graph.json"), "utf8");
        graph = JSON.parse(graphData);
      } catch {}
      const memory = await queryProjectMemory(options.root, {});
      
      const { mustClarify, promptAssessment: result, graphAssessment } = shouldClarify(promptText, options.files || [], graph, memory, config);
      if (options.json) {
        output.write(`${JSON.stringify({ mustClarify, promptAssessment: result, graphAssessment }, null, 2)}\n`);
      } else {
        output.write(`Prompt Clarity: ${result.clarityScore}/100 [${mustClarify ? "NEEDS CLARIFICATION" : "CLEAR"}]\n\n`);
        if (result.ambiguities.length > 0) {
          output.write("Detected Ambiguities:\n");
          for (const a of result.ambiguities) {
            output.write(`  • [${a.category}] ${a.description}\n`);
            output.write(`    Why it matters: ${a.whyItMatters}\n`);
          }
        }
        if (graphAssessment.mustClarify) {
          output.write("Graph Topology Issues:\n");
          for (const r of graphAssessment.reasons) {
            output.write(`  • [${r.rule}] ${r.detail}\n`);
          }
        }
        if (result.questions.length > 0) {
          output.write("\nClarification Questions (Socratic Gauntlet):\n");
          for (const q of result.questions) {
            output.write(`  ${q.id}: ${q.question}\n`);
            for (const o of q.options) {
              output.write(`     [${o.id}] ${o.text}${o.tradeoff ? ` (Tradeoff: ${o.tradeoff})` : ""}\n`);
            }
            output.write("\n");
          }
        }
      }
    } else if (subAction === "state") {
      const state = await loadAidlcState(options.root);
      if (options.json) {
        output.write(`${JSON.stringify(state, null, 2)}\n`);
      } else {
        output.write(`AI-DLC Position:\n`);
        output.write(`  Phase:             ${state.position.phase}\n`);
        output.write(`  Stage:             ${state.position.stage}\n`);
        if (state.position.activeWorkflow) output.write(`  Active Workflow:   ${state.position.activeWorkflow}\n`);
        if (state.position.activeHat) output.write(`  Active Hat:        ${state.position.activeHat}\n`);
        if (state.position.activeUnit) output.write(`  Active Unit:       ${state.position.activeUnit}\n`);
        output.write(`  Breadcrumb:        ${state.breadcrumb}\n`);
        output.write(`  Source of truth:   .graphward/aidlc/aidlc-state.json\n`);
        output.write(`  Markdown mirror:   .graphward/aidlc/aidlc-state.md\n`);
      }
    } else {
      output.write(`Unknown aidlc action "${subAction}". Expected "gate", "clarify", or "state".\n`);
      process.exitCode = 1;
    }
    if (readline) readline.close();
    return;
  }

  if (options.command === "evidence-record") {
    const { recordEvidenceHashes } = await import("../evidence/index.js");
    const snapshot = await recordEvidenceHashes(options.root);
    output.write(`Recorded ${snapshot.hashes.length} evidence hash(es) to .graphward/knowledge-base/.evidence-hashes.json\n`);
    if (readline) readline.close();
    return;
  }

  if (options.command === "evidence-check") {
    const { checkEvidenceHashes, renderEvidenceReport } = await import("../evidence/index.js");
    const report = await checkEvidenceHashes(options.root);
    if (options.json) {
      output.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      output.write(renderEvidenceReport(report));
    }
    if (options.strict && report.stale > 0) process.exitCode = 1;
    if (readline) readline.close();
    return;
  }

  if (options.command === "mcp") {
    const { startMcpServer } = await import("../mcp/index.js");
    if (readline) readline.close();
    await startMcpServer(options.root);
    return;
  }

  if (options.command === "doctor") {
    const actions = await doctor(options.root, undefined, options.strict);
    if (options.json) {
      output.write(`${JSON.stringify(actions, null, 2)}\n`);
    } else {
      printActions(actions);
    }
    process.exitCode = actions.some((action) => action.status === "error") ? 1 : 0;
    if (readline) readline.close();
    return;
  }
  if (options.command === "visualize") {
    const html = await generateDashboardHTML(options.root);
    const outDir = path.join(options.root, ".graphward");
    const outPath = path.join(outDir, "dashboard.html");
    await mkdir(outDir, { recursive: true });
    await writeFile(outPath, html, "utf8");
    output.write(`Dashboard generated: ${outPath}\n`);
    if (options.openBrowser) {
      const { runProcess } = await import("../process/index.js");
      const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
      await runProcess({ command, args: [outPath], timeoutMs: 15_000 });
    }
    if (readline) readline.close();
    return;
  }
  if (options.command === "uninstall") {
    const result = await uninstall(options.root, { dryRun: options.dryRun, force: options.force, packageVersion: version });
    printResult("Uninstall complete", result, options.dryRun);
    process.exitCode = result.conflicts > 0 ? 1 : 0;
    if (readline) readline.close();
    return;
  }
  if (options.command === "update") {
    const { migrateGwConfig, GATE_REMOVED_NOTE } = await import("../config/index.js");
    let ides: IdeId[] | undefined = options.ides.length > 0 ? options.ides : undefined;
    if (!ides && readline && !options.yes) {
      ides = await selectIdes(options, readline);
    }
    if (!options.dryRun) {
      const migration = await migrateGwConfig(options.root);
      if (migration.changed) output.write(`Configuration migrated to schema ${migration.config.schemaVersion}.\n`);
      if (migration.gateRemoved) output.write(`${GATE_REMOVED_NOTE}\n`);
    }
    const result = ides && ides.length > 0
      ? await install(options.root, ides, { dryRun: options.dryRun, force: options.force, packageVersion: version, promptOverwrite })
      : await update(options.root, { dryRun: options.dryRun, force: options.force, packageVersion: version, promptOverwrite });
    printResult("Update complete", result, options.dryRun);
    if (!options.dryRun && !existsSync(path.join(options.root, ".graphward/graph/dependency-graph.json"))) {
      // The graph is not committed: a clone or worktree has none until it is built here.
      const { buildGraph } = await import("../graph/index.js");
      const graph = await buildGraph(options.root);
      output.write(`Code graph built: ${graph.fileCount} files.\n`);
    }
    process.exitCode = result.conflicts > 0 ? 1 : 0;
    if (readline) readline.close();
    return;
  }

  if (options.command === "sync") {
    const { syncEngineeringKnowledge } = await import("../orchestrators/change.js");
    const result = await syncEngineeringKnowledge(options.root, options.files.length > 0 ? options.files : undefined);
    if (options.json) {
      output.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const scope = result.changedFiles.length > 0 ? result.changedFiles.join(", ") : "the working tree";
      output.write(`Synchronized GraphWard evidence for ${scope}.\n`);
      output.write(`  Graph: ${result.graph.nodeCount} nodes, ${result.graph.edgeCount} edges (${result.graph.fileCount} files)\n`);
      output.write(`  Claims: ${result.claims.verified}/${result.claims.total} verified\n`);
      output.write(`  Providers: ${result.providers.policy}${result.providers.degraded ? " with native fallback" : ""}\n`);
      if (result.requiresModelKnowledgeSync) {
        output.write("  Canonical prose needs evidence-aware model synchronization; no prose was rewritten by this command.\n");
      } else {
        output.write("  Canonical prose is still current; no model synchronization is required.\n");
      }
    }
    const badClaims = result.claims.refuted + result.claims.stale + result.claims.missing;
    process.exitCode = !result.providers.ok || badClaims > 0 || result.knowledge.drift > 0 || result.evidence.stale > 0 ? 1 : 0;
    if (readline) readline.close();
    return;
  }
  const ides = await selectIdes(options, readline);
  if (options.command === "create") {
    await mkdir(options.root, { recursive: true });
    const result = await install(options.root, ides, {
      dryRun: options.dryRun,
      force: options.force,
      packageVersion: version,
      promptOverwrite,
    });
    printResult(`Created project with ${ides.join(", ")}`, result, options.dryRun);
    if (!options.dryRun && result.conflicts === 0) {
      output.write("Project scaffolded. Open your AI IDE and run /create-project to complete setup.\n");
    }
    process.exitCode = result.conflicts > 0 ? 1 : 0;
    if (readline) readline.close();
    return;
  }
  const result = await install(options.root, ides, {
    dryRun: options.dryRun,
    force: options.force,
    packageVersion: version,
    promptOverwrite,
  });
  printResult(`Installed ${ides.join(", ")}`, result, options.dryRun);
  if (!options.dryRun && result.conflicts === 0) {
    if (ides.includes("claude-code")) {
      output.write("Claude Code: restart it if it is already open so it loads the new .claude/ commands, then type /graphward. Accept the folder-trust prompt — trust is what enables GraphWard's hooks and MCP server approval.\n");
    } else {
      output.write("Open your selected AI IDE and invoke the installed initialization workflow.\n");
    }
    if (ides.includes("cline")) output.write(`${(await import("../adapters/cline-setup.js")).clineSetupStep(options.root).join("\n")}\n`);
  }
  process.exitCode = result.conflicts > 0 ? 1 : 0;
  if (readline) readline.close();
}
