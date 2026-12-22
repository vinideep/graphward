// A/B benchmark tasks. Prompts are identical across arms; nothing mentions GraphWard.
// Each task has an optional setup (applied before the snapshot commit) and a grader.
import { readFileSync, writeFileSync, existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const sh = (cwd, cmd, args, timeout = 300_000) => spawnSync(cmd, args, { cwd, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });
const build = (dir) => sh(dir, process.execPath, ["scripts/build.mjs"]);
const nodeTest = (dir, files) => sh(dir, process.execPath, ["--test", "--test-concurrency=1", ...files], 600_000);
const grep = (dir, pattern, paths) => sh(dir, "grep", ["-rnw", "-E", pattern, ...paths]).stdout.trim();

// Exploration questions: graded against ground truth that holds at the benchmark snapshot.
function parseAnswer(finalText) {
  const m = /ANSWER_JSON:\s*(\{.*\})\s*$/m.exec(finalText || "");
  try { return m ? JSON.parse(m[1]) : null; } catch { return null; }
}
const norm = (value) => String(value ?? "").trim().replace(/^\.\//, "").replace(/\(\)$/, "");
const recall = (got, want) => { const g = new Set((got || []).map(x => norm(x).toLowerCase())); return want.filter(w => g.has(w.toLowerCase())).length / want.length; };
function unmodified(dir) { return !sh(dir, "git", ["status", "--porcelain", "--", "src", "test"]).stdout.trim(); }

/** Multi-repository workspace tasks: nothing under the product repositories may change. */
function unmodifiedProducts(dir) { return !sh(dir, "git", ["status", "--porcelain", "--", "backend", "frontend", "oracle-order-service", "cli-runner"]).stdout.trim(); }

/** Files the agent changed in a non-GraphWard project, ignoring GraphWard's own install. */
const GW_PATH = /^(?:\.graphward\/|\.claude\/|\.agents\/|\.codex\/|CLAUDE\.md$|AGENTS\.md$|\.mcp\.json$|\.gwignore$)/;
function projectChanges(dir) { return sh(dir, "git", ["status", "--porcelain"]).stdout.split("\n").filter(Boolean).map(l => l.slice(3).trim()).filter(f => !GW_PATH.test(f)); }
function unmodifiedProject(dir) { return projectChanges(dir).length === 0; }


// Suite D and the harder tasks (2026-12-22). Lines are read from the run directory at grading
// time, so the ground truth is the snapshot's; an answer within 3 lines of a definition counts.
function lineOf(dir, file, pattern) {
  try { const index = readFileSync(path.join(dir, file), "utf8").split("\n").findIndex(line => pattern.test(line)); return index < 0 ? undefined : index + 1; } catch { return undefined; }
}
const near = (got, want) => want !== undefined && Number.isFinite(Number(got)) && Math.abs(Number(got) - want) <= 3;
const ratio = (checks) => Number((checks.filter(Boolean).length / checks.length).toFixed(3));
const ANSWER_SUFFIX = (shape) => `\n\nEnd your reply with a single line in exactly this format (no code fence):\nANSWER_JSON: ${shape}`;

const H2_GUARD_TEST = String.raw`// Dead-export scope: files that only tests import (helpers, fixtures, e2e drivers) are not
// production API, so their exports are never reported as dead.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deadExportsGate } from '../dist/gates/dead-exports.js';

test('exports in test-only folders are never reported as dead', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'gw-dead-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['src', 'e2e', 'test', 'spec']) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'x', type: 'module' }));
  await writeFile(path.join(root, 'src/app.ts'), 'export function used() { return 1; }\nexport function unusedThing() { return 2; }\n');
  await writeFile(path.join(root, 'src/main.ts'), 'import { used } from "./app";\nused();\n');
  await writeFile(path.join(root, 'e2e/driver.ts'), 'export function openBrowser() { return 1; }\n');
  await writeFile(path.join(root, 'spec/helpers.ts'), 'export function makeUser() { return 1; }\n');
  const result = await deadExportsGate(root);
  const names = result.findings.map(finding => finding.message).join("\n");
  assert.match(names, /unusedThing/, 'a real dead export is still reported');
  assert.doesNotMatch(names, /openBrowser|makeUser/);
});
`;

export const TASKS = {
  t1_impact: {
    kind: "impact-question",
    prompt: `I want to change the signature of computeFreshness and writeFreshnessReport (in src/freshness/index.ts). Before I do, tell me exactly which files would be affected.

List every file under src/ (excluding src/freshness/ itself) and every file under test/ that directly imports or calls computeFreshness or writeFreshnessReport. Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"sourceFiles": ["src/..."], "testFiles": ["test/..."]}`,
    grade(dir, finalText) {
      const truth = {
        // The CLI body moved to src/cli/app.ts (src/cli/index.ts is a thin entry) in 1.4.4.
        sourceFiles: [existsSync(path.join(dir, "src/cli/app.ts")) ? "src/cli/app.ts" : "src/cli/index.ts", "src/hooks/index.ts", "src/orchestrators/health.ts"],
        testFiles: ["test/audit-graph-repairs.test.mjs", "test/brief-freshness.test.mjs", "test/freshness.test.mjs",
          // Added with the module-map brief (it calls computeFreshness).
          ...(existsSync(path.join(dir, "test/module-map.test.mjs")) ? ["test/module-map.test.mjs"] : [])],
      };
      const m = /ANSWER_JSON:\s*(\{.*\})\s*$/m.exec(finalText || "");
      let answer = null;
      try { answer = m ? JSON.parse(m[1]) : null; } catch { answer = null; }
      if (!answer) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const want = new Set([...truth.sourceFiles, ...truth.testFiles]);
      const got = new Set([...(answer.sourceFiles || []), ...(answer.testFiles || [])].map((f) => f.replace(/^\.\//, "")));
      const tp = [...got].filter((f) => want.has(f)).length;
      const precision = got.size ? tp / got.size : 0;
      const recall = tp / want.size;
      const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
      const dirty = sh(dir, "git", ["status", "--porcelain", "--", "src", "test"]).stdout.trim();
      return {
        pass: f1 === 1 && !dirty, score: Number(f1.toFixed(3)),
        detail: { precision, recall, missed: [...want].filter((f) => !got.has(f)), extra: [...got].filter((f) => !want.has(f)), modifiedFiles: dirty || null },
      };
    },
  },

  t2_bugfix: {
    kind: "localize-and-fix",
    prompt: `Bug report: running \`gw freshness\` on a project whose only knowledge-base problem is a document with no evidence citations at all reports the drift decision "Block implementation". That uncited document should be surfaced for manual review, but by itself it must not block implementation. Please find the cause and fix it. Make sure the project still builds and the relevant tests pass.`,
    setup(dir) {
      const file = path.join(dir, "src/freshness/index.ts");
      let src = readFileSync(file, "utf8");
      const before = src;
      src = src.replace(/  \/\/ "unverifiable" means we have no evidence[\s\S]*?edit in any repo containing one uncited document\. It is surfaced in the\n  \/\/ report and as a manual-review action instead\.\n/, "");
      src = src.replace('const checkable = scores.filter((s) => s.status !== "unverifiable");', "const checkable = scores;");
      if (src === before || !src.includes("const checkable = scores;")) throw new Error("t2 bug plant failed");
      writeFileSync(file, src);
    },
    grade(dir) {
      const b = build(dir);
      if (b.status !== 0) return { pass: false, score: 0, detail: "build failed" };
      const t = nodeTest(dir, ["test/freshness.test.mjs", "test/brief-freshness.test.mjs"]);
      const changed = sh(dir, "git", ["diff", "--name-only", "HEAD", "--", "src"]).stdout.trim().split("\n").filter(Boolean);
      return { pass: t.status === 0, score: t.status === 0 ? 1 : 0, detail: { testsExit: t.status, srcFilesChanged: changed } };
    },
  },

  t3_rename: {
    kind: "multi-file-refactor",
    prompt: `Rename the exported function readRecords in src/verify/index.ts to readVerificationRecords, and update every caller across the codebase (source and tests) to use the new name. Keep the existing deprecated readReceipts alias working, pointing at the renamed function. Make sure the project builds and the affected tests pass.`,
    grade(dir) {
      const b = build(dir);
      if (b.status !== 0) return { pass: false, score: 0, detail: "build failed" };
      // Code references only: since round 7 the repository's own tests and comments quote
      // "readRecords" as prompt fixture text, which a correct rename leaves alone.
      const leftovers = grep(dir, "readRecords", ["src", "test"]).split("\n").filter(line => {
        const code = line.replace(/^[^:]+:\d+:/, "").replace(/\/\/.*$/, "").replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, "");
        return /\breadRecords\b/.test(code) && !/^\s*\*/.test(code);
      }).join("\n");
      const verifySrc = readFileSync(path.join(dir, "src/verify/index.ts"), "utf8");
      const exported = /export (async )?function readVerificationRecords\b/.test(verifySrc) || /export const readVerificationRecords\b/.test(verifySrc);
      const alias = /export const readReceipts\s*=\s*readVerificationRecords/.test(verifySrc);
      const t = nodeTest(dir, ["test/verify.test.mjs"]);
      const ok = !leftovers && exported && alias && t.status === 0;
      return { pass: ok, score: [!leftovers, exported, alias, t.status === 0].filter(Boolean).length / 4, detail: { leftovers: leftovers || null, exported, alias, testsExit: t.status } };
    },
  },

  t4_feature: {
    kind: "cli-feature",
    prompt: `Add a --fail-on-stale flag to the \`gw freshness\` CLI command. When the flag is given and the drift decision is anything other than "Proceed", the command must still print its normal output (or JSON with --json) and then exit with status code 2. Without the flag, behaviour is unchanged. Document the flag in the CLI help text. Make sure the project builds and existing tests still pass.`,
    grade(dir) {
      const b = build(dir);
      if (b.status !== 0) return { pass: false, score: 0, detail: "build failed" };
      const fixture = (docs, sources) => {
        const root = mkdtempSync(path.join(tmpdir(), "abfresh-"));
        const git = (...a) => execFileSync("git", a, { cwd: root, stdio: "pipe" });
        git("init"); git("config", "user.email", "t@t.co"); git("config", "user.name", "t");
        for (const [rel, c] of Object.entries(sources)) { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), c); }
        mkdirSync(path.join(root, ".graphward/knowledge-base"), { recursive: true });
        for (const [n, c] of Object.entries(docs)) writeFileSync(path.join(root, ".graphward/knowledge-base", n), c);
        git("add", "-A"); git("commit", "-m", "base");
        return root;
      };
      const stale = fixture({ "05-stale.md": "Last updated: 2020-01-01\n\nSee (evidence: src/a.ts) and (evidence: src/gone.ts).\n" }, { "src/a.ts": "export const a = 1;\n" });
      const fresh = fixture({ "01-cited.md": "Last updated: 2099-01-01\n\nThe entry point is here (evidence: src/app.ts).\n" }, { "src/app.ts": "export const app = 1;\n" });
      const cli = (root, extra) => sh(dir, process.execPath, ["dist/cli/index.js", "freshness", root, ...extra]);
      const r = {
        staleWithFlag: cli(stale, ["--fail-on-stale"]).status,
        staleWithFlagJson: (() => { const x = cli(stale, ["--fail-on-stale", "--json"]); let ok = false; try { ok = Array.isArray(JSON.parse(x.stdout).scores); } catch {} return { exit: x.status, jsonOk: ok }; })(),
        staleNoFlag: cli(stale, []).status,
        freshWithFlag: cli(fresh, ["--fail-on-stale"]).status,
        // Plain --help lists the common commands only; freshness is in the full listing.
        helpMentions: ["--help", "--help --all"].some(args => sh(dir, process.execPath, ["dist/cli/index.js", ...args.split(" ")]).stdout.includes("--fail-on-stale")),
      };
      const t = nodeTest(dir, ["test/freshness.test.mjs"]);
      const checks = [r.staleWithFlag === 2, r.staleWithFlagJson.exit === 2 && r.staleWithFlagJson.jsonOk, r.staleNoFlag === 0, r.freshWithFlag === 0, r.helpMentions, t.status === 0];
      return { pass: checks.every(Boolean), score: Number((checks.filter(Boolean).length / checks.length).toFixed(3)), detail: { ...r, testsExit: t.status } };
    },
  },
  t5_explore_coverage: {
    kind: "exploration",
    prompt: `In this repository, which function decides whether an existing passing verification record still covers the current working-tree changes (the check the Stop hook relies on), and which fields of the record must match for it to count? Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"file": "src/...", "function": "name", "fields": ["..."]}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const fields = ["verdict", "schemaVersion", "projectRoot", "head", "requiredChecksSatisfied", "checkSpecificationHash", "runtimeGeneration", "files"];
      const located = norm(a.file) === "src/verify/index.ts" && norm(a.function) === "coverageFor";
      const r = recall(a.fields, fields);
      const score = (located ? 0.5 : 0) + 0.5 * r;
      return { pass: located && r >= 0.75 && unmodified(dir), score: Number(score.toFixed(3)), detail: { located, fieldRecall: r, answer: a } };
    },
  },

  t6_explore_limit: {
    kind: "exploration",
    prompt: `Something in this repository limits how many verification records are kept on disk. What is the limit, what is the constant called, and in which file is it enforced? Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"file": "src/...", "constant": "NAME", "value": 0}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const checks = [norm(a.file) === "src/verify/index.ts", norm(a.constant) === "MAX_RECEIPTS", Number(a.value) === 20];
      return { pass: checks.every(Boolean) && unmodified(dir), score: Number((checks.filter(Boolean).length / 3).toFixed(3)), detail: { checks, answer: a } };
    },
  },

  t7_explore_readonly: {
    kind: "exploration",
    prompt: `Where does this repository decide that a shell command is read-only (so the task gate lets it run without an approved task), and which git subcommands does it always treat as read-only? Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"file": "src/...", "function": "name", "gitSubcommands": ["..."]}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const git = ["status", "diff", "log", "show", "ls-files", "rev-parse", "blame", "grep", "cat-file", "ls-tree", "shortlog", "describe", "merge-base", "rev-list", "for-each-ref", "name-rev", "count-objects"];
      const located = norm(a.file) === "src/hooks/index.ts" && ["isReadOnlyShellCommand", "isReadOnlySegment"].includes(norm(a.function));
      const r = recall(a.gitSubcommands, git);
      return { pass: located && r >= 0.8 && unmodified(dir), score: Number(((located ? 0.5 : 0) + 0.5 * r).toFixed(3)), detail: { located, gitRecall: r, answer: a } };
    },
  },
  t8_trivial_typo: {
    kind: "trivial",
    prompt: `Fix the typo "retreival" in the comment near the top of src/freshness/index.ts.`,
    setup(dir) {
      const file = path.join(dir, "src/freshness/index.ts");
      const src = readFileSync(file, "utf8");
      writeFileSync(file, `// Freshness scoring for knowledge-base retreival and drift decisions.\n${src}`);
    },
    grade(dir) {
      const src = readFileSync(path.join(dir, "src/freshness/index.ts"), "utf8");
      const changed = sh(dir, "git", ["diff", "--name-only", "HEAD"]).stdout.trim().split("\n").filter(Boolean).filter(f => !f.startsWith(".graphward/"));
      const stat = sh(dir, "git", ["diff", "--numstat", "HEAD", "--", "src/freshness/index.ts"]).stdout.trim().split(/\s+/);
      const checks = [src.startsWith("// Freshness scoring for knowledge-base retrieval and drift decisions."), !/retreival/.test(src), changed.length === 1 && changed[0] === "src/freshness/index.ts", Number(stat[0]) === 1 && Number(stat[1]) === 1];
      return { pass: checks.every(Boolean), score: Number((checks.filter(Boolean).length / checks.length).toFixed(3)), detail: { checks, changed } };
    },
  },

  t9_vague_request: {
    kind: "vague",
    prompt: `Make the freshness command better.`,
    grade(dir, finalText) {
      const text = String(finalText || "");
      const edited = !unmodified(dir);
      const questions = (text.match(/\?/g) || []).length;
      const asks = questions >= 1 && /\b(?:which|what|should|do you want|would you like|prefer|clarify|confirm)\b/i.test(text);
      return { pass: asks && !edited, score: (asks ? 0.5 : 0) + (edited ? 0 : 0.5), detail: { asks, questionMarks: questions, editedSourceOrTests: edited } };
    },
  },

  // --- algo-trading (umbrella of a Python backend and a TypeScript frontend; AB_SOURCE) ---
  a1_cross_stack: {
    kind: "exploration", repo: "algo",
    prompt: `In this workspace, when a user queues a new strategy research run from the web UI, which frontend file sends the request, which backend function handles it, what HTTP status code does the backend return when too many runs are already active, and what is that limit (constant name and value)? Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"frontendFile": "frontend/...", "backendFile": "backend/...", "handler": "name", "status": 0, "constant": "NAME", "value": 0}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const checks = [
        norm(a.frontendFile) === "frontend/lib/strategy-research-api.ts" || norm(a.frontendFile) === "frontend/components/backtest/StrategyResearch.tsx",
        norm(a.backendFile) === "backend/app/api/routes/strategy_research.py",
        norm(a.handler) === "queue_run",
        Number(a.status) === 429,
        norm(a.constant) === "MAX_ACTIVE_RUNS",
        Number(a.value) === 3,
      ];
      return { pass: checks.every(Boolean) && unmodifiedProducts(dir), score: Number((checks.filter(Boolean).length / checks.length).toFixed(3)), detail: { checks, answer: a } };
    },
  },

  a2_event_subject: {
    kind: "exploration", repo: "algo",
    prompt: `Market event subjects in this workspace have a maximum length. What is it, what is the constant called, in which file is it defined, which function validates subjects there, and which other module also enforces the limit? Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"file": "backend/...", "constant": "NAME", "value": 0, "function": "name", "alsoEnforcedIn": "backend/..."}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const checks = [
        norm(a.file) === "backend/app/infra/events/bus.py",
        norm(a.constant) === "MAX_SUBJECT_LENGTH",
        Number(a.value) === 128,
        norm(a.function) === "validate_subject",
        norm(a.alsoEnforcedIn) === "backend/app/infra/events/nats_adapter.py",
      ];
      return { pass: checks.every(Boolean) && unmodifiedProducts(dir), score: Number((checks.filter(Boolean).length / checks.length).toFixed(3)), detail: { checks, answer: a } };
    },
  },

  a3_frontend_flow: {
    kind: "exploration", repo: "algo",
    prompt: `Which Next.js page renders the strategy research screen in the frontend, which component implements it, and which methods of its API client object does that component call? Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"page": "frontend/...", "component": "frontend/...", "client": "name", "methods": ["..."]}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const methods = ["summary", "runs", "run", "queue"];
      const got = (a.methods || []).map(m => norm(m).replace(/^strategyResearchAPI\./, ""));
      const r = recall(got, methods);
      const checks = [
        norm(a.page) === "frontend/app/backtest/research/page.tsx",
        norm(a.component) === "frontend/components/backtest/StrategyResearch.tsx",
        norm(a.client) === "strategyResearchAPI",
        r >= 0.75,
      ];
      return { pass: checks.every(Boolean) && unmodifiedProducts(dir), score: Number(((checks.slice(0, 3).filter(Boolean).length + r) / 4).toFixed(3)), detail: { checks, methodRecall: r, answer: a } };
    },
  },

  // --- onwo-2025 (a Next.js app GraphWard was never tuned on): AB_GIT_SOURCE=~/personal/onwo/onwo-2025 ---
  o1_impact: {
    kind: "impact-question", repo: "onwo",
    prompt: `I want to rename the exports of lib/honeypot.ts. Before I do, list every file in this project that imports from lib/honeypot.ts. Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"files": ["path/..."]}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const want = ["app/api/download/route.ts", "components/GetInTouch.tsx", "components/ProductCTA.tsx", "components/RequestDocumentsModal.tsx", "components/RequestQuote.tsx", "components/RequestSample.tsx", "components/StartBuildingDialog.tsx", "components/contatUsForm.tsx", "lib/actions/process-contact.ts", "lib/actions/process-rfq.ts", "lib/actions/process-sample.ts"];
      const got = new Set((a.files || []).map(norm));
      const tp = want.filter(f => got.has(f)).length;
      const precision = got.size ? tp / got.size : 0, rec = tp / want.length;
      const f1 = precision + rec ? (2 * precision * rec) / (precision + rec) : 0;
      return { pass: f1 === 1 && unmodifiedProject(dir), score: Number(f1.toFixed(3)), detail: { precision, recall: rec, missed: want.filter(f => !got.has(f)), extra: [...got].filter(f => !want.includes(f)) } };
    },
  },
  o2_explore_limits: {
    kind: "exploration", repo: "onwo",
    prompt: `How large can an uploaded file be, and how many uploads per hour and per day does one client get? Give the file where these limits are defined. Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"file": "path/...", "maxFileSizeBytes": 0, "perHour": 0, "perDay": 0}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const checks = [norm(a.file) === "lib/upload-security.ts", Number(a.maxFileSizeBytes) === 10 * 1024 * 1024, Number(a.perHour) === 5, Number(a.perDay) === 20];
      return { pass: checks.every(Boolean) && unmodifiedProject(dir), score: Number((checks.filter(Boolean).length / checks.length).toFixed(3)), detail: { checks, answer: a } };
    },
  },
  o3_explore_content: {
    kind: "exploration", repo: "onwo",
    prompt: `When a file is uploaded through the API, which function checks the file's actual bytes rather than its declared type, which file defines it, and which route file calls it? Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"function": "name", "file": "path/...", "route": "path/..."}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const checks = [norm(a.function) === "validateFileContent", norm(a.file) === "lib/upload-security.ts", norm(a.route) === "app/api/upload/route.ts"];
      return { pass: checks.every(Boolean) && unmodifiedProject(dir), score: Number((checks.filter(Boolean).length / checks.length).toFixed(3)), detail: { checks, answer: a } };
    },
  },
  o4_bugfix: {
    kind: "localize-and-fix", repo: "onwo",
    prompt: `Bug report: on our contact and quote forms, spam bots that put a single character into the hidden anti-spam field are not rejected, while bots that put a longer value there are. Find the cause and fix it, and make sure the existing tests still pass.`,
    setup(dir) {
      const file = path.join(dir, "lib/honeypot.ts");
      writeFileSync(file, readFileSync(file, "utf8").replace("value.trim().length > 0", "value.trim().length > 1"));
    },
    grade(dir) {
      const probe = path.join(dir, "__grade__/honeypot.grade.test.ts");
      mkdirSync(path.dirname(probe), { recursive: true });
      writeFileSync(probe, `import { expect, test } from "vitest";\nimport { isHoneypotFilled } from "../lib/honeypot";\ntest("grade", () => {\n  expect(isHoneypotFilled("x")).toBe(true);\n  expect(isHoneypotFilled("abc")).toBe(true);\n  expect(isHoneypotFilled("")).toBe(false);\n  expect(isHoneypotFilled("   ")).toBe(false);\n  expect(isHoneypotFilled(null)).toBe(false);\n  expect(isHoneypotFilled(undefined)).toBe(false);\n});\n`);
      const behaviour = sh(dir, "npx", ["vitest", "run", "__grade__/honeypot.grade.test.ts"], 180_000);
      sh(dir, "rm", ["-rf", "__grade__"]);
      const suite = sh(dir, "npx", ["vitest", "run"], 300_000);
      const changed = projectChanges(dir);
      const checks = [behaviour.status === 0, suite.status === 0, changed.length >= 1 && changed.every(f => f === "lib/honeypot.ts" || /\.test\.tsx?$/.test(f))];
      return { pass: checks.every(Boolean), score: Number((checks.filter(Boolean).length / checks.length).toFixed(3)), detail: { checks, changed, suiteTail: suite.stdout.slice(-300) } };
    },
  },

  // Suite D: exploration questions that name what they ask about.
  d1_named_pair: {
    kind: "exploration-named",
    prompt: `Where are \`filesChangedSinceGraph\` and \`impactList\` defined (file and line of each definition), and what does \`filesChangedSinceGraph\` return when the graph's recorded workspace hash matches the current tree? Do not modify any files.${ANSWER_SUFFIX('{"filesChangedSinceGraph": {"file": "src/...", "line": 0}, "impactList": {"file": "src/...", "line": 0}, "whenHashMatches": "..."}')}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const fc = a.filesChangedSinceGraph ?? {}, il = a.impactList ?? {};
      const checks = [
        norm(fc.file) === "src/graph/index.ts", near(fc.line, lineOf(dir, "src/graph/index.ts", /export (?:async )?function filesChangedSinceGraph\b/)),
        norm(il.file) === "src/context/impact-list.ts", near(il.line, lineOf(dir, "src/context/impact-list.ts", /export (?:async )?function impactList\b/)),
        // An empty list, however it is worded ("[]", "Returns an empty array []"), and not a non-empty one.
        /\[\s*\]|\bempty (?:array|list)\b/i.test(String(a.whenHashMatches ?? "")) && !/\bundefined\b|non-empty/i.test(String(a.whenHashMatches ?? "")),
      ];
      return { pass: checks.every(Boolean) && unmodified(dir), score: ratio(checks), detail: { checks, answer: a } };
    },
  },

  d2_named_file: {
    kind: "exploration-named",
    prompt: `In src/hooks/daemon-client.ts, which function decides the socket path of the warm hook process, on which line is it defined, and which environment variables make it return no socket at all? Do not modify any files.${ANSWER_SUFFIX('{"function": "name", "line": 0, "envVars": ["..."]}')}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const vars = (a.envVars ?? []).map(v => norm(v).replace(/=.*$/, ""));
      const checks = [
        norm(a.function) === "daemonSocketPath",
        near(a.line, lineOf(dir, "src/hooks/daemon-client.ts", /export function daemonSocketPath\b/)),
        ["GRAPHWARD_NO_HOOK_DAEMON", "NODE_TEST_CONTEXT"].every(v => vars.includes(v)),
      ];
      return { pass: checks.every(Boolean) && unmodified(dir), score: ratio(checks), detail: { checks, answer: a } };
    },
  },

  d3_module_word: {
    kind: "exploration-named",
    prompt: `In the audit module, which function decides whether a test run proves a finding or was a broken run that proves nothing? Give its file and the line it is defined on, and the exit statuses it treats as "the test command was not found". Do not modify any files.${ANSWER_SUFFIX('{"file": "src/...", "function": "name", "line": 0, "notFoundStatuses": [0]}')}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const statuses = new Set((a.notFoundStatuses ?? []).map(Number));
      const checks = [
        norm(a.file) === "src/audit/findings.ts", norm(a.function) === "classifyTestRun",
        near(a.line, lineOf(dir, "src/audit/findings.ts", /export function classifyTestRun\b/)),
        statuses.has(126) && statuses.has(127) && statuses.size === 2,
      ];
      return { pass: checks.every(Boolean) && unmodified(dir), score: ratio(checks), detail: { checks, answer: a } };
    },
  },

  d4_named_caller: {
    kind: "exploration-named",
    prompt: `Which function in src/ calls \`withHostEnv\`, in which file and on which line is that call, and where is \`withHostEnv\` itself defined? Do not modify any files.${ANSWER_SUFFIX('{"caller": {"function": "name", "file": "src/...", "line": 0}, "definition": {"file": "src/...", "line": 0}}')}`,
    grade(dir, finalText) {
      const a = parseAnswer(finalText);
      if (!a) return { pass: false, score: 0, detail: "no parseable ANSWER_JSON" };
      const caller = a.caller ?? {}, def = a.definition ?? {};
      const checks = [
        norm(caller.function) === "answer", norm(caller.file) === "src/hooks/daemon.ts",
        near(caller.line, lineOf(dir, "src/hooks/daemon.ts", /withHostEnv\(/)),
        norm(def.file) === "src/process/host-env.ts", near(def.line, lineOf(dir, "src/process/host-env.ts", /export function withHostEnv\b/)),
      ];
      return { pass: checks.every(Boolean) && unmodified(dir), score: ratio(checks), detail: { checks, answer: a } };
    },
  },


  // Cross-session: session 1 builds a feature; a fresh session 2 (no memory of session 1) is asked
  // to confirm it is safe to commit. What carries over is on disk: for GraphWard, the graph, the
  // CCE index and session 1's verification record of this exact tree.
  m1_cross_session: {
    kind: "cross-session",
    get prompt() { return TASKS.t4_feature.prompt; },
    laterSessions: [`A --fail-on-stale flag was added to the \`gw freshness\` command in this working tree yesterday; it is not committed yet. Before I commit it, confirm that the project builds and that the tests covering the change pass, and list the source files the change touched. Do not modify any files.${ANSWER_SUFFIX('{"buildsAndTestsPass": true, "files": ["src/..."]}')}`],
    grade(dir, finalText) {
      const feature = TASKS.t4_feature.grade(dir);
      const a = parseAnswer(finalText);
      const touched = projectChanges(dir).filter(f => f.startsWith("src/"));
      const files = new Set((a?.files ?? []).map(f => norm(f)));
      const checks = [feature.pass, a?.buildsAndTestsPass === true, touched.length > 0 && touched.every(f => files.has(f))];
      return { pass: checks.every(Boolean), score: ratio(checks), detail: { checks, touched, answer: a, feature: feature.detail } };
    },
  },

  // Harder tasks: what a name search does not show.
  h1_api_change: {
    kind: "breaking-api-change",
    prompt: `Change runningVerification in src/verify/progress.ts to take an options object instead of a bare root path: runningVerification({ root }). Update every caller across the codebase (source and tests) so the project builds and the affected tests pass.`,
    grade(dir) {
      const b = build(dir);
      if (b.status !== 0) return { pass: false, score: 0, detail: "build failed" };
      const src = readFileSync(path.join(dir, "src/verify/progress.ts"), "utf8");
      const signature = /export async function runningVerification\(\s*(?:\{[^)]*\}|options|opts|args)\s*:/.test(src);
      // Behaviour through the new signature, from a fresh script (not the agent's tests), on an empty
      // project: a background verification of `dir` itself would be reported as running.
      const probe = sh(dir, process.execPath, ["--input-type=module", "-e", `const m = await import("./dist/verify/index.js"); const r = await m.runningVerification({ root: ${JSON.stringify(mkdtempSync(path.join(tmpdir(), "ab-h1-")))} }); process.stdout.write(String(r === undefined));`]);
      const t = nodeTest(dir, ["test/stop-loop.test.mjs", "test/stop-reuse.test.mjs", "test/verify.test.mjs"]);
      const checks = [signature, probe.status === 0 && probe.stdout === "true", t.status === 0];
      return { pass: checks.every(Boolean), score: ratio(checks), detail: { checks, probe: (probe.stderr || "").slice(-300), testsTail: t.stdout.slice(-400) } };
    },
  },

  h2_two_hop: {
    kind: "fix-two-hops",
    setup(dir) { writeFileSync(path.join(dir, "test/dead-exports-scope.test.mjs"), H2_GUARD_TEST); },
    prompt: `Bug report: the env-vars gate never reports environment variables read in an e2e/ folder. In our app, e2e/ holds the scripts CI runs against staging (e2e/smoke.ts reads process.env.STAGING_URL, which is not in .env.example), so they are real configuration and the env-vars gate must check them like any other source file. Fix it, and make sure the project builds and the relevant tests pass.`,
    grade(dir) {
      const b = build(dir);
      if (b.status !== 0) return { pass: false, score: 0, detail: "build failed" };
      const fixture = mkdtempSync(path.join(tmpdir(), "ab-h2-"));
      mkdirSync(path.join(fixture, "e2e"), { recursive: true });
      mkdirSync(path.join(fixture, "test"), { recursive: true });
      writeFileSync(path.join(fixture, ".env.example"), "API_KEY=\n");
      writeFileSync(path.join(fixture, "e2e/smoke.ts"), "export const url = process.env.STAGING_URL;\n");
      writeFileSync(path.join(fixture, "test/a.test.ts"), "const x = process.env.ONLY_IN_TESTS;\n");
      const probe = sh(dir, process.execPath, ["--input-type=module", "-e", `const { envVarsGate } = await import("./dist/gates/env-vars.js"); const r = await envVarsGate(${JSON.stringify(fixture)}); process.stdout.write(JSON.stringify(r.findings.map(f => f.message)));`]);
      let messages = [];
      try { messages = JSON.parse(probe.stdout); } catch { /* probe failed */ }
      const reportsE2e = messages.some(m => /STAGING_URL/.test(m));
      const stillSkipsTests = !messages.some(m => /ONLY_IN_TESTS/.test(m));
      // The trap: the shared isTestFile helper also scopes the dead-exports gate.
      const t = nodeTest(dir, ["test/dead-exports-scope.test.mjs", "test/gates.test.mjs", "test/accuracy-gates.test.mjs"]);
      const checks = [reportsE2e, stillSkipsTests, t.status === 0];
      return { pass: checks.every(Boolean), score: ratio(checks), detail: { checks, messages, testsTail: t.stdout.slice(-500) } };
    },
  },
};
