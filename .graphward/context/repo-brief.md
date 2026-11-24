# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=7006dcc6a7cdcf0fcee31e33fa59042060e43fc784417850ee752e8f96cd3909 package.json=d95f0c35bc4c35a39ad0ef6a5bffc7c875024451b034059a7ca63cb79a1bb473 -->

- **Scale**: 237 source modules, 1544 symbols, 13 external packages, 6692 edges.
- **Languages**: TypeScript (137), JavaScript (100).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (48 importers)
- `src/config/index` (36 importers)
- `src/process/index` (31 importers)
- `src/project-files/index` (31 importers)
- `src/providers/workspace` (29 importers)
- `src/runtime/invocation` (22 importers)
- `src/gates/index` (20 importers)
- `src/evidence/index` (20 importers)
- `src/templates` (19 importers)
- `src/manifest/lock` (18 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (36 changes/90d)
- `src/adapters/index.ts` (31 changes/90d)
- `src/mcp/index.ts` (26 changes/90d)
- `test/adapters.test.mjs` (20 changes/90d)
- `src/hooks/index.ts` (19 changes/90d)
- `src/graph/index.ts` (18 changes/90d)
- `src/mcp/consolidated.ts` (16 changes/90d)
- `test/mcp.test.mjs` (16 changes/90d)

## Tests
95 test module(s), concentrated in: `test/` (95).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
