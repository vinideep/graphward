/**
 * Which MCP tools the server advertises. Hosts that load every schema up front (Cursor, Codex,
 * Gemini CLI, ...) pay for each listed tool on every request, so the default lists only the tools
 * the installed workflows and hooks actually route agents to. Every tool stays callable: a client
 * or skill that calls an unlisted tool by name still gets it.
 *
 * Opt back into the full list with `"mcp": { "tools": "all" }` in .graphward/gw.config.json or
 * GRAPHWARD_MCP_TOOLS=all.
 */
export const CORE_MCP_TOOLS: readonly string[] = [
  // Task gate: required before edits.
  "propose_task_contract",
  "prepare_task_context",
  "get_task_readiness",
  // Context, impact and validation.
  "get_engineering_context",
  "analyze_change_impact",
  "validate_change",
  "sync_engineering_knowledge",
  "find_symbol",
  "who_calls",
  "provider_status",
  // AI-DLC state and clarification, used by the installed workflows.
  "assess_prompt_clarity",
  "check_aidlc_gate",
  "freeze_clarified_requirements",
  "get_aidlc_state",
  "update_aidlc_state",
];

export type McpToolProfile = "core" | "all";

export function mcpToolProfile(config: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv = process.env): McpToolProfile {
  const fromEnv = env.GRAPHWARD_MCP_TOOLS?.trim().toLowerCase();
  if (fromEnv === "all" || fromEnv === "core") return fromEnv;
  const mcp = config?.mcp as { tools?: unknown } | undefined;
  return mcp?.tools === "all" ? "all" : "core";
}

export function advertisedTools<T extends { name: string }>(tools: T[], profile: McpToolProfile): T[] {
  if (profile === "all") return tools;
  const core = new Set(CORE_MCP_TOOLS);
  return tools.filter(tool => core.has(tool.name));
}
