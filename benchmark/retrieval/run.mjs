#!/usr/bin/env node
// Model-free retrieval check for the per-prompt context pack: no tokens, about a minute.
//   node benchmark/retrieval/run.mjs [--split heldout|tune|all] [--misses] [--json] [--corpus file] [--root repo]
// Needs `npm run build` first (it reads dist/context/prompt-context.js). Ranking is native only,
// so results do not depend on whether the CCE index is installed or warm.
// Caveat: the pack is built on today's code, where each change has already been made. The scores
// compare ranking versions with each other; they are not the recall an agent saw at the time.
//   recall   share of the expected files that appear among the pack's pointers
//   hit@1    the first pointer is an expected file
//   any      at least one expected file is in the pack
//   precision share of the pack's files that were expected
//   mrr      1 / rank of the first expected file (0 when none)
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const args = process.argv.slice(2);
const value = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const split = value("--split", "heldout");
const corpusFile = path.resolve(value("--corpus", path.join(HERE, "corpus.json")));
const root = path.resolve(value("--root", REPO));

const corpus = JSON.parse(readFileSync(corpusFile, "utf8"));
const heldOut = corpus.items.filter(item => item.split === "heldout");
const hash = createHash("sha256").update(JSON.stringify(heldOut.map(({ id, prompt, expected }) => [id, prompt, expected]))).digest("hex");
if (hash !== corpus.heldOut.sha256) {
  console.error(`The held-out half changed (sha256 ${hash.slice(0, 12)}… vs frozen ${corpus.heldOut.sha256.slice(0, 12)}…). Add new items to the tune half instead.`);
  process.exit(2);
}
const { buildPromptContext } = await import(pathToFileURL(path.join(REPO, "dist/context/prompt-context.js")).href);

const results = [];
for (const item of corpus.items) {
  const started = Date.now();
  const pack = await buildPromptContext(root, item.prompt, { nativeOnly: true, cceDeadlineMs: 500 }).catch(() => undefined);
  const files = [...new Set((pack?.pointers ?? []).map(pointer => pointer.path))];
  const expected = new Set(item.expected);
  const found = files.filter(file => expected.has(file));
  const first = files.findIndex(file => expected.has(file));
  results.push({
    id: item.id, split: item.split, prompt: item.prompt, expected: item.expected, files,
    recall: found.length / expected.size, hit1: first === 0 ? 1 : 0, any: found.length ? 1 : 0,
    precision: files.length ? found.length / files.length : 0, mrr: first >= 0 ? 1 / (first + 1) : 0, ms: Date.now() - started,
  });
}

const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
const summary = name => {
  const rs = results.filter(r => name === "all" || r.split === name);
  return { split: name, n: rs.length, recall: mean(rs.map(r => r.recall)), hit1: mean(rs.map(r => r.hit1)), any: mean(rs.map(r => r.any)), precision: mean(rs.map(r => r.precision)), mrr: mean(rs.map(r => r.mrr)), msPerItem: Math.round(mean(rs.map(r => r.ms))) };
};
// While tuning (--split tune) the held-out numbers stay hidden, so they remain a clean check.
const rows = (split === "tune" ? ["tune"] : ["tune", "heldout", "all"]).map(summary);
if (args.includes("--json")) {
  if (split === "tune") { console.log(JSON.stringify({ rows, results: results.filter(r => r.split === "tune") }, null, 2)); process.exit(0); } console.log(JSON.stringify({ corpus: path.relative(REPO, corpusFile), rows, results }, null, 2)); process.exit(0); }
const pct = x => `${(x * 100).toFixed(0)}%`;
console.log(`Retrieval corpus ${corpus.repo} (${corpus.items.length} items), native ranking, root ${root}`);
console.log("| Split | n | Recall | Hit@1 | Any hit | Precision | MRR | ms/item |\n|---|---|---|---|---|---|---|---|");
for (const row of rows) console.log(`| ${row.split} | ${row.n} | ${pct(row.recall)} | ${pct(row.hit1)} | ${pct(row.any)} | ${pct(row.precision)} | ${row.mrr.toFixed(2)} | ${row.msPerItem} |`);
if (args.includes("--misses")) {
  console.log(`\nMisses (${split}): items whose pack holds none of the expected files`);
  for (const r of results.filter(r => (split === "all" || r.split === split) && !r.any)) console.log(`- ${r.id} "${r.prompt}"\n  expected ${r.expected.join(", ")}\n  got      ${r.files.join(", ") || "(no pack)"}`);
}
