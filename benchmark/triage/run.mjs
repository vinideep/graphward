#!/usr/bin/env node
// Routing check for GraphWard's request triage (TKT-026). Model-free: no tokens, well under a second.
//   node benchmark/triage/run.mjs [--split heldout|tune|all] [--misses] [--json] [--check]
// Needs `npm run build` first (it reads dist/aidlc/triage.js).
//   --split   which half to report in detail (default heldout; the summary always shows both)
//   --misses  list every miss of that split with triage's reason
//   --json    print the full result as JSON instead of tables
//   --check   exit 1 when the held-out half misses an EPIC-004 target or a spec-benchmark prompt regresses
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LANES, acceptable, heldOutHash } from "./lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const splitArg = args.includes("--split") ? args[args.indexOf("--split") + 1] : "heldout";

// EPIC-004 targets, judged on the held-out half only.
const TARGETS = { specRecall: 0.85, fixToSpec: 0.05, questionToEdit: 0.05 };
const EDIT_LANES = new Set(["direct", "spec", "clarify"]);

const corpus = JSON.parse(readFileSync(path.join(HERE, "corpus.json"), "utf8"));
const hash = heldOutHash(corpus.items);
if (hash !== corpus.heldOut.sha256) {
  console.error(`The held-out half changed (sha256 ${hash.slice(0, 12)}… vs frozen ${corpus.heldOut.sha256.slice(0, 12)}…).`);
  console.error("Held-out items are frozen: add new or corrected cases to the tune half instead.");
  process.exit(2);
}

const { triageRequest } = await import(path.join(REPO, "dist/aidlc/triage.js"));
const started = performance.now();
const results = corpus.items.map((item) => {
  const triage = triageRequest(item.prompt, [], corpus.options);
  return { ...item, predicted: triage.lane, reason: triage.reasons.join("; "), ok: acceptable(item).includes(triage.lane) };
});
const elapsedMs = performance.now() - started;

function score(rows) {
  const confusion = Object.fromEntries(LANES.map((lane) => [lane, Object.fromEntries(LANES.map((p) => [p, 0]))]));
  for (const row of rows) confusion[row.lane][row.predicted] = (confusion[row.lane][row.predicted] ?? 0) + 1;
  const perLane = {};
  for (const lane of LANES) {
    const labelled = rows.filter((row) => row.lane === lane);
    const predicted = rows.filter((row) => row.predicted === lane);
    perLane[lane] = {
      n: labelled.length,
      recall: labelled.length ? labelled.filter((row) => row.ok).length / labelled.length : null,
      precision: predicted.length ? predicted.filter((row) => acceptable(row).includes(lane)).length / predicted.length : null,
    };
  }
  const rate = (subset, bad) => (subset.length ? subset.filter(bad).length / subset.length : 0);
  const fixes = rows.filter((row) => row.lane === "direct");
  const questions = rows.filter((row) => row.lane === "answer");
  return {
    n: rows.length,
    accuracy: rows.filter((row) => row.ok).length / rows.length,
    specRecall: perLane.spec.recall ?? 0,
    fixToSpec: rate(fixes, (row) => row.predicted === "spec" && !row.ok),
    questionToEdit: rate(questions, (row) => EDIT_LANES.has(row.predicted) && !row.ok),
    perLane,
    confusion,
  };
}

const splits = { heldout: score(results.filter((r) => r.split === "heldout")), tune: score(results.filter((r) => r.split === "tune")) };
const detailRows = splitArg === "all" ? results : results.filter((r) => r.split === splitArg);
const misses = detailRows.filter((row) => !row.ok);

// The 11 spec-benchmark prompts must keep routing to the spec lane (EPIC-004 regression guard).
const { SCENARIOS } = await import(path.join(REPO, "benchmark/spec-2026-12/scenarios.mjs"));
const scenarioResults = Object.entries(SCENARIOS).map(([id, scenario]) => ({ id, lane: triageRequest(scenario.prompt, [], corpus.options).lane }));
const scenarioRegressions = scenarioResults.filter((row) => row.lane !== "spec");

const held = splits.heldout;
const targetsMet = held.specRecall >= TARGETS.specRecall && held.fixToSpec <= TARGETS.fixToSpec && held.questionToEdit <= TARGETS.questionToEdit;

if (flag("--json")) {
  console.log(JSON.stringify({ heldOutSha256: hash, elapsedMs, targets: TARGETS, targetsMet, splits, scenarioRegressions, misses: misses.map(({ id, lane, alsoOk, predicted, reason, prompt }) => ({ id, lane, alsoOk, predicted, reason, prompt })) }, null, 1));
} else {
  const pct = (value) => (value === null ? "  —" : `${(value * 100).toFixed(0).padStart(3)}%`);
  const mark = (ok) => (ok ? "ok " : "MISS");
  console.log(`Triage routing check · ${corpus.items.length} prompts · ${elapsedMs.toFixed(0)} ms · held-out sha256 ${hash.slice(0, 12)}…\n`);
  console.log("Split     n   accuracy  spec recall  fix→spec  question→edit");
  for (const [name, s] of Object.entries(splits)) {
    console.log(`${name.padEnd(8)} ${String(s.n).padStart(3)}   ${pct(s.accuracy)}      ${pct(s.specRecall)}       ${pct(s.fixToSpec)}      ${pct(s.questionToEdit)}`);
  }
  console.log(`\nEPIC-004 targets on held-out: spec recall ≥ ${TARGETS.specRecall * 100}% [${mark(held.specRecall >= TARGETS.specRecall)}], fix→spec ≤ ${TARGETS.fixToSpec * 100}% [${mark(held.fixToSpec <= TARGETS.fixToSpec)}], question→edit ≤ ${TARGETS.questionToEdit * 100}% [${mark(held.questionToEdit <= TARGETS.questionToEdit)}]`);
  console.log(`Spec-benchmark prompts routed to spec: ${scenarioResults.length - scenarioRegressions.length}/${scenarioResults.length}${scenarioRegressions.length ? ` (regressed: ${scenarioRegressions.map((r) => `${r.id}→${r.lane}`).join(", ")})` : ""}`);

  const detail = splitArg === "all" ? score(results) : splits[splitArg];
  console.log(`\n${splitArg}: label (rows) × predicted lane (columns); recall and precision count listed alternatives as right`);
  console.log(`${"".padEnd(9)}${LANES.map((lane) => lane.padStart(8)).join("")}   recall  precision`);
  for (const lane of LANES) {
    if (!detail.perLane[lane].n) continue;
    console.log(`${lane.padEnd(9)}${LANES.map((p) => String(detail.confusion[lane][p] || "·").padStart(8)).join("")}   ${pct(detail.perLane[lane].recall)}    ${pct(detail.perLane[lane].precision)}`);
  }
  if (flag("--misses")) {
    console.log(`\nMisses (${misses.length}):`);
    for (const row of misses) {
      console.log(`  ${row.id.padEnd(18)} ${row.lane.padEnd(7)}→ ${row.predicted.padEnd(7)} ${row.prompt.split("\n")[0].slice(0, 90)}`);
      console.log(`  ${"".padEnd(18)} reason: ${row.reason.slice(0, 110)}`);
    }
  } else {
    console.log(`\n${misses.length} misses in ${splitArg}; add --misses to list them.`);
  }
}

if (flag("--check") && (!targetsMet || scenarioRegressions.length)) process.exit(1);
