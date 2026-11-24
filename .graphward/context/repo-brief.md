# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=cb8645f43297e541ff1919f0cdf661f18ab15eb685b2484d72ccdb4bf30eb47b package.json=d95f0c35bc4c35a39ad0ef6a5bffc7c875024451b034059a7ca63cb79a1bb473 -->

- **Scale**: 231 source modules, 1461 symbols, 13 external packages, 6455 edges.
- **Languages**: TypeScript (134), JavaScript (97).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (43 importers)
- `src/config/index` (35 importers)
- `src/project-files/index` (31 importers)
- `src/process/index` (30 importers)
- `src/providers/workspace` (28 importers)
- `src/runtime/invocation` (20 importers)
- `src/evidence/index` (20 importers)
- `src/templates` (19 importers)
- `src/gates/index` (18 importers)
- `src/manifest/lock` (18 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (36 changes/90d)
- `src/adapters/index.ts` (30 changes/90d)
- `src/mcp/index.ts` (26 changes/90d)
- `test/adapters.test.mjs` (20 changes/90d)
- `src/hooks/index.ts` (18 changes/90d)
- `src/graph/index.ts` (17 changes/90d)
- `src/mcp/consolidated.ts` (16 changes/90d)
- `test/mcp.test.mjs` (15 changes/90d)

## Tests
92 test module(s), concentrated in: `test/` (92).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
