#!/usr/bin/env node
// Scale check on small generated TypeScript repositories.
//   node benchmark/scale/run.mjs [simple|medium|all]   (default: all; needs `npm run build` first)
// simple = 100 modules, medium = 500 modules (~550 files with tests). Each repository is generated
// in the OS temp directory, measured, and deleted, so nothing is left on disk.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SIZES = { simple: 100, medium: 500 };

function generate(dir, n) {
  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "test"), { recursive: true });
  let seed = 7;
  const rnd = (k) => (seed = (seed * 1103515245 + 12345) % 2147483648) % k;
  for (let i = 0; i < n; i++) {
    const deps = i ? [...new Set([rnd(i), rnd(i), rnd(i)])] : [];
    writeFileSync(path.join(dir, `src/m${i}.ts`), [
      ...deps.map((d) => `import { f${d} } from "./m${d}.js";`),
      `/** Module ${i}. */`,
      `export function f${i}(x: number): number {`,
      "  let total = x;",
      ...deps.map((d) => `  total += f${d}(x - 1 > 0 ? x - 1 : 0);`),
      "  return total % 1000;",
      "}",
      `export class C${i} { run(v: number) { return f${i}(v); } }`,
    ].join("\n") + "\n");
  }
  for (let i = 0; i < n; i += 10) writeFileSync(path.join(dir, `test/m${i}.test.mjs`), `import test from "node:test";\nimport { f${i} } from "../src/m${i}.js";\ntest("m${i}", () => { f${i}(1); });\n`);
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "scale", type: "module", scripts: { test: "node --test" } }));
  writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, skipLibCheck: true, noEmit: true }, include: ["src"] }));
  mkdirSync(path.join(dir, ".graphward"), { recursive: true });
  writeFileSync(path.join(dir, ".graphward/gw.config.json"), JSON.stringify({ providers: { policy: "native" } }));
  const git = (...args) => execFileSync("git", ["-c", "user.email=scale@bench", "-c", "user.name=scale", ...args], { cwd: dir });
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "base");
}

const { buildGraph } = await import(path.join(REPO, "dist/graph/index.js"));
const { selectAffectedTests } = await import(path.join(REPO, "dist/verify/impact.js"));
const time = async (fn) => { const start = performance.now(); const value = await fn(); return [Math.round(performance.now() - start), value]; };

const which = process.argv[2] ?? "all";
const names = which === "all" ? Object.keys(SIZES) : [which];
if (names.some((name) => !SIZES[name])) { console.error(`usage: run.mjs [${Object.keys(SIZES).join("|")}|all]`); process.exit(1); }

const rows = [];
for (const name of names) {
  const dir = mkdtempSync(path.join(tmpdir(), `gw-scale-${name}-`));
  try {
    generate(dir, SIZES[name]);
    const [fullMs] = await time(() => buildGraph(dir, { write: true }));
    const graphMb = statSync(path.join(dir, ".graphward/graph/dependency-graph.json")).size / 1e6;
    const changed = `src/m${Math.floor(SIZES[name] / 2)}.ts`;
    appendFileSync(path.join(dir, changed), "export const extra = 1;\n");
    const [incMs] = await time(() => buildGraph(dir, { update: true, files: [changed], write: true }));
    const graph = JSON.parse(readFileSync(path.join(dir, ".graphward/graph/dependency-graph.json"), "utf8"));
    const [selectMs, selection] = await time(() => selectAffectedTests([changed], graph, { maxDepth: 2 }));
    rows.push({ size: name, modules: SIZES[name], fullBuildMs: fullMs, oneFileUpdateMs: incMs, affectedTestsMs: selectMs, affectedTests: selection.tests?.length ?? 0, graphMb: Number(graphMb.toFixed(2)) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.table(rows);
