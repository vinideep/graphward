#!/usr/bin/env node
// node rescore.mjs <scratch> — recomputes turns, tokens and cost in results/*.json from the saved
// *.stream.jsonl with the current metrics.mjs. Grades are left as they are.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runMetrics } from "./metrics.mjs";

const dir = path.join(process.argv[2], "results");
let changed = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const streamFile = path.join(dir, file.replace(/\.json$/, ".stream.jsonl"));
  if (!existsSync(streamFile)) continue;
  const events = readFileSync(streamFile, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  const m = runMetrics(events);
  const record = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
  const next = { ...record, numTurns: m.turns, costUsd: m.cost, durationMs: m.durationMs, usage: m.usage, incomplete: m.incomplete };
  if (JSON.stringify(next) !== JSON.stringify(record)) { writeFileSync(path.join(dir, file), JSON.stringify(next, null, 2)); changed++; }
}
console.log(`rescored ${changed} run(s) in ${dir}`);
