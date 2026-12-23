#!/usr/bin/env node
// Builds the retrieval corpus from a repository's own history: each commit's subject is a request,
// and the source files it changed are what a context pack for that request should point at.
//   node benchmark/retrieval/build-corpus.mjs [repo] [--out file]
// Defaults: this repository, benchmark/retrieval/corpus.json. Point --out at a scratch folder for a
// private repository: the corpus quotes commit subjects.
// Only commits that change 1–4 non-test source files that still exist, with a subject that says
// what changed (not a version bump, merge or release), are kept. Conventional-commit prefixes
// ("fix(triage): ") are dropped: a user would not name the module that way.
// The split comes from a hash of the commit id: about one item in three is held out.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const out = outIndex >= 0 ? path.resolve(args[outIndex + 1]) : path.join(HERE, "corpus.json");
const repo = path.resolve(args.find((arg, index) => !arg.startsWith("--") && index !== outIndex + 1) ?? path.resolve(HERE, "../.."));

const SOURCE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|cs|php|swift|scala)$/;
const TEST = /(?:\.test\.|\.spec\.|_test\.|(?:^|\/)(?:tests?|__tests__|spec)\/)|(?:^|\/)test_[^/]+\.py$/;
const SKIP_PATH = /^(?:benchmark|docs|scripts|examples?|fixtures?|dist|build|node_modules|\.graphward|\.claude)\//;
const SKIP_SUBJECT = /^(?:merge|revert|release|bump|version|v?\d+\.\d+|wip\b)|\b(?:bump version|changelog|typo in readme)\b/i;

const log = execFileSync("git", ["log", "--no-merges", "--format=%x1e%H%x1f%s", "--name-only"], { cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const items = [];
for (const block of log.split("\x1e").slice(1)) {
  const [head, ...rest] = block.split("\n");
  const [hash, rawSubject] = head.split("\x1f");
  const files = rest.map(line => line.trim()).filter(Boolean).filter(file => SOURCE.test(file) && !TEST.test(file) && !SKIP_PATH.test(file) && !file.endsWith(".d.ts"));
  if (files.length < 1 || files.length > 4 || !files.every(file => existsSync(path.join(repo, file)))) continue;
  const subject = rawSubject.replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, "").trim();
  if (subject.length < 25 || SKIP_SUBJECT.test(rawSubject) || /^(?:chore|docs|style|ci|build|release|test|bench)\b/i.test(rawSubject)) continue;
  const id = hash.slice(0, 10);
  const split = parseInt(createHash("sha256").update(id).digest("hex").slice(0, 4), 16) % 3 === 0 ? "heldout" : "tune";
  items.push({ id, split, prompt: subject, expected: files.sort() });
}
const heldOut = items.filter(item => item.split === "heldout");
const corpus = {
  description: "Retrieval corpus: a commit subject as the request, the non-test source files it changed as the expected pack files. Built by build-corpus.mjs; the held-out half is frozen by its hash.",
  repo: path.basename(repo),
  head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
  heldOut: { sha256: createHash("sha256").update(JSON.stringify(heldOut.map(({ id, prompt, expected }) => [id, prompt, expected]))).digest("hex"), count: heldOut.length },
  items,
};
writeFileSync(out, JSON.stringify(corpus, null, 2) + "\n");
console.log(`${items.length} items (${items.length - heldOut.length} tune, ${heldOut.length} held out) → ${out}`);
