import test from "node:test";
import assert from "node:assert";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("schemas", async (t) => {
  const schemasDir = fileURLToPath(new URL("../schemas", import.meta.url));

  await t.test("dependency-graph.schema.json is valid JSON", async () => {
    const content = await readFile(join(schemasDir, "dependency-graph.schema.json"), "utf8");
    const parsed = JSON.parse(content);
    assert.strictEqual(parsed.title, "GraphWard Dependency Graph");
  });

  await t.test("verification-record.schema.json is valid JSON", async () => {
    const content = await readFile(join(schemasDir, "verification-record.schema.json"), "utf8");
    const parsed = JSON.parse(content);
    assert.strictEqual(parsed.title, "GraphWard Verification Record");
    assert.strictEqual(parsed.properties.schemaVersion.const, 3);
    for (const field of ["runtimeGeneration", "executionSpecification", "requiredChecksSatisfied"]) assert.ok(parsed.required.includes(field));
  });

  await t.test("config.schema.json is valid JSON", async () => {
    const content = await readFile(join(schemasDir, "config.schema.json"), "utf8");
    const parsed = JSON.parse(content);
    assert.strictEqual(parsed.title, "GraphWard Project Config");
    assert.deepStrictEqual(parsed.properties.schemaVersion.enum, [2, 3]);
  });

  for (const name of ["api-snapshot", "security-review", "rollback-readiness", "convention-findings", "learned-pattern-proposal"]) {
    await t.test(`${name}.schema.json is valid JSON`, async () => {
      const parsed = JSON.parse(await readFile(join(schemasDir, `${name}.schema.json`), "utf8"));
      assert.ok(parsed.$id);
      assert.strictEqual(parsed.type, "object");
    });
  }
});
