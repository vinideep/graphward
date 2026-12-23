#!/usr/bin/env node
// node summarize-tickets.mjs haiku=<scratch> sonnet=<scratch> opus=<scratch>
// Short-ticket runs (../spec-2026-12/run.mjs with scenarios.mjs): share of hidden checks passed.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// TICKETS=independent.mjs for the tickets written by others.
const { SCENARIOS } = await import(process.env.TICKETS ? pathToFileURL(path.resolve(import.meta.dirname, process.env.TICKETS)).href : "./scenarios.mjs");

const NAMES = { "baseline plain": "plain", "baseline ask": "plain, told to ask", "graphward plain": "+ GraphWard" };
const cells = new Map();
let invalid = 0;
for (const item of process.argv.slice(2)) {
  const [label, dir] = [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)];
  const folder = path.join(dir, "results");
  if (!existsSync(folder)) continue;
  for (const name of readdirSync(folder).filter((file) => file.endsWith(".json"))) {
    const run = JSON.parse(readFileSync(path.join(folder, name), "utf8"));
    if (run.apiError) { invalid++; continue; }
    const cell = `${label} ${NAMES[`${run.arm} ${run.promptMode}`] ?? run.arm}`;
    cells.set(cell, [...(cells.get(cell) ?? []), run]);
  }
}
const mean = (list) => list.reduce((total, value) => total + value, 0) / list.length;
const average = (runs, value) => mean(Object.keys(SCENARIOS).map((id) => runs.filter((run) => run.scenario === id)).filter((group) => group.length).map((group) => mean(group.map(value))));
const names = [...cells.keys()].sort();
console.log(`${"".padEnd(28)}runs  checks  solved  asked  rules drawn out  cost    minutes`);
for (const name of names) {
  const runs = cells.get(name);
  console.log(`${name.padEnd(28)}${String(runs.length).padEnd(6)}${(100 * average(runs, (run) => run.grade.score)).toFixed(0).padStart(4)}%   ${`${runs.filter((run) => run.grade.pass).length}/${runs.length}`.padEnd(8)}${average(runs, (run) => run.questionsAsked).toFixed(1).padEnd(7)}${`${(100 * average(runs, (run) => run.elicitedUserShare)).toFixed(0)}%`.padEnd(17)}$${average(runs, (run) => run.costUsd).toFixed(3)}  ${average(runs, (run) => run.wallMs / 60000).toFixed(1)}`);
}
console.log(`\n${"".padEnd(20)}${names.map((name) => name.padEnd(26)).join("")}`);
for (const id of Object.keys(SCENARIOS)) console.log(`${id.padEnd(20)}${names.map((name) => cells.get(name).filter((run) => run.scenario === id).map((run) => run.grade.score.toFixed(2)).join(" ").padEnd(26)).join("")}`);
if (invalid) console.log(`\nleft out: ${invalid} run(s) cut short by an API error`);
