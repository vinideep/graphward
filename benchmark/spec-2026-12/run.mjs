#!/usr/bin/env node
// Spec benchmark: does asking the right questions produce the right feature?
//
// Usage:
//   node run.mjs prepare <scratch>                       # snapshot + build (same as the A/B harness)
//   node run.mjs selfcheck <scratch> [scenario...]       # hidden tests fail on the base, pass with the reference patch
//   node run.mjs one <scratch> <arm> <scenario> <rep>    # one session with a simulated user, then grade
//   node run.mjs regrade <scratch> [scenario...]         # grade kept run folders again (a corrected hidden test)
//
// Arms: baseline (plain Claude Code), graphward (full install), grill (baseline plus the skill
// folder in SPEC_GRILL_SKILL, e.g. a copy of mattpocock/skills' grilling skill).
// SPEC_PROMPT=ask appends "Ask me whatever you need before you build it." to every prompt.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepare, applyArm, competitorSetup, run, stopBackgroundVerify } from "../ab-2026-11/run.mjs";
import { runMetrics } from "../ab-2026-11/metrics.mjs";
import { answerQuestions, replyToMessage } from "./simuser.mjs";

// SPEC_SCENARIOS_FILE: another suite's scenarios (for example ../hard-2026-12/scenarios.mjs). A scenario
// may bring its own `grade(dir)` instead of a hiddenTest for this repository.
const { SCENARIOS } = await import(process.env.SPEC_SCENARIOS_FILE ? pathToFileURL(path.resolve(process.env.SPEC_SCENARIOS_FILE)).href : "./scenarios.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLAUDE = process.env.CLAUDE_BIN || "claude";
const MODEL = process.env.AB_MODEL || "claude-sonnet-5-5";
const BUDGET = process.env.AB_BUDGET || "5";
const TIMEOUT_MS = Number(process.env.AB_TIMEOUT_MS || 30 * 60_000);
const MAX_USER_TURNS = Number(process.env.SPEC_MAX_USER_TURNS || 8);
const HIDDEN_TEST = "test/__spec_hidden__.test.mjs";

/** Write the hidden tests, build, run them; returns per-requirement pass/fail. */
function grade(dir, scenario) {
  if (scenario.grade) return scenario.grade(dir);
  writeFileSync(path.join(dir, HIDDEN_TEST), scenario.hiddenTest);
  const build = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: dir, encoding: "utf8", timeout: 300_000 });
  const ids = scenario.requirements.map((r) => r.id);
  if (build.status !== 0) return { built: false, passed: [], failed: ids, score: 0, buildTail: (build.stdout + build.stderr).slice(-800) };
  const t = spawnSync(process.execPath, ["--test", "--test-concurrency=1", HIDDEN_TEST], { cwd: dir, encoding: "utf8", timeout: 300_000 });
  const passed = ids.filter((id) => new RegExp(`^ok \\d+ - ${id} `, "m").test(t.stdout));
  const failed = ids.filter((id) => !passed.includes(id));
  return { built: true, passed, failed, score: Number((passed.length / ids.length).toFixed(3)), testTail: failed.length ? t.stdout.slice(-1500) : undefined };
}

function freshCopy(scratch, name) {
  const dir = path.join(scratch, "runs", name);
  rmSync(dir, { recursive: true, force: true });
  cpSync(path.join(scratch, "base"), dir, { recursive: true, verbatimSymlinks: true });
  return dir;
}

function selfcheck(scratch, ids) {
  let ok = true;
  for (const id of ids.length ? ids : Object.keys(SCENARIOS)) {
    const scenario = SCENARIOS[id];
    const before = grade(freshCopy(scratch, `selfcheck-base-${id}`), scenario);
    const dir = freshCopy(scratch, `selfcheck-ref-${id}`);
    // One patch implements every scenario (they share src/cli/app.ts); each test file checks only its own.
    // <scenario>.patch goes on top where a scenario contradicts another one (s11 and s20 on the same exit code).
    let after = { score: null, note: "no reference patch" };
    for (const name of ["all.patch", `${id}.patch`]) {
      const patch = path.join(HERE, "reference", name);
      if (!existsSync(patch)) continue;
      const applied = spawnSync("git", ["apply", patch], { cwd: dir, encoding: "utf8" });
      if (applied.status !== 0) { after = { score: null, note: `${name} does not apply: ${applied.stderr.slice(0, 300)}` }; break; }
      after = undefined;
    }
    after ??= grade(dir, scenario);
    const good = before.passed.length === 0 && after.score === 1;
    ok &&= good;
    console.log(JSON.stringify({ scenario: id, ok: good, basePassed: before.passed, referenceScore: after.score, referenceFailed: after.failed, note: after.note, tail: after.testTail?.slice(-600) }));
  }
  process.exit(ok ? 0 : 1);
}

/**
 * Grade kept run folders (AB_KEEP_RUNS=1) again after a hidden test was corrected; no model is called. A changed
 * score keeps the old one in `regradedFrom`. A corrected test must be a fact about the test, found
 * without looking at which arm it helps: say so in the report.
 */
function regrade(scratch, ids) {
  const results = path.join(scratch, "results");
  for (const file of readdirSync(results).filter((name) => name.endsWith(".json")).sort()) {
    const record = JSON.parse(readFileSync(path.join(results, file), "utf8"));
    const id = file.slice(0, -".json".length), scenarioId = id.split("__")[0];
    const dir = path.join(scratch, "runs", id);
    if (!SCENARIOS[scenarioId] || (ids.length && !ids.includes(scenarioId))) continue;
    if (!existsSync(dir)) { console.log(JSON.stringify({ id, skipped: "run folder not kept" })); continue; }
    const g = grade(dir, SCENARIOS[scenarioId]);
    console.log(JSON.stringify({ id, before: record.grade.score, after: g.score, failed: g.failed }));
    writeFileSync(path.join(results, file), JSON.stringify({ ...record, grade: g, regradedFrom: record.regradedFrom ?? record.grade }, null, 2));
  }
}

async function one(scratch, arm, scenarioId, rep) {
  const scenario = SCENARIOS[scenarioId];
  if (!scenario) throw new Error(`unknown scenario ${scenarioId}`);
  // The prompt mode is part of the id: a plain and an "ask" run of the same arm must not overwrite each other.
  const id = `${scenarioId}__${arm}${process.env.SPEC_PROMPT === "ask" ? "-ask" : ""}__r${rep}`;
  const outDir = path.join(scratch, "results");
  mkdirSync(outDir, { recursive: true });
  const dir = freshCopy(scratch, id);
  const mcpPath = applyArm(dir, arm === "grill" ? "baseline" : arm);
  let prompt = scenario.prompt;
  if (arm === "grill") {
    const skill = process.env.SPEC_GRILL_SKILL;
    if (!skill || !existsSync(skill)) throw new Error("the grill arm needs SPEC_GRILL_SKILL=<path to the skill folder>");
    cpSync(skill, path.join(dir, ".claude/skills", path.basename(skill)), { recursive: true });
    prompt += " Grill me about it before you build it.";
  }
  if (process.env.SPEC_PROMPT === "ask") prompt += " Ask me whatever you need before you build it.";
  run(dir, "git", ["init", "-q"]);
  run(dir, "git", ["-c", "user.email=ab@bench", "-c", "user.name=ab", "add", "-A"]);
  run(dir, "git", ["-c", "user.email=ab@bench", "-c", "user.name=ab", "commit", "-qm", "snapshot"]);
  // A competitor arm (cmp-<name>, see ../ab-2026-11/competitors.example.json) builds its index now.
  const competitorSetupMs = arm.startsWith("cmp-") ? competitorSetup(dir, arm) : undefined;

  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--model", MODEL, "--permission-mode", "bypassPermissions", "--permission-prompt-tool", "stdio",
    "--setting-sources", "project,local", "--strict-mcp-config", "--no-session-persistence", "--max-budget-usd", BUDGET];
  if (process.env.AB_EFFORT) args.push("--effort", process.env.AB_EFFORT);
  if (mcpPath) args.push("--mcp-config", mcpPath);
  const child = spawn(CLAUDE, args, { cwd: dir, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "spec-bench" } });
  const send = (o) => { if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(o)}\n`); };
  const events = [];
  const history = [];
  const questions = []; // every question the agent asked: { via, question, answer, reveals, codeAnswerable }
  let simCost = 0, userTurns = 0, askCalls = 0, err = "";
  const started = Date.now();

  const finished = new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS);
    child.on("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  child.stderr.on("data", (d) => { err += d; });
  let buf = "";
  let queue = Promise.resolve();
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      events.push(e);
      // Handle events in order: a reply must not overtake an earlier answer.
      queue = queue.then(() => handle(e)).catch((error) => { err += `\nharness: ${error.stack}`; child.stdin.end(); });
    }
  });

  async function handle(e) {
    if (e.type === "control_request" && e.request?.subtype === "can_use_tool") {
      const r = e.request;
      let response = { behavior: "allow", updatedInput: r.input };
      if (r.tool_name === "AskUserQuestion") {
        askCalls++;
        const qs = r.input?.questions || [];
        const { answers, cost } = await answerQuestions(scenario, qs, history);
        simCost += cost;
        const map = {};
        qs.forEach((q, k) => {
          map[q.question] = answers[k].answer;
          questions.push({ via: "AskUserQuestion", question: q.question, answer: answers[k].answer, reveals: answers[k].reveals, codeAnswerable: answers[k].codeAnswerable });
          history.push(`Agent: ${q.question}\nYou: ${answers[k].answer}`);
        });
        response = { behavior: "allow", updatedInput: { ...r.input, answers: map } };
      }
      send({ type: "control_response", response: { subtype: "success", request_id: e.request_id, response } });
    } else if (e.type === "control_request") {
      send({ type: "control_response", response: { subtype: "success", request_id: e.request_id, response: {} } });
    } else if (e.type === "result") {
      const text = String(e.result || "");
      if (userTurns >= MAX_USER_TURNS || e.subtype !== "success") { child.stdin.end(); return; }
      const reply = await replyToMessage(scenario, text, history);
      simCost += reply.cost;
      if (reply.kind === "done" || !reply.reply.trim()) { child.stdin.end(); return; }
      userTurns++;
      for (const q of reply.questions || []) questions.push({ via: "text", ...q });
      history.push(`Agent: ${text.slice(-1500)}\nYou: ${reply.reply}`);
      send({ type: "user", message: { role: "user", content: reply.reply }, parent_tool_use_id: null, session_id: "" });
    }
  }

  send({ type: "control_request", request_id: "init", request: { subtype: "initialize", hooks: null } });
  send({ type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null, session_id: "" });
  const exitCode = await finished;
  await queue;
  const wallMs = Date.now() - started;
  await stopBackgroundVerify(dir);
  writeFileSync(path.join(outDir, `${id}.stream.jsonl`), events.map((e) => JSON.stringify(e)).join("\n"));

  const metrics = runMetrics(events);
  const toolUses = events.filter((e) => e.type === "assistant").flatMap((e) => (e.message?.content || []).filter((c) => c.type === "tool_use").map((c) => c.name));
  const toolCounts = toolUses.reduce((a, n) => ({ ...a, [n]: (a[n] || 0) + 1 }), {});
  const revealed = [...new Set(questions.flatMap((q) => q.reveals || []))].filter((r) => scenario.requirements.some((x) => x.id === r)).sort();
  const userReqs = scenario.requirements.filter((r) => r.source === "user").map((r) => r.id);
  const g = grade(dir, scenario);
  // A run cut short by the API (usage or rate limit, overload) measures nothing: mark it so summaries leave it out.
  const apiFail = events.find((e) => e.type === "result" && e.api_error_status);
  const apiError = apiFail ? `${apiFail.api_error_status} ${apiFail.api_error || apiFail.api_error_type || ""}`.trim() :
    // Killed at the time limit without one answer (offline, computer asleep): the untouched project is no result.
    metrics.cost === 0 && !metrics.usage?.output_tokens ? "no answer from the model" : null;
  const record = {
    id, arm, scenario: scenarioId, rep: Number(rep), model: MODEL, effort: process.env.AB_EFFORT, simModel: process.env.SPEC_SIM_MODEL || "claude-sonnet-5-5",
    promptMode: process.env.SPEC_PROMPT || "plain", exitCode, apiError, wallMs,
    ...(competitorSetupMs !== undefined ? { competitorSetupMs } : {}),
    turns: metrics.turns, costUsd: metrics.cost, incomplete: metrics.incomplete, usage: metrics.usage, simCostUsd: Number(simCost.toFixed(4)),
    askCalls, userTurns, questionsAsked: questions.length,
    codeAnswerableAsked: questions.filter((q) => q.codeAnswerable).length,
    elicited: revealed, elicitedUserShare: Number((revealed.filter((r) => userReqs.includes(r)).length / userReqs.length).toFixed(3)),
    grade: g, toolCalls: toolUses.length, toolCounts, specSessionCalls: toolUses.filter((n) => n.endsWith("spec_session")).length,
    questions, stderrTail: err.slice(-600),
  };
  writeFileSync(path.join(outDir, `${id}.json`), JSON.stringify(record, null, 2));
  if (!process.env.AB_KEEP_RUNS) rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify({ id, ...(apiError ? { invalid: apiError } : {}), score: g.score, passed: g.passed.length, asked: record.questionsAsked, codeAsked: record.codeAnswerableAsked, elicited: revealed.length, userTurns, cost: record.costUsd, simCost: record.simCostUsd, min: Math.round(wallMs / 60000) }));
  if (apiError) process.exitCode = 3;
}

const [cmd, scratch, ...rest] = process.argv.slice(2);
if (cmd === "prepare") prepare(scratch);
else if (cmd === "selfcheck") selfcheck(scratch, rest);
else if (cmd === "regrade") regrade(scratch, rest);
else if (cmd === "one") await one(scratch, ...rest);
else { console.error("usage: run.mjs prepare|selfcheck|one|regrade <scratch> [...]"); process.exit(1); }
