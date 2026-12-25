#!/usr/bin/env node
import path from "node:path";
import { resolveHookProjectRoot } from "../hooks/project-root.js";
import { pluginServes, runsAsPlugin } from "../plugin/index.js";
import { startMcpServer } from "./index.js";

const plugin = runsAsPlugin();
const root = process.argv[2] ? path.resolve(process.argv[2])
  : plugin ? resolveHookProjectRoot(process.env.CLAUDE_PROJECT_DIR ?? process.cwd()) : process.cwd();
startMcpServer(root, { idle: plugin && !pluginServes("mcp", root) }).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
});
