# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=a597903e4fc12d6076153953dfcf254c32734212856623d797b0984ef6de5f8d package.json=b159a5678abea01d506b9eb642418264d28f4d7b925ce9fb08044bef3ddf0d24 -->

- **Scale**: 268 source modules, 1872 symbols, 13 external packages, 7175 edges.
- **Languages**: TypeScript (156), JavaScript (112).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (49 importers)
- `src/config/index` (36 importers)
- `src/project-files/index` (30 importers)
- `src/providers/workspace` (29 importers)
- `src/process/index` (29 importers)
- `src/hooks/index` (25 importers)
- `src/evidence/index` (20 importers)
- `src/runtime/invocation` (18 importers)
- `src/gates/index` (18 importers)
- `src/providers/cce` (18 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (40 changes/90d)
- `src/adapters/index.ts` (36 changes/90d)
- `src/hooks/index.ts` (33 changes/90d)
- `test/adapters.test.mjs` (30 changes/90d)
- `src/mcp/index.ts` (28 changes/90d)
- `src/mcp/consolidated.ts` (26 changes/90d)
- `src/graph/index.ts` (21 changes/90d)
- `src/verify/index.ts` (19 changes/90d)

## Tests
113 test module(s), concentrated in: `test/` (107), `src/spec/` (5), `src/verify/` (1).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
