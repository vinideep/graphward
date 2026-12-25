import { quoteShellArgument, resolveRuntimeInvocation } from "../runtime/invocation.js";

/**
 * What a Cline user does once: Cline reads MCP servers only from a global file, which GraphWard does
 * not touch. The entry is bound to this project, because Cline does not start servers in it.
 */
export function clineSetupStep(projectRoot: string): string[] {
  const invocation = resolveRuntimeInvocation({ kind: "mcp", projectRoot });
  const command = [invocation.command, ...invocation.args].map(value => quoteShellArgument(value)).join(" ");
  return [
    "Cline keeps its tool connections in one global file, so connect GraphWard once yourself.",
    "In the Cline CLI, run:",
    `cline mcp add graphward --yes -- ${command}`,
    "In the editor extension, open MCP Servers > Configure > Configure MCP Servers and add under \"mcpServers\":",
    `"graphward": ${JSON.stringify({ command: invocation.command, args: invocation.args })}`,
    "The connection points at this project; change its last argument when you work in another one.",
  ];
}
