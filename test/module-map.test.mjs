/**
 * The module map is generated from the dependency graph with every graph build, so it never goes
 * stale the way the hand-written map did.
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { generateBrief } from "../dist/brief/index.js";
import { MODULE_MAP_DOCUMENT, leadingPurpose } from "../dist/brief/module-map.js";
import { computeFreshness } from "../dist/freshness/index.js";

test("the purpose is the first sentence of the comment that opens a file", () => {
  assert.equal(leadingPurpose("/**\n * Parses config files. Second sentence.\n */\nexport {}"), "Parses config files.");
  assert.equal(leadingPurpose("#!/usr/bin/env node\n// Runs the CLI.\n// More.\nmain();"), "Runs the CLI.");
  assert.equal(leadingPurpose('"""Loads the index.\n\nDetails."""\nimport os'), "Loads the index.");
  assert.equal(leadingPurpose("# Shell helpers for CI\nset -e"), "Shell helpers for CI");
  assert.equal(leadingPurpose("import x from 'y';\n/** Not leading. */"), undefined);
  assert.equal(leadingPurpose("/* eslint-disable no-console */\nfoo()"), undefined);
  assert.equal(leadingPurpose("// Copyright 2026 Example Inc.\nfoo()"), undefined);
  assert.ok(leadingPurpose(`/** ${"word ".repeat(60)}*/`).length <= 120);
});

test("the map lists each module's purpose, importers, covering tests and exports, and stays fresh", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "gw-module-map-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (rel, content) => { await mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await writeFile(path.join(root, rel), content); };
  await write("package.json", "{}");
  await write("src/a.ts", "/** Adds numbers. */\nexport const add = 1;\n");
  await write("src/b.ts", "import { add } from './a';\n");
  await write("test/a.test.mjs", "import '../src/a';\n");
  const module = (file, extra = {}) => ({ id: `module:${file.replace(/\.[^.]+$/, "")}`, kind: "module", label: file, path: file, evidence: [file], metadata: extra });
  await write(".graphward/graph/dependency-graph.json", JSON.stringify({
    schemaVersion: "1.0", graphType: "dependency", scope: "fixture", generatedAt: "2026-12-02T00:00:00.000Z", unknowns: [],
    nodes: [module("src/a.ts"), module("src/b.ts"), module("test/a.test.mjs", { isTest: true }),
      { id: "symbol:src/a#add", kind: "symbol", label: "add", path: "src/a", evidence: ["src/a.ts:2"], metadata: { exported: true } }],
    edges: [
      { from: "module:src/b", to: "module:src/a", relation: "imports", evidence: [], metadata: {} },
      { from: "module:test/a.test", to: "module:src/a", relation: "imports", evidence: [], metadata: {} },
    ],
  }));
  await generateBrief(root);
  const map = await readFile(path.join(root, MODULE_MAP_DOCUMENT), "utf8");
  assert.match(map, /^- `a\.ts` — Adds numbers\. \(1 importer; tests: `test\/a\.test\.mjs`; exports add\)$/m);
  assert.match(map, /^- `b\.ts` \(0 importers\)$/m);
  assert.doesNotMatch(map, /a\.test\.mjs` \(/, "tests are not listed as modules");
  const score = (await computeFreshness(root)).scores.find(item => item.docPath === MODULE_MAP_DOCUMENT);
  assert.ok(score.score >= 60, `module map scored ${score.score}`);
});
