#!/usr/bin/env node
// node selfcheck.mjs — no model: the graders must accept each reference solution, give the
// untouched project little, and reject each plausible wrong solution in mutants.mjs.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TASKS, PROJECT, gradeDir } from "./tasks.mjs";
import { MUTANTS } from "./mutants.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const solved = (id, dir) => { cpSync(PROJECT, dir, { recursive: true }); const reference = path.join(here, "reference", id); if (existsSync(reference)) cpSync(reference, dir, { recursive: true }); };
if (process.argv[2] === "one") {
  const [id, index] = process.argv.slice(3);
  const dir = mkdtempSync(path.join(tmpdir(), "hard-"));
  try {
    if (index === "start") { cpSync(PROJECT, dir, { recursive: true }); TASKS[id].setup(dir); }
    else solved(id, dir);
    if (/^\d+$/.test(index)) {
      const [, file, from, to] = MUTANTS[id][index];
      const source = readFileSync(path.join(dir, file), "utf8");
      if (source.split(from).length !== 2) throw new Error(`mutant ${id} ${index}: the text occurs ${source.split(from).length - 1} times in ${file}`);
      writeFileSync(path.join(dir, file), source.replace(from, () => to));
    }
    console.log(JSON.stringify(gradeDir(id, dir)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
} else {
  const jobs = Object.keys(TASKS).flatMap((id) => ["reference", "start", ...(MUTANTS[id] ?? []).keys()].map((index) => ({ id, index: String(index) })));
  const results = [];
  const queue = [...jobs];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let job; (job = queue.shift());) await new Promise((resolve) => {
      let out = ""; const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "one", job.id, job.index], { stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", (data) => { out += data; }); child.stderr.on("data", (data) => { out += data; });
      child.on("close", () => { let grade; try { grade = JSON.parse(out); } catch { grade = { pass: false, score: 0, detail: `ERROR ${out.slice(0, 300)}`, broken: true }; } results.push({ ...job, grade }); resolve(); });
    });
  }));
  let wrong = 0;
  for (const { id, index } of jobs) {
    const { grade } = results.find((item) => item.id === id && item.index === index);
    const good = !grade.broken && (index === "reference") === grade.pass;
    if (!good) wrong++;
    const label = index === "reference" || index === "start" ? index : `wrong: ${MUTANTS[id][index][0]}`;
    console.log(`${good ? "ok " : "BAD"} ${id.padEnd(18)} ${String(grade.score).padEnd(6)} ${label.padEnd(62)} ${index === "reference" ? "" : grade.detail.slice(0, 150)}`);
  }
  console.log(wrong ? `${wrong} problem(s)` : "graders are sound");
  process.exitCode = wrong ? 1 : 0;
}
