#!/usr/bin/env node
// node matrix.mjs <scratch> [concurrency] — runs every task × arm × rep not already in results/.
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const { TASKS } = await import(process.env.AB_TASKS_FILE ? pathToFileURL(path.resolve(process.env.AB_TASKS_FILE)).href : "./tasks.mjs");
const here = path.dirname(fileURLToPath(import.meta.url));
const [scratch, conc = "4"] = process.argv.slice(2);
// AB_QUICK=1: a few-minute smoke comparison — 4 short tasks, 2 arms, 1 rep.
const QUICK = process.env.AB_QUICK ? { arms: "baseline,graphward", tasks: "t1_impact,t5_explore_coverage,t6_explore_limit,t8_trivial_typo", reps: 1 } : {};
const ARMS = (process.env.AB_ARMS || QUICK.arms || "baseline,graphward,graphward-nohooks").split(",");
const REPS = Number(process.env.AB_REPS || QUICK.reps || 2);
const jobs = [];
const TASK_IDS = (process.env.AB_TASKS || QUICK.tasks)?.split(",") ?? Object.keys(TASKS);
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
      c.on("close", (code) => {
        console.log(code === 0 ? out.trim().split("\n").pop() : `FAIL ${arm} ${task} ${rep}: ${out.slice(-300)}`);
        // Exit 3 = account usage/rate limit: every later job would hit it too.
        if (code === 3) { jobs.length = 0; console.log("STOPPED: usage limit reached; rerun the matrix later to resume."); }
        res();
      });
    });
  }
};
await Promise.all(Array.from({ length: Number(conc) }, worker));
console.log("done");
