# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=94a4e7336662826664d91fb925650edad2f6c84938ec5de61d46cd96429b36fb package.json=b159a5678abea01d506b9eb642418264d28f4d7b925ce9fb08044bef3ddf0d24 -->

- **Scale**: 256 source modules, 1689 symbols, 13 external packages, 6767 edges.
- **Languages**: TypeScript (146), JavaScript (110).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (49 importers)
- `src/config/index` (34 importers)
- `src/process/index` (29 importers)
- `src/project-files/index` (29 importers)
- `src/providers/workspace` (28 importers)
- `src/hooks/index` (23 importers)
- `src/evidence/index` (20 importers)
- `src/runtime/invocation` (19 importers)
- `src/gates/index` (19 importers)
- `src/verify/index` (17 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (40 changes/90d)
- `src/adapters/index.ts` (36 changes/90d)
- `src/mcp/index.ts` (27 changes/90d)
- `src/hooks/index.ts` (26 changes/90d)
- `test/adapters.test.mjs` (23 changes/90d)
- `src/graph/index.ts` (21 changes/90d)
- `src/verify/index.ts` (19 changes/90d)
- `src/mcp/consolidated.ts` (18 changes/90d)

## Tests
107 test module(s), concentrated in: `test/` (105), `src/verify/` (1), `src/spec/` (1).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
