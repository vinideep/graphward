#!/usr/bin/env node
// node summarize.mjs <scratch> [outJson] — aggregates results/*.json into tables.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [scratch, outJson] = process.argv.slice(2);
const dir = path.join(scratch, "results");
const KNOWN = ["baseline", "graphward", "graphward-nohooks", "graphward-nopack"];
// Known arms first, then any competitor arms (cmp-<name>) found in the results.
const recs = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")));
const ARMS = [...KNOWN, ...[...new Set(recs.map((r) => r.arm))].filter((a) => !KNOWN.includes(a)).sort()];
const tokens = (u) => (u ? (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0) : 0);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const tasks = [...new Set(recs.map((r) => r.task))].sort();

const row = (rs) => ({
  n: rs.length,
  passRate: mean(rs.map((r) => (r.grade?.pass ? 1 : 0))),
  score: mean(rs.map((r) => r.grade?.score || 0)),
  prompts: mean(rs.map((r) => r.prompts || 1)),
  turns: mean(rs.map((r) => r.numTurns || 0)),
  tools: mean(rs.map((r) => r.toolCalls || 0)),
  mcp: mean(rs.map((r) => r.mcpCalls || 0)),
  hookBlocks: mean(rs.map((r) => r.hookBlocks || 0)),
  // Runs cut off by the timeout have no final cost; average the cost over the runs that have one.
  costUsd: mean(rs.filter((r) => typeof r.costUsd === "number").map((r) => r.costUsd)),
  wallSec: mean(rs.map((r) => (r.wallMs || 0) / 1000)),
  ktokens: mean(rs.map((r) => tokens(r.usage) / 1000)),
  outTokens: mean(rs.map((r) => r.usage?.output_tokens || 0)),
});
const f = (x, d = 2) => Number(x).toFixed(d);
const lines = [];
lines.push("| Task | Arm | n | Pass | Score | Prompts | Turns | Tool calls | MCP calls | Hook blocks | Cost $ | Wall s | Total ktok | Output tok |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
const summary = {};
for (const t of tasks) for (const a of ARMS) {
  const rs = recs.filter((r) => r.task === t && r.arm === a);
  if (!rs.length) continue;
  const s = row(rs); (summary[t] ||= {})[a] = s;
  lines.push(`| ${t} | ${a} | ${s.n} | ${f(s.passRate * 100, 0)}% | ${f(s.score)} | ${f(s.prompts, 1)} | ${f(s.turns, 1)} | ${f(s.tools, 1)} | ${f(s.mcp, 1)} | ${f(s.hookBlocks, 1)} | ${f(s.costUsd, 3)} | ${f(s.wallSec, 0)} | ${f(s.ktokens, 0)} | ${f(s.outTokens, 0)} |`);
}
lines.push("", "| Arm (all tasks) | n | Pass | Score | Turns | Tool calls | MCP calls | Hook blocks | Cost $ | Wall s | Total ktok |", "|---|---|---|---|---|---|---|---|---|---|---|");
for (const a of ARMS) {
  const rs = recs.filter((r) => r.arm === a); if (!rs.length) continue;
  const s = row(rs); (summary._all ||= {})[a] = s;
  lines.push(`| ${a} | ${s.n} | ${f(s.passRate * 100, 0)}% | ${f(s.score)} | ${f(s.turns, 1)} | ${f(s.tools, 1)} | ${f(s.mcp, 1)} | ${f(s.hookBlocks, 1)} | ${f(s.costUsd, 3)} | ${f(s.wallSec, 0)} | ${f(s.ktokens, 0)} |`);
}
lines.push("", "Per-run:", "", "| Run | Pass | Score | Turns | Tools | MCP tools used | Hook blocks | Cost $ | Subtype |", "|---|---|---|---|---|---|---|---|---|");
for (const r of recs.sort((x, y) => x.id.localeCompare(y.id))) {
  const mcpNames = Object.keys(r.toolCounts || {}).filter((n) => n.startsWith("mcp__")).map((n) => n.replace(/^mcp__graphward__/, "")).join(", ");
  lines.push(`| ${r.id} | ${r.grade?.pass ? "✅" : "❌"} | ${r.grade?.score} | ${r.numTurns} | ${r.toolCalls} | ${mcpNames || "—"} | ${r.hookBlocks} | ${f(r.costUsd || 0, 3)} | ${r.subtype} |`);
}
const cutOff = recs.filter((r) => r.incomplete).map((r) => r.id);
if (cutOff.length) lines.push("", `Cut off by the timeout (turns and tokens counted up to the cut-off; cost not known, left out of the cost mean): ${cutOff.join(", ")}`);
console.log(lines.join("\n"));
if (outJson) writeFileSync(outJson, JSON.stringify({ summary, runs: recs.map(({ finalTextTail, stderrTail, ...r }) => r) }, null, 2));
