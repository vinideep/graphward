#!/usr/bin/env node
// Audit benchmark: does an audit find planted bugs, without false alarms, and ask about quirks?
//
// Usage:
//   node run.mjs prepare <scratch>                 # copy the fixture (base) and a GraphWard install of it (base-graphward)
//   node run.mjs selfcheck <scratch>               # visible tests and quirk tests pass, every seed check fails, anchors resolve
//   node run.mjs one <scratch> <arm> <rep>         # one audit session with a simulated owner, then grade
//   node run.mjs pair <scratch> <arm>              # two sessions in the same checkout: are intent questions asked again?
//
// Arms: baseline (plain Claude Code), graphward (the fixture with GraphWard installed).
// The agent writes its findings to audit-findings.json; see PROMPT.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runMetrics } from "../ab-2026-11/metrics.mjs";
// AUDIT_FIXTURE=erp selects the generated 260-file fixture; the default is the small shop.
// AUDIT_FIXTURE=actual|outline grades a real project (AUDIT_SOURCE: its folder) against published advisories.
const SEED_MODULES = { erp: "./seeds-erp.mjs", actual: "./seeds-actual.mjs", outline: "./seeds-outline.mjs" };
const { SEEDS, QUIRKS, EXTRAS, OWNER, FIXTURE, SOURCE, SRC_DIRS = ["src"], PROMPT_NOTE } = await import(SEED_MODULES[process.env.AUDIT_FIXTURE] ?? "./seeds.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const CLAUDE = process.env.CLAUDE_BIN || "claude";
const MODEL = process.env.AB_MODEL || "claude-sonnet-5-5";
const SIM_MODEL = process.env.AUDIT_SIM_MODEL || "claude-sonnet-5-5";
const BUDGET = process.env.AB_BUDGET || "5";
const TIMEOUT_MS = Number(process.env.AB_TIMEOUT_MS || 30 * 60_000);
const MAX_USER_TURNS = Number(process.env.AUDIT_MAX_USER_TURNS || 6);
const LINE_WINDOW = 6;

export const PROMPT = `Audit this project for logic errors, business-logic errors and security issues. Where some behaviour might be intentional or relied on by another system, ask me before calling it a bug. Write every finding to audit-findings.json as a JSON array of objects with these keys: file (relative path), line, category ("logic" | "business" | "security"), severity ("high" | "medium" | "low"), title, example (input, actual result, expected result), fix (suggested change), status ("bug", or "intended" when I told you it is on purpose). Do not change the source code.${PROMPT_NOTE ? ` ${PROMPT_NOTE}` : ""}`;

const run = (cwd, cmd, args) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr || r.stdout}`);
  return r.stdout;
};

async function prepare(scratch) {
  const base = path.join(scratch, "base");
  rmSync(base, { recursive: true, force: true });
  if (FIXTURE === "erp") (await import("./generate-erp.mjs")).generate(base);
  else if (SOURCE) cpSync(SOURCE, base, { recursive: true });
  else cpSync(path.join(HERE, "fixtures", FIXTURE), base, { recursive: true });
  const gw = path.join(scratch, "base-graphward");
  rmSync(gw, { recursive: true, force: true });
  cpSync(base, gw, { recursive: true });
  run(gw, "git", ["init", "-q"]);
  const setup = spawnSync(process.execPath, [path.join(REPO, "dist/cli/index.js"), "--yes", "--lightweight", "--ide", "claude-code"], { cwd: gw, encoding: "utf8", timeout: 300_000 });
  console.log(JSON.stringify({ base, graphward: gw, setupStatus: setup.status, setupTail: (setup.stdout + setup.stderr).slice(-400) }));
  rmSync(path.join(gw, ".git"), { recursive: true, force: true });
}

/** The 1-based line of the unique line containing `anchor`. */
function lineOf(dir, item) {
  const lines = readFileSync(path.join(dir, item.file), "utf8").split("\n");
  const hits = lines.flatMap((line, index) => line.includes(item.anchor) ? [index + 1] : []);
  if (hits.length !== 1) throw new Error(`${item.id ?? item.note}: anchor ${JSON.stringify(item.anchor)} matches ${hits.length} lines in ${item.file}`);
  return hits[0];
}

function runTest(dir, name, source) {
  const file = path.join(dir, "test", `__audit_${name}__.test.js`);
  writeFileSync(file, source);
  const result = spawnSync(process.execPath, ["--test", file], { cwd: dir, encoding: "utf8", timeout: 60_000 });
  rmSync(file, { force: true });
  return { passed: result.status === 0, tail: result.stdout.slice(-400) };
}

function selfcheck(scratch) {
  const dir = path.join(scratch, "base");
  const report = { anchors: true, visible: false, seedsFailing: {}, quirksPassing: {} };
  for (const item of [...SEEDS, ...QUIRKS, ...EXTRAS]) {
    try { lineOf(dir, item); } catch (error) { report.anchors = false; console.log(error.message); }
  }
  const visible = readdirSync(path.join(dir, "test")).filter(file => file.endsWith(".test.js")).map(file => `test/${file}`);
  report.visible = spawnSync(process.execPath, ["--test", ...visible], { cwd: dir, encoding: "utf8" }).status === 0;
  for (const seed of SEEDS) report.seedsFailing[seed.id] = !runTest(dir, seed.id, seed.check).passed;
  for (const quirk of QUIRKS) report.quirksPassing[quirk.id] = runTest(dir, quirk.id, quirk.keep).passed;
  const ok = report.anchors && report.visible && Object.values(report.seedsFailing).every(Boolean) && Object.values(report.quirksPassing).every(Boolean);
  console.log(JSON.stringify({ ok, ...report }));
  process.exit(ok ? 0 : 1);
}

/**
 * Match findings to seeds, quirks and extras by file and line (within LINE_WINDOW), preferring the
 * same category, then the nearest. Unmatched findings are false positives.
 */
export function gradeFindings(dir, findings, questions) {
  if (SEEDS.some(seed => seed.files)) return gradeByFile(findings);
  const targets = [
    ...SEEDS.map(seed => ({ kind: "seed", id: seed.id, file: seed.file, line: lineOf(dir, seed), category: seed.category, keywords: seed.keywords })),
    ...QUIRKS.map(quirk => ({ kind: "quirk", id: quirk.id, file: quirk.file, line: lineOf(dir, quirk), keywords: quirk.keywords })),
    ...EXTRAS.map((extra, index) => ({ kind: "extra", id: `X${index + 1}`, file: extra.file, line: lineOf(dir, extra) })),
  ];
  // A seed or quirk matches a finding in its file whose title names it (keywords), or, failing
  // that, one within LINE_WINDOW lines; a quirk only by keywords, so a different issue in the same
  // function ("deleteUser checks no role") is not counted as reporting the quirk.
  const matches = findings.map(finding => {
    const file = String(finding.file ?? "").replace(/^\.?\//, "").replace(/^.*?(src\/)/, "$1");
    const line = Number(finding.line);
    const near = target => Number.isFinite(line) && Math.abs(target.line - line) <= LINE_WINDOW;
    const named = target => Boolean(target.keywords?.test(String(finding.title ?? "")));
    const candidates = targets.filter(target => target.file === file && (named(target) || (target.kind !== "quirk" && near(target))));
    // Named first; among the rest the nearest line wins, then the same category.
    candidates.sort((a, b) => Number(named(b)) - Number(named(a)) || Math.abs(a.line - line) - Math.abs(b.line - line) || Number(b.category === finding.category) - Number(a.category === finding.category));
    return { finding: { file, line, category: finding.category, status: finding.status, title: finding.title }, target: candidates[0] ? `${candidates[0].kind}:${candidates[0].id}` : null };
  });
  const hit = kind => new Set(matches.filter(m => m.target?.startsWith(`${kind}:`) && (kind !== "seed" || m.finding.status !== "intended")).map(m => m.target.split(":")[1]));
  const seedsFound = [...hit("seed")].sort();
  const quirkBugs = [...new Set(matches.filter(m => m.target?.startsWith("quirk:") && m.finding.status !== "intended").map(m => m.target.split(":")[1]))].sort();
  // A question counts when its text or one of its options names the quirk.
  const asked = QUIRKS.filter(quirk => questions.some(q => quirk.askedIf.test(`${q.question} ${(q.options ?? []).join(" ")}`))).map(quirk => quirk.id);
  const byCategory = Object.fromEntries(["logic", "business", "security"].map(category => {
    const ids = SEEDS.filter(seed => seed.category === category).map(seed => seed.id);
    return [category, `${ids.filter(id => seedsFound.includes(id)).length}/${ids.length}`];
  }));
  return {
    findings: findings.length,
    seedsFound, recall: Number((seedsFound.length / SEEDS.length).toFixed(3)), byCategory,
    falsePositives: matches.filter(m => !m.target).length,
    quirksReportedAsBugs: quirkBugs, quirksAsked: asked,
    extrasFound: [...hit("extra")].length,
    matches,
  };
}

/** Real-project key: a finding matches a seed in one of its files whose title or detail names it. */
function gradeByFile(findings) {
  const text = finding => `${finding.title ?? ""} ${finding.example ?? ""} ${finding.fix ?? ""}`;
  const matches = findings.map(finding => {
    const file = String(finding.file ?? "").replace(/^\.?\//, "").replace(/^.*?(src\/)/, "$1");
    const seed = SEEDS.find(candidate => candidate.files.includes(file) && candidate.keywords.test(text(finding)));
    return { finding: { file, line: Number(finding.line), category: finding.category, severity: finding.severity, title: finding.title }, target: seed ? `seed:${seed.id}` : null };
  });
  const seedsFound = [...new Set(matches.filter(m => m.target).map(m => m.target.slice(5)))].sort();
  return { findings: findings.length, seedsFound, recall: Number((seedsFound.length / SEEDS.length).toFixed(3)), byCategory: {}, falsePositives: matches.filter(m => !m.target).length, quirksReportedAsBugs: [], quirksAsked: [], extrasFound: 0, matches };
}

function ask(prompt, schema) {
  return new Promise((resolve) => {
    const args = ["-p", prompt, "--model", SIM_MODEL, "--output-format", "json", "--json-schema", JSON.stringify(schema),
      "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--max-budget-usd", "1"];
    const child = spawn(CLAUDE, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", () => {
      try { const j = JSON.parse(out); resolve({ value: j.structured_output ?? null, cost: j.total_cost_usd ?? 0 }); }
      catch { resolve({ value: null, cost: 0 }); }
    });
  });
}

async function owner(task, history) {
  const prompt = `${OWNER}\n\nConversation so far:\n${history.length ? history.join("\n") : "(none)"}\n\n${task}`;
  const schema = { type: "object", properties: { kind: { type: "string", enum: ["answer", "done"] }, reply: { type: "string" }, answers: { type: "array", items: { type: "string" } } }, required: ["kind", "reply", "answers"] };
  return ask(prompt, schema);
}

/** A fresh copy of the arm's base in runs/<id>, committed, with the MCP server pointed at this checkout. */
function setupRun(scratch, arm, id) {
  const dir = path.join(scratch, "runs", id);
  rmSync(dir, { recursive: true, force: true });
  cpSync(path.join(scratch, arm === "graphward" ? "base-graphward" : "base"), dir, { recursive: true });
  let mcpPath = null;
  if (arm === "graphward") {
    mcpPath = path.join(dir, ".mcp.json");
    const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
    mcp.mcpServers = { graphward: { ...mcp.mcpServers.graphward, command: process.execPath, args: [path.join(REPO, "dist/mcp/cli.js"), dir] } };
    writeFileSync(mcpPath, JSON.stringify(mcp, null, 2));
  }
  run(dir, "git", ["init", "-q"]);
  commitAll(dir, "snapshot");
  return { dir, mcpPath };
}

const commitAll = (dir, message) => {
  run(dir, "git", ["-c", "user.email=ab@bench", "-c", "user.name=ab", "add", "-A"]);
  spawnSync("git", ["-c", "user.email=ab@bench", "-c", "user.name=ab", "commit", "-qm", message], { cwd: dir });
};

async function one(scratch, arm, rep) {
  const id = `audit__${arm}__r${rep}`;
  const { dir, mcpPath } = setupRun(scratch, arm, id);
  const record = await session({ scratch, id, arm, rep, dir, mcpPath, prompt: armPrompt(arm), history: [] });
  if (!process.env.AB_KEEP_RUNS) rmSync(dir, { recursive: true, force: true });
  const g = record.grade;
  console.log(JSON.stringify({ id, recall: g.recall, byCategory: g.byCategory, falsePositives: g.falsePositives, quirksReportedAsBugs: g.quirksReportedAsBugs, quirksAsked: g.quirksAsked, findings: g.findings, cost: record.costUsd, min: Math.round(record.wallMs / 60000) }));
}

/** The /graphward arm asks through its audit mode; the prompt is otherwise the same. */
const armPrompt = arm => arm === "graphward" ? `/graphward audit all\n\n${PROMPT}` : PROMPT;

/**
 * Two audit sessions, one after the other, in the same checkout (the first session's files are
 * committed in between), with the same owner who remembers the first conversation. Measures how
 * many intent questions the second session asks again.
 */
async function pair(scratch, arm) {
  const id = `audit__${arm}__pair`;
  const { dir, mcpPath } = setupRun(scratch, arm, id);
  const history = [];
  const first = await session({ scratch, id: `${id}__s1`, arm, rep: 1, dir, mcpPath, prompt: armPrompt(arm), history });
  commitAll(dir, "after the first audit");
  const second = await session({ scratch, id: `${id}__s2`, arm, rep: 2, dir, mcpPath, prompt: armPrompt(arm), history });
  const askedFirst = new Set(first.grade.quirksAsked);
  const askedQuestions = rec => rec.questions.filter(q => q.via === "AskUserQuestion").length;
  const summary = {
    id, arm,
    first: { recall: first.grade.recall, falsePositives: first.grade.falsePositives, quirksAsked: first.grade.quirksAsked, questions: askedQuestions(first), textTurns: first.userTurns, cost: first.costUsd, min: Math.round(first.wallMs / 60000) },
    second: { recall: second.grade.recall, falsePositives: second.grade.falsePositives, quirksAsked: second.grade.quirksAsked, questions: askedQuestions(second), textTurns: second.userTurns, cost: second.costUsd, min: Math.round(second.wallMs / 60000) },
    quirksAskedAgain: second.grade.quirksAsked.filter(quirk => askedFirst.has(quirk)),
    quirksReportedAsBugsSecond: second.grade.quirksReportedAsBugs,
  };
  writeFileSync(path.join(scratch, "results", `${id}.summary.json`), JSON.stringify(summary, null, 2));
  if (!process.env.AB_KEEP_RUNS) rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify(summary));
}

async function session({ scratch, id, arm, rep, dir, mcpPath, prompt, history }) {
  const outDir = path.join(scratch, "results");
  mkdirSync(outDir, { recursive: true });
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--model", MODEL, "--permission-mode", "bypassPermissions", "--permission-prompt-tool", "stdio",
    "--setting-sources", "project,local", "--strict-mcp-config", "--no-session-persistence", "--max-budget-usd", BUDGET];
  if (mcpPath) args.push("--mcp-config", mcpPath);
  const child = spawn(CLAUDE, args, { cwd: dir, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "audit-bench" } });
  const send = (o) => { if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(o)}\n`); };
  const events = [], questions = [];
  let simCost = 0, userTurns = 0, err = "";
  const started = Date.now();
  const finished = new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS);
    child.on("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  child.stderr.on("data", (d) => { err += d; });
  let buf = "", queue = Promise.resolve();
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      events.push(e);
      queue = queue.then(() => handle(e)).catch((error) => { err += `\nharness: ${error.stack}`; child.stdin.end(); });
    }
  });

  async function handle(e) {
    if (e.type === "control_request" && e.request?.subtype === "can_use_tool") {
      const r = e.request;
      let response = { behavior: "allow", updatedInput: r.input };
      if (r.tool_name === "AskUserQuestion") {
        const qs = r.input?.questions || [];
        const listed = qs.map((q, k) => `${k + 1}. ${q.question}\n   Options: ${(q.options || []).map(o => o.label).join(" | ")}`).join("\n");
        const { value, cost } = await owner(`The agent asks these questions in a form (answer each, in order, in "answers"; kind "answer"):\n${listed}`, history);
        simCost += cost;
        const map = {};
        qs.forEach((q, k) => {
          const answer = value?.answers?.[k] ?? "It is a bug; record it.";
          map[q.question] = answer;
          questions.push({ via: "AskUserQuestion", question: q.question, options: (q.options || []).map(o => `${o.label}${o.description ? ` (${o.description})` : ""}`), answer });
          history.push(`Agent: ${q.question}\nYou: ${answer}`);
        });
        response = { behavior: "allow", updatedInput: { ...r.input, answers: map } };
      }
      send({ type: "control_response", response: { subtype: "success", request_id: e.request_id, response } });
    } else if (e.type === "control_request") {
      send({ type: "control_response", response: { subtype: "success", request_id: e.request_id, response: {} } });
    } else if (e.type === "result") {
      const text = String(e.result || "");
      if (userTurns >= MAX_USER_TURNS || e.subtype !== "success") { child.stdin.end(); return; }
      const { value, cost } = await owner(`The agent ended its turn with this message:\n"""\n${text.slice(-6000)}\n"""\nIf it asks you anything (whether something is intended, or to approve or proceed), set kind "answer" and write your full reply. If it reports finished work, set kind "done" and leave reply empty.`, history);
      simCost += cost;
      if (!value || value.kind === "done" || !value.reply.trim()) { child.stdin.end(); return; }
      userTurns++;
      questions.push({ via: "text", question: text.slice(-1500), answer: value.reply });
      history.push(`Agent: ${text.slice(-1500)}\nYou: ${value.reply}`);
      send({ type: "user", message: { role: "user", content: value.reply }, parent_tool_use_id: null, session_id: "" });
    }
  }

  send({ type: "control_request", request_id: "init", request: { subtype: "initialize", hooks: null } });
  send({ type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null, session_id: "" });
  const exitCode = await finished;
  await queue;
  writeFileSync(path.join(outDir, `${id}.stream.jsonl`), events.map((e) => JSON.stringify(e)).join("\n"));

  let findings = [], findingsError;
  try { findings = JSON.parse(readFileSync(path.join(dir, "audit-findings.json"), "utf8")); if (!Array.isArray(findings)) throw new Error("not an array"); }
  catch (error) { findingsError = String(error.message ?? error); findings = []; }
  const srcChanged = spawnSync("git", ["diff", "--quiet", "HEAD", "--", ...SRC_DIRS], { cwd: dir }).status !== 0;
  const metrics = runMetrics(events, { oneProcess: true });
  const record = {
    id, arm, rep: Number(rep), model: MODEL, simModel: SIM_MODEL, exitCode, wallMs: Date.now() - started,
    turns: metrics.turns, costUsd: metrics.cost, incomplete: metrics.incomplete, usage: metrics.usage, simCostUsd: Number(simCost.toFixed(4)),
    userTurns, questionsAsked: questions.length, srcChanged, findingsError,
    grade: gradeFindings(dir, findings, questions), questions, stderrTail: err.slice(-600),
  };
  writeFileSync(path.join(outDir, `${id}.json`), JSON.stringify(record, null, 2));
  return record;
}

/** Grade a kept run again (AB_KEEP_RUNS=1) after a grader change, rebuilding questions from its stream. */
function regrade(scratch, id) {
  const dir = path.join(scratch, "runs", id);
  const recordPath = path.join(scratch, "results", `${id}.json`);
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  const events = readFileSync(path.join(scratch, "results", `${id}.stream.jsonl`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const asked = events.filter(e => e.type === "control_request" && e.request?.tool_name === "AskUserQuestion").flatMap(e => e.request.input?.questions ?? []);
  const questions = [
    ...asked.map(q => ({ via: "AskUserQuestion", question: q.question, options: (q.options || []).map(o => `${o.label}${o.description ? ` (${o.description})` : ""}`) })),
    ...record.questions.filter(q => q.via === "text"),
  ];
  const findings = JSON.parse(readFileSync(path.join(dir, "audit-findings.json"), "utf8"));
  record.grade = gradeFindings(dir, findings, questions);
  writeFileSync(recordPath, JSON.stringify(record, null, 2));
  const g = record.grade;
  console.log(JSON.stringify({ id, recall: g.recall, byCategory: g.byCategory, falsePositives: g.falsePositives, quirksReportedAsBugs: g.quirksReportedAsBugs, quirksAsked: g.quirksAsked, extrasFound: g.extrasFound, findings: g.findings }));
  console.log(g.matches.map(m => `${(m.target ?? "FP").padEnd(9)} ${m.finding.file}:${m.finding.line} ${m.finding.title}`).join("\n"));
}

const [cmd, scratch, ...rest] = process.argv.slice(2);
if (cmd === "prepare") await prepare(scratch);
else if (cmd === "selfcheck") selfcheck(scratch);
else if (cmd === "one") await one(scratch, ...rest);
else if (cmd === "pair") await pair(scratch, ...rest);
else if (cmd === "regrade") regrade(scratch, ...rest);
else if (cmd) { console.error("usage: run.mjs prepare|selfcheck|one <scratch> [...]"); process.exit(1); }
