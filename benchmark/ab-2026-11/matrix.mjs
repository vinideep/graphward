#!/usr/bin/env node
// node matrix.mjs <scratch> [concurrency] — runs every task × arm × rep not already in results/.
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TASKS } from "./tasks.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const [scratch, conc = "4"] = process.argv.slice(2);
const ARMS = (process.env.AB_ARMS || "baseline,graphward,graphward-nohooks").split(",");
const REPS = Number(process.env.AB_REPS || 2);
const jobs = [];
const TASK_IDS = process.env.AB_TASKS ? process.env.AB_TASKS.split(",") : Object.keys(TASKS);
for (let rep = 1; rep <= REPS; rep++) for (const task of TASK_IDS) for (const arm of ARMS) {
  if (!existsSync(path.join(scratch, "results", `${task}__${arm}__r${rep}.json`))) jobs.push([arm, task, String(rep)]);
}
console.log(`${jobs.length} jobs`);
const worker = async () => {
  while (jobs.length) {
    const [arm, task, rep] = jobs.shift();
    await new Promise((res) => {
      const c = spawn(process.execPath, [path.join(here, "run.mjs"), "one", scratch, arm, task, rep], { stdio: ["ignore", "pipe", "pipe"] });
      let out = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
      c.on("close", (code) => { console.log(code === 0 ? out.trim().split("\n").pop() : `FAIL ${arm} ${task} ${rep}: ${out.slice(-300)}`); res(); });
    });
  }
};
await Promise.all(Array.from({ length: Number(conc) }, worker));
console.log("done");
