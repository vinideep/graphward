// Tickets written by separate Claude sessions that knew nothing of GraphWard or of the other tickets
// (independent/PROMPT.md is what they were given). Same project, same runner, same simulated user:
//   SPEC_SCENARIOS_FILE=benchmark/hard-2026-12/independent.mjs node benchmark/spec-2026-12/run.mjs one …
//   node benchmark/hard-2026-12/independent.mjs      checks the graders, no model
//
// Fixed on 2026-12-23, before any ticket was read or run:
// - A task is used when its reference passes every check, the untouched project fails at least half of
//   the hidden tests, and every wrong solution fails at least one. Otherwise it is left out, and said so.
// - GraphWard is frozen before the runs. No ticket or test is changed for a score; a test that demands
//   something neither ticket, rules, docs nor code settle is removed before the runs only.
// - "Opus level" holds for a smaller model with GraphWard when its mean share of checks is at least
//   plain Opus's and no more than 5 points below that of Opus told to ask.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gradeDir, PROJECT } from "./tasks.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "independent");
const ids = existsSync(ROOT) ? readdirSync(ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : [];
const read = (id, name) => readFileSync(path.join(ROOT, id, name), "utf8").trim();
const grade = (id, dir) => gradeDir(id, dir, path.join(ROOT, id, "hidden.test.js"));

export const SCENARIOS = Object.fromEntries(ids.map((id) => [id, {
  prompt: read(id, "ticket.md"), persona: read(id, "persona.txt"), codeFacts: JSON.parse(read(id, "facts.json")),
  requirements: JSON.parse(read(id, "rules.json")).map((text, index) => ({ id: `REQ-${index + 1}`, source: "user", text })),
  grade: (dir) => grade(id, dir),
}]));

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let bad = 0;
  for (const id of ids) {
    // A wrong solution goes on top of the reference: one author saved only the file that differs from it.
    const attempt = (...overlays) => { const dir = mkdtempSync(path.join(tmpdir(), "gw-independent-")); try { cpSync(PROJECT, dir, { recursive: true }); for (const overlay of overlays) cpSync(overlay, dir, { recursive: true }); return grade(id, dir); } finally { rmSync(dir, { recursive: true, force: true }); } };
    const say = (ok, name, result) => { if (!ok) bad++; console.log(`${ok ? "ok " : "BAD"} ${id.padEnd(26)}${name.padEnd(30)}${result.score.toFixed(2)}  ${result.failed.length ? `fails ${result.failed.length}` : ""}`); };
    const reference = attempt(path.join(ROOT, id, "reference")); say(reference.pass, "reference", reference);
    const start = attempt(); say(start.failed.length >= (start.passed.length + start.failed.length) / 2, "untouched project", start);
    for (const name of readdirSync(path.join(ROOT, id, "mutants"))) { const result = attempt(path.join(ROOT, id, "reference"), path.join(ROOT, id, "mutants", name)); say(!result.pass, `wrong: ${name}`, result); }
  }
  console.log(bad ? `${bad} problem(s)` : `${ids.length} tasks, graders are sound`);
  process.exitCode = bad ? 1 : 0;
}
