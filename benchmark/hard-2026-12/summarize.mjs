#!/usr/bin/env node
// node summarize.mjs <label=scratch> ... — for example haiku=/tmp/h1-haiku sonnet=... opus=...
// The last label is the bar: its plain runs are what the smaller models are compared with.
//
// Rule, written before the first comparison: a smaller model with GraphWard "matches" the bar when it
// solves at least as many runs completely as the bar's plain runs, or misses by no more than one
// run in twenty, AND its plain runs were worse than that. If the plain runs already match, the
// tasks show no gap and prove nothing about GraphWard.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { TASKS } from "./tasks.mjs";

const scratches = process.argv.slice(2).map((item) => { const at = item.indexOf("="); return { label: item.slice(0, at), dir: item.slice(at + 1) }; });
const ARMS = ["baseline", "graphward"];
const median = (list) => { const sorted = [...list].sort((a, b) => a - b); const mid = sorted.length >> 1; return !sorted.length ? NaN : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2; };
const tokens = ({ usage: u }) => u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens + u.output_tokens;
const cells = [];
for (const { label, dir } of scratches) for (const arm of ARMS) {
  const folder = path.join(dir, "results");
  const runs = !existsSync(folder) ? [] : readdirSync(folder).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(path.join(folder, name), "utf8"))).filter((run) => run.arm === arm && TASKS[run.task]);
  if (runs.length) cells.push({ name: `${label} ${arm === "baseline" ? "plain" : "+ GraphWard"}`, label, arm, runs });
}
const summary = (runs) => ({ n: runs.length, solved: runs.filter((run) => run.grade.pass).length, checks: runs.reduce((total, run) => total + run.grade.score, 0) / runs.length, tokens: median(runs.map(tokens)), wall: median(runs.map((run) => run.wallMs)) / 1000, cost: runs.reduce((total, run) => total + (run.costUsd || 0), 0) / runs.length });
const show = (runs) => { const s = summary(runs); return `${s.solved}/${s.n} solved | ${(100 * s.checks).toFixed(1)}% checks | ${(s.tokens / 1000).toFixed(0)}k tok | ${s.wall.toFixed(0)} s | $${s.cost.toFixed(3)}`; };
for (const [title, keep] of [["All tasks", () => true], ["Logic", (task) => task.kind === "logic"], ["Cross-file", (task) => task.kind === "cross-file"], ["Tune half", (task) => task.split === "tune"], ["Held-out half", (task) => task.split === "held-out"]]) {
  console.log(`\n${title}`);
  for (const cell of cells) { const runs = cell.runs.filter((run) => keep(TASKS[run.task])); if (runs.length) console.log(`  ${cell.name.padEnd(20)} ${show(runs)}`); }
}
console.log("\nChecks passed per run");
console.log(`  ${"".padEnd(20)}${cells.map((cell) => cell.name.padEnd(22)).join("")}`);
for (const id of Object.keys(TASKS)) console.log(`  ${id.padEnd(20)}${cells.map((cell) => cell.runs.filter((run) => run.task === id).map((run) => run.grade.score.toFixed(2)).join(" ").padEnd(22)).join("")}`);
const bar = cells.find((cell) => cell.label === scratches.at(-1)?.label && cell.arm === "baseline");
if (bar) {
  const rate = (cell) => summary(cell.runs).solved / cell.runs.length;
  console.log(`\nBar: ${bar.name}, ${(100 * rate(bar)).toFixed(0)}% solved`);
  for (const { label } of scratches.slice(0, -1)) {
    const plain = cells.find((cell) => cell.label === label && cell.arm === "baseline"), gw = cells.find((cell) => cell.label === label && cell.arm === "graphward");
    if (!plain) continue;
    const near = (cell) => rate(cell) >= rate(bar) - 0.05;
    console.log(`  ${label}: plain ${(100 * rate(plain)).toFixed(0)}%${gw ? `, with GraphWard ${(100 * rate(gw)).toFixed(0)}%` : ""} -> ${near(plain) ? "no gap to close" : !gw ? "a gap to close" : near(gw) ? "MATCHES the bar" : `closes ${(100 * (rate(gw) - rate(plain)) / (rate(bar) - rate(plain))).toFixed(0)}% of the gap`}`);
  }
}
