#!/usr/bin/env node
// Usage: node summarize.mjs <scratch>   (reads <scratch>/results/*.json)
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const dir = path.join(process.argv[2] || ".", "results");
const all = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")));
// Runs the API cut short (usage or rate limit) measure nothing; leave them out and say so.
const invalid = all.filter((r) => r.apiError);
const runs = all.filter((r) => !r.apiError);
if (invalid.length) console.log(`left out ${invalid.length} run(s) cut short by an API error: ${invalid.map((r) => `${r.id} (${r.apiError})`).join(", ")}\n`);
// An "ask" run (SPEC_PROMPT=ask) is its own arm: plain Claude Code told to ask first.
for (const r of runs) if (r.promptMode && r.promptMode !== "plain") r.arm = `${r.arm}+${r.promptMode}`;
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const fmt = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "-");
const groups = new Map();
for (const r of runs) {
  const key = `${r.scenario}\t${r.arm}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(r);
}
console.log(["scenario", "arm", "n", "tests passed", "elicited (user reqs)", "questions", "code-answerable asked", "user turns", "cost $", "tokens out", "minutes"].join(" | "));
for (const [key, rs] of [...groups].sort()) {
  const [scenario, arm] = key.split("\t");
  const costs = rs.map((r) => r.costUsd).filter((c) => typeof c === "number");
  console.log([scenario, arm, rs.length,
    fmt(mean(rs.map((r) => r.grade.score))), fmt(mean(rs.map((r) => r.elicitedUserShare))),
    fmt(mean(rs.map((r) => r.questionsAsked)), 1), fmt(mean(rs.map((r) => r.codeAnswerableAsked)), 1),
    fmt(mean(rs.map((r) => r.userTurns)), 1), fmt(mean(costs)), fmt(mean(rs.map((r) => r.usage?.output_tokens ?? NaN)), 0),
    fmt(mean(rs.map((r) => r.wallMs / 60000)), 1)].join(" | "));
}
const arms = [...new Set(runs.map((r) => r.arm))].sort();
console.log("\nall scenarios:");
for (const arm of arms) {
  const rs = runs.filter((r) => r.arm === arm);
  console.log(`${arm}: n=${rs.length} tests ${fmt(mean(rs.map((r) => r.grade.score)))}, elicited ${fmt(mean(rs.map((r) => r.elicitedUserShare)))}, questions ${fmt(mean(rs.map((r) => r.questionsAsked)), 1)}, code-answerable ${fmt(mean(rs.map((r) => r.codeAnswerableAsked)), 1)}, cost $${fmt(mean(rs.map((r) => r.costUsd).filter((c) => typeof c === "number")))}`);
}
