import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildGraph, graphNeedsRebuild, whoCalls } from "../dist/graph/index.js";
import { detectCheckCommands, planAffectedRun, requiredCheckCommands, runVerification } from "../dist/verify/index.js";
import { delegatesToPackages, PackageImports, projectPackages } from "../dist/workspaces.js";

async function project(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "gw-monorepo-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof content === "string" ? content : JSON.stringify(content));
  }
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root });
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "init");
  return root;
}
const imports = async root => {
  await buildGraph(root);
  const graph = JSON.parse(await readFile(path.join(root, ".graphward/graph/dependency-graph.json"), "utf8"));
  return graph.edges.filter(edge => edge.relation === "imports").map(edge => `${edge.from.replace("module:", "")} -> ${edge.to.replace("module:", "")}`);
};
const plan = async (root, changed, partial = false) => planAffectedRun(root, await requiredCheckCommands(root), changed, 5, false, [], partial);

/** core is used by web through its built files, as published packages are. */
const workspace = {
  ".gitignore": "node_modules\ndist\n",
  "package.json": { name: "acme", private: true, workspaces: ["packages/*", "apps/*"], scripts: { test: "npm test --workspaces" } },
  "packages/core/package.json": { name: "@acme/core", type: "module", exports: { ".": "./dist/index.js", "./money": { types: "./dist/money.d.ts", default: "./dist/money.js" } }, scripts: { test: "node --test", build: "node build.mjs" } },
  "packages/core/build.mjs": "import { cpSync } from 'node:fs';\ncpSync('src', 'dist', { recursive: true });\n",
  "packages/core/src/index.js": "export { cents } from './money.js';\n",
  "packages/core/src/money.js": "export const cents = x => Math.round(x * 100);\n",
  "packages/core/test/money.test.js": "import test from 'node:test';\nimport { cents } from '../src/money.js';\ntest('cents', () => { if (!Number.isInteger(cents(1.5))) throw new Error('not whole'); });\n",
  "apps/web/package.json": { name: "web", type: "module", scripts: { test: "node --test" }, dependencies: { "@acme/core": "*" } },
  "apps/web/src/cart.js": "import { cents } from '@acme/core';\nexport const total = xs => cents(xs.reduce((a, b) => a + b, 0));\n",
  "apps/web/test/cart.test.js": "import test from 'node:test';\nimport { total } from '../src/cart.js';\ntest('total', () => { if (total([1, 0.5]) !== 150) throw new Error(`got ${total([1, 0.5])}`); });\n",
};

test("imports between packages reach the source file, installed or not", async t => {
  const root = await project(t, workspace);
  assert.ok((await imports(root)).includes("apps/web/src/cart -> packages/core/src/index"));
  // Installed and built: the compiler finds the built file, which is still not where the code is.
  await mkdir(path.join(root, "node_modules/@acme"), { recursive: true });
  await symlink(path.join(root, "packages/core"), path.join(root, "node_modules/@acme/core"), "junction");
  execFileSync(process.execPath, ["build.mjs"], { cwd: path.join(root, "packages/core") });
  assert.ok((await imports(root)).includes("apps/web/src/cart -> packages/core/src/index"));
});

test("calls into another package stay known when the compiler sees it as external", async t => {
  const root = await project(t, {
    ".gitignore": "node_modules\ndist\n", "package.json": { private: true },
    "core/package.json": { name: "@acme/core", main: "dist/index.js", types: "dist/index.d.ts" }, "core/src/index.ts": "export function cents(x: number) { return x; }\n",
    "web/package.json": { name: "web" }, "web/tsconfig.json": { compilerOptions: { module: "esnext", moduleResolution: "bundler" } },
    "web/src/cart.ts": "import { cents } from '@acme/core';\nexport function total(x: number) { return cents(x); }\n",
  });
  const callers = async () => (await whoCalls(root, "cents")).callers.map(item => item.file ?? item.path ?? JSON.stringify(item)).join();
  await buildGraph(root);
  assert.match(await callers(), /web\/src\/cart/, "not installed");
  await mkdir(path.join(root, "core/dist"), { recursive: true });
  await writeFile(path.join(root, "core/dist/index.d.ts"), "export declare function cents(x: number): number;\n");
  await writeFile(path.join(root, "core/dist/index.js"), "exports.cents = x => x;\n");
  await mkdir(path.join(root, "node_modules/@acme"), { recursive: true });
  await symlink(path.join(root, "core"), path.join(root, "node_modules/@acme/core"), "junction");
  await buildGraph(root);
  assert.match(await callers(), /web\/src\/cart/, "installed and built");
});

test("a package's own tsconfig paths, the usual @/ alias and exported subpaths resolve", async t => {
  const root = await project(t, {
    "package.json": { private: true },
    "apps/web/package.json": { name: "web" },
    "apps/web/tsconfig.json": { compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { "~lib/*": ["./src/lib/*"] } }, include: ["src"] },
    "apps/web/src/lib/a.ts": "export const a = 1;\n", "apps/web/src/page.ts": "import { a } from '~lib/a';\nexport default a;\n",
    "apps/admin/package.json": { name: "admin" }, "apps/admin/src/b.js": "export const b = 1;\n", "apps/admin/src/main.js": "import { b } from '@/b';\nimport { d } from 'kit/date';\nimport fs from 'fs';\nexport default [b, d, fs];\n",
    "libs/kit/package.json": { name: "kit", exports: { "./*": "./lib/*.js" } }, "libs/kit/lib/date.js": "export const d = 1;\n",
    "libs/fs/package.json": { name: "fs", main: "index.js" }, "libs/fs/index.js": "export default 1;\n",
  });
  const edges = await imports(root);
  for (const edge of ["apps/web/src/page -> apps/web/src/lib/a", "apps/admin/src/main -> apps/admin/src/b", "apps/admin/src/main -> libs/kit/lib/date", "apps/admin/src/main -> pkg:fs"]) assert.ok(edges.includes(edge), `${edge}\n${edges.join("\n")}`);
});

test("a Python package beside another one resolves only when one package provides it", async t => {
  const files = {
    "libs/shared/pyproject.toml": "[project]\nname='shared'\n", "libs/shared/src/shared/__init__.py": "", "libs/shared/src/shared/money.py": "def r(x):\n    return x\n",
    "services/api/pyproject.toml": "[project]\nname='api'\n", "services/api/app/__init__.py": "", "services/api/app/main.py": "from shared.money import r\nimport requests\n",
  };
  assert.ok((await imports(await project(t, files))).includes("services/api/app/main -> libs/shared/src/shared/money"));
  const twice = await project(t, { ...files, "libs/other/setup.py": "", "libs/other/shared/__init__.py": "", "libs/other/shared/money.py": "" });
  assert.ok((await imports(twice)).includes("services/api/app/main -> pkg:shared"));
});

test("an edit runs its own package's tests, then builds it for the tests of other packages", async t => {
  const root = await project(t, workspace);
  await buildGraph(root);
  assert.deepEqual(await detectCheckCommands(root), ["npm test"]);
  const found = await plan(root, ["packages/core/src/money.js"]);
  assert.ok(found.ok, found.reason);
  assert.equal(found.commands.length, 1);
  assert.match(found.commands[0], /^cd packages\/core && node --test ['"]test\/money\.test\.js['"] && npm run build && cd \.\.\/\.\.\/apps\/web && node --test ['"]test\/cart\.test\.js['"]$/);
});

test("the affected run sees a break that only another package's test shows", async t => {
  const root = await project(t, workspace);
  await mkdir(path.join(root, "node_modules/@acme"), { recursive: true });
  await symlink(path.join(root, "packages/core"), path.join(root, "node_modules/@acme/core"), "junction");
  execFileSync(process.execPath, ["build.mjs"], { cwd: path.join(root, "packages/core") });
  await buildGraph(root);
  const file = path.join(root, "packages/core/src/money.js");
  await writeFile(file, "export const cents = x => Math.round(x * 100) + 0;\n");
  const good = await runVerification(root, { affected: true, affectedOnly: true, affectedDepth: 5 });
  assert.equal(good.record.verdict, "pass", good.record.commands.at(-1)?.outputTail);
  assert.equal(good.record.requiredChecksSatisfied, true);
  await writeFile(file, "export const cents = x => Math.round(x * 1000);\n"); // core's own test still passes
  const bad = await runVerification(root, { affected: true, affectedOnly: true, affectedDepth: 5 });
  assert.equal(bad.record.verdict, "fail");
  assert.match(bad.record.commands.at(-1).outputTail, /got 1500/);
});

test("without root checks each package's tests are the checks, and only the edited one runs", async t => {
  const root = await project(t, {
    "services/api/pyproject.toml": "[project]\nname='api'\n", "services/api/app/__init__.py": "", "services/api/app/money.py": "def r(x):\n    return x\n", "services/api/tests/test_money.py": "from app.money import r\n\ndef test_r():\n    assert r(1) == 1\n",
    "services/worker/go.mod": "module worker\n", "services/worker/main.go": "package main\n",
    "tools/lint/pyproject.toml": "[project]\nname='lint'\n",
    "web/package.json": { name: "web", type: "module", scripts: { test: "node --test", pretest: "node gen.mjs" } }, "web/src/a.js": "export const a = 1;\n", "web/test/a.test.js": "import '../src/a.js';\n",
    "site/package.json": { name: "site", scripts: { test: "echo \"Error: no test specified\" && exit 1" } },
    "examples/demo/package.json": { name: "demo", scripts: { test: "node --test" } },
  });
  await buildGraph(root);
  assert.deepEqual(await detectCheckCommands(root), ["cd services/api && pytest", "cd services/worker && go test ./...", "cd web && npm test"]);
  const python = await plan(root, ["services/api/app/money.py"]), web = await plan(root, ["web/src/a.js"]);
  assert.match(python.commands.join("\n"), /^cd services\/api && pytest ['"]tests\/test_money\.py['"]$/, python.reason);
  assert.match(web.commands.join("\n"), /^cd web && npm run pretest && node --test ['"]test\/a\.test\.js['"]$/, web.reason);
});

test("a package without its own Python environment uses the project's", { skip: process.platform === "win32" }, async t => {
  const root = await project(t, { "services/api/pyproject.toml": "[project]\nname='api'\n", "services/api/test_a.py": "def test_a():\n    pass\n", ".venv/bin/pytest": "#!/bin/sh\necho ran \"$@\"\n", ".venv/bin/python": "" });
  await chmod(path.join(root, ".venv/bin/pytest"), 0o755);
  assert.deepEqual(await detectCheckCommands(root), ["cd services/api && ../../.venv/bin/pytest"]);
  await buildGraph(root);
  const { record } = await runVerification(root, { affected: true, affectedOnly: true, changedFiles: ["services/api/test_a.py"] });
  assert.match(record.commands[0].outputTail, /ran test_a\.py/);
});

test("a package whose runner takes no files does not hide the others, and is reported", async t => {
  const root = await project(t, { ...workspace, "apps/web/package.json": { name: "web", type: "module", scripts: { test: "tap" }, dependencies: { "@acme/core": "*" } } });
  await buildGraph(root);
  assert.equal((await plan(root, ["packages/core/src/money.js"])).ok, false);
  const partial = await plan(root, ["packages/core/src/money.js"], true);
  assert.deepEqual(partial.selection.tests, ["packages/core/test/money.test.js"]);
  assert.deepEqual(partial.selection.uncovered.unrunnable, ["apps/web/test/cart.test.js"]);
});

test("packages the project ignores are not its own, and two of one name are not guessed between", async t => {
  const root = await project(t, { ".gitignore": "scratch/\n", "scratch/copy/package.json": { name: "copy" }, "a/package.json": { name: "same" }, "a/index.js": "", "b/package.json": { name: "same" }, "b/index.js": "", "c/package.json": "{ broken" });
  const packages = await projectPackages(root);
  assert.deepEqual(packages.map(item => item.dir), ["a", "b"]);
  assert.equal(new PackageImports(root, packages).resolve("same", "a/index.js"), undefined);
});

test("scripts that hand over to the packages are told from ones that do not", () => {
  for (const script of ["turbo run test", "nx run-many -t test", "lerna run test", "pnpm -r test", "pnpm --filter ./packages test", "yarn workspaces foreach run test", "npm run test --workspaces", "npm test -w a && npm test -w b", "npm test -ws"]) assert.equal(delegatesToPackages(script), true, script);
  for (const script of ["vitest run", "jest", "node --test", "mocha -w", "npm run build && node --test", "tsc --noEmit", ""]) assert.equal(delegatesToPackages(script), false, script);
});

test("a graph from before package imports is rebuilt once", () => {
  assert.equal(graphNeedsRebuild({ builder: 3, nodes: [{ path: "a.ts" }] }), true);
  assert.equal(graphNeedsRebuild({ builder: 4, nodes: [{ path: "a.ts" }] }), false);
});
