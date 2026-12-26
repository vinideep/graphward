import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseCceSearchOutput, runCceIndex, searchCodeContext } from "../dist/providers/cce.js";
import { computeProviderSourceSnapshot } from "../dist/providers/workspace.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");

test("CCE parser accepts human and JSON result formats", () => {
  assert.deepEqual(parseCceSearchOutput("1. src/auth.ts:12-24 function login\n2) test/auth.test.ts:4"), [
    { path: "src/auth.ts", startLine: 12, endLine: 24 },
    { path: "test/auth.test.ts", startLine: 4, endLine: 4 },
  ]);
  assert.deepEqual(parseCceSearchOutput(JSON.stringify({ results: [{ file: "src/api.ts", start_line: 3, end_line: 8, score: 0.9 }] })), [
    { path: "src/api.ts", startLine: 3, endLine: 8, score: 0.9 },
  ]);
});

async function indexedFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ei-cce-"));
  const provider = path.join(root, ".graphward", "providers");
  const content = "export function authenticate(token: string) {\n  return token.length > 0;\n}\n";
  await mkdir(path.join(root, "src"), { recursive: true });
  await mkdir(path.join(provider, "cce", "project"), { recursive: true });
  await mkdir(path.join(provider, "cce", "project", "workspace", "src"), { recursive: true });
  await mkdir(path.join(provider, "cce", "project", "storage"), { recursive: true });
  await writeFile(path.join(root, "src", "auth.ts"), content);
  await writeFile(path.join(provider, "cce", "project", "workspace", "src", "auth.ts"), content);
  const sourceSnapshot = await computeProviderSourceSnapshot(root);
  await writeFile(path.join(provider, "cce", "run.json"), JSON.stringify({
    schemaVersion: 1,
    projectRoot: await import("../dist/providers/workspace.js").then(m=>m.toCanonicalPath(root)),
    provider: "cce",
    providerVersion: "0.4.25",
    generatedAt: new Date().toISOString(),
    workspaceHash: sourceSnapshot.workspaceHash,
    sourceHashes: { "src/auth.ts": digest(content) },
    indexedPath: path.join(provider, "cce", "project", "workspace"),
    storagePath: path.join(provider, "cce", "project", "storage"),
  }));
  return { root, provider, content };
}

test("CCE retrieval overfetches but returns only current GraphWard-approved source spans", async () => {
  const fx = await indexedFixture();
  const calls = [];
  const runner = async (request) => {
    calls.push(request);
    if (request.args?.[0] === "--version") { await mkdir(path.dirname(request.command),{recursive:true}); await writeFile(request.command,"pinned cce test binary"); return { command: request.command, args: request.args, exitCode: 0, stdout: "cce 0.4.25", stderr: "", timedOut: false }; }
    if (request.args?.[0] === "search") {
      return { command: request.command, args: request.args, exitCode: 0, stdout: "1. src/auth.ts:1-3\n2. ../../../../outside.ts:1-5\n", stderr: "", timedOut: false };
    }
    return { command: request.command, args: request.args ?? [], exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
  };
  const result = await searchCodeContext(fx.root, "authenticate token", ["src"], { topK: 5, runner, providerHome: path.join(fx.root, "provider-home") });
  assert.equal(result.provider, "cce");
  assert.equal(result.fallbackUsed, false);
  assert.equal(result.chunks.length, 1);
  assert.equal(result.chunks[0].path, "src/auth.ts");
  assert.equal(result.chunks[0].content, fx.content.trimEnd());
  assert.ok(result.scopeRejected > 0);
  assert.ok(calls.find((call) => call.args?.[0] === "search").args.includes("40"), "small requests should overfetch for scope filtering");
});

test("stale CCE hits are rejected and native scoped retrieval takes over", async () => {
  const fx = await indexedFixture();
  await writeFile(path.join(fx.root, "src", "auth.ts"), "export const authenticate = () => true;\n");
  const runner = async (request) => request.args?.[0] === "--version"
    ? { command: request.command, args: request.args, exitCode: 0, stdout: "cce 0.4.25", stderr: "", timedOut: false }
    : { command: request.command, args: request.args ?? [], exitCode: 0, stdout: "1. src/auth.ts:1\n", stderr: "", timedOut: false };
  const result = await searchCodeContext(fx.root, "authenticate", ["src"], { runner, providerHome: path.join(fx.root, "provider-home") });
  assert.equal(result.provider, "native");
  assert.equal(result.fallbackUsed, true);
  assert.match(result.message, /stale/);
  assert.equal(result.chunks[0].path, "src/auth.ts");
  assert.equal(result.chunks[0].provider, "native");
});

test("CCE initialization occurs only in the provider sandbox, never in the source repository", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ei-cce-init-"));
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "src", "main.ts"), "export const main = true;\n");
  const calls = [];
  const runner = async (request) => {
    calls.push(request);
    if (request.args?.[0] === "--version") return { command: request.command, args: request.args, exitCode: 0, stdout: "cce 0.4.25", stderr: "", timedOut: false };
    return { command: request.command, args: request.args ?? [], exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
  };
  const result = await runCceIndex(root, { runner, providerHome: path.join(root, "provider-home") });
  assert.equal(result.ok, true);
  const index = calls.find((call) => call.args?.[0] === "index");
  assert.equal(calls.some((call) => call.args?.[0] === "init"), false, "GraphWard must not let CCE install competing hooks/MCP instructions");
  assert.notEqual(path.resolve(index.cwd), path.resolve(root));
  assert.match(index.cwd, /\.graphward[\\/]providers[\\/]cce[\\/]project$/);
  assert.equal(index.env.CCE_EMBED_BACKEND, "fastembed");
  assert.match(index.env.CCE_FASTEMBED_CACHE_PATH, /provider-home[\\/]cce[\\/]models$/);
  const config = await readFile(path.join(index.cwd, ".context-engine.yaml"), "utf8");
  assert.match(config, /storage:\n  path:/);
  assert.match(config, /watch: false/);
  assert.ok(index.args.includes("--full"));
  assert.ok(index.args.includes("--path"));
  assert.match(index.args[index.args.indexOf("--path") + 1], /\.graphward[\\/]providers[\\/]cce[\\/]project[\\/]workspace$/);
  const manifest = JSON.parse(await readFile(path.join(root, ".graphward", "providers", "cce", "run.json"), "utf8"));
  assert.equal(manifest.sourceHashes["src/main.ts"], digest("export const main = true;\n"));
  assert.match(manifest.storagePath, /\.graphward[\\/]providers[\\/]cce[\\/]project[\\/]storage$/);
});

test("a note saved while CCE indexes does not discard the index", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ei-cce-midrun-"));
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "src", "main.ts"), "export const main = true;\n");
  await writeFile(path.join(root, "src", "gone.ts"), "export const gone = true;\n");
  await writeFile(path.join(root, "release.md"), "before\n");
  let edit = true;
  const runner = async (request) => {
    if (request.args?.[0] === "index" && edit) {
      await writeFile(path.join(root, "release.md"), "after\n");
      await writeFile(path.join(root, "src", "new.ts"), "export const added = true;\n");
      await rm(path.join(root, "src", "gone.ts"));
    }
    return { command: request.command, args: request.args ?? [], exitCode: 0, stdout: request.args?.[0] === "--version" ? "cce 0.4.25" : "ok", stderr: "", timedOut: false };
  };
  await mkdir(path.join(root, ".graphward", "providers", "cce", "project", "storage"), { recursive: true });
  const run = () => runCceIndex(root, { runner, providerHome: path.join(root, "provider-home") });
  const recorded = async () => Object.keys(JSON.parse(await readFile(path.join(root, ".graphward", "providers", "cce", "run.json"), "utf8")).sourceHashes).filter(file => !file.startsWith(".")).sort();
  const first = await run();
  assert.equal(first.ok, true);
  assert.deepEqual(first.changed, ["release.md", "src/gone.ts", "src/new.ts"]);
  assert.deepEqual(await recorded(), ["src/main.ts"]);
  edit = false;
  assert.deepEqual((await run()).changed, [], "the next update indexes them");
  assert.deepEqual(await recorded(), ["release.md", "src/main.ts", "src/new.ts"]);
  assert.match((await run()).message, /indexing skipped/);
});

test("the CCE mirror's source copies are removed after indexing and restored for the next index", async () => {
  const { readdir } = await import("node:fs/promises");
  const root = await mkdtemp(path.join(os.tmpdir(), "ei-cce-prune-"));
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "src", "main.ts"), "export const main = true;\n");
  await writeFile(path.join(root, "src", "main.test.ts"), "import { main } from './main';\n");
  const workspace = path.join(root, ".graphward", "providers", "cce", "project", "workspace");
  const seen = [];
  const runner = async (request) => {
    if (request.args?.[0] === "index") seen.push((await readdir(path.join(workspace, "src"))).sort());
    if (request.args?.[0] === "--version") return { command: request.command, args: request.args, exitCode: 0, stdout: "cce 0.4.25", stderr: "", timedOut: false };
    return { command: request.command, args: request.args ?? [], exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
  };
  assert.equal((await runCceIndex(root, { runner, providerHome: path.join(root, "provider-home") })).ok, true);
  // Test runners (vitest, jest) and `**/*.ts` tsconfigs do not skip .graphward/: no copies may remain.
  assert.deepEqual(await readdir(workspace), [".gw-source-manifest.json"]);
  await writeFile(path.join(root, "src", "main.ts"), "export const main = false;\n");
  assert.equal((await runCceIndex(root, { runner, providerHome: path.join(root, "provider-home"), force: true })).ok, true);
  assert.deepEqual(seen, [["main.test.ts", "main.ts"], ["main.test.ts", "main.ts"]], "every index sees the whole source, unchanged files included");
  assert.deepEqual(await readdir(workspace), [".gw-source-manifest.json"]);
});
