# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=e55f0d7361f277b08d1de27cb280285394f58a7d72d65a91b1614f2bab07f7ae package.json=b159a5678abea01d506b9eb642418264d28f4d7b925ce9fb08044bef3ddf0d24 -->

- **Scale**: 261 source modules, 1740 symbols, 13 external packages, 6884 edges.
- **Languages**: TypeScript (150), JavaScript (111).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (50 importers)
- `src/config/index` (34 importers)
- `src/process/index` (29 importers)
- `src/project-files/index` (29 importers)
- `src/providers/workspace` (28 importers)
- `src/hooks/index` (24 importers)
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
- `src/mcp/consolidated.ts` (19 changes/90d)
- `src/verify/index.ts` (19 changes/90d)

## Tests
112 test module(s), concentrated in: `test/` (106), `src/spec/` (5), `src/verify/` (1).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
