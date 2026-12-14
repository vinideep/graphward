# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=71e6e210133cd59fa264d9b2f101812515dfe999ab90f44e1a4b26248129d663 package.json=fbf78291a5c24374de323a1f022b98249369f9fa98d3cbfcc9e76cc7b1edc03a -->

- **Scale**: 268 source modules, 1877 symbols, 13 external packages, 5462 edges.
- **Languages**: TypeScript (156), JavaScript (112).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (47 importers)
- `src/project-files/index` (26 importers)
- `src/hooks/index` (25 importers)
- `src/config/index` (25 importers)
- `src/providers/workspace` (23 importers)
- `src/process/index` (22 importers)
- `src/evidence/index` (20 importers)
- `src/providers/cce` (18 importers)
- `src/verify/index` (17 importers)
- `src/aidlc/task-contract` (16 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (40 changes/90d)
- `src/adapters/index.ts` (36 changes/90d)
- `src/hooks/index.ts` (35 changes/90d)
- `test/adapters.test.mjs` (30 changes/90d)
- `src/mcp/index.ts` (28 changes/90d)
- `src/mcp/consolidated.ts` (26 changes/90d)
- `src/graph/index.ts` (21 changes/90d)
- `src/verify/index.ts` (19 changes/90d)

## Tests
113 test module(s), concentrated in: `test/` (107), `src/spec/` (5), `src/verify/` (1).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
