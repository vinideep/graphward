import { pluginSkills } from "../adapters/index.js";
import { claudeCodeHookSettings, withHookCommand } from "../hooks/index.js";

const CLI = 'node "${CLAUDE_PLUGIN_ROOT}/dist/cli/index.js"';

const SETUP = `---
name: setup
description: Set up GraphWard in the current project, or refresh it. Use only when the user asks to set up, turn on or update GraphWard.
disable-model-invocation: true
---

Set up GraphWard in this project:

1. In the project's root folder, run \`${CLI} --yes --plugin\`. It takes seconds and downloads nothing. It writes the \`.graphward/\` folder and a short GraphWard block in \`CLAUDE.md\`.
2. Tell the user in one or two sentences what it reported. If it failed, show the error and stop.
3. Ask the user to run \`/reload-plugins\` or restart Claude Code, so that GraphWard's search tools appear.

Do not commit anything unless the user asks.
`;

/** The files that make the npm package a Claude Code plugin. */
export async function pluginFiles(pkg: { version: string; homepage?: string; repository?: { url: string }; license?: string }): Promise<Array<{ path: string; content: string }>> {
  const { hooks } = JSON.parse(withHookCommand(CLI, claudeCodeHookSettings));
  const manifest = {
    name: "graphward",
    version: pkg.version,
    description: "Gives Claude Code a map of your codebase: relevant files with each request, callers and tests before a change, and the affected tests at the end of a turn.",
    author: { name: "GraphWard" },
    homepage: pkg.homepage,
    repository: pkg.repository?.url.replace(/^git\+/, ""),
    license: pkg.license,
    skills: "./plugin/skills/",
    hooks,
    mcpServers: { graphward: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/dist/mcp/cli.js"] } },
  };
  return [
    { path: ".claude-plugin/plugin.json", content: JSON.stringify(manifest, null, 2) + "\n" },
    { path: "plugin/skills/setup/SKILL.md", content: SETUP },
    ...(await pluginSkills(CLI)).map(skill => ({ path: `plugin/skills/${skill.name}/SKILL.md`, content: skill.content })),
  ];
}
