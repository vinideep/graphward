# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=0a6433b546bbf35ae07689a5a1460a7d466cb5c4ec2bb9bd584b53c0550d7fc4 package.json=0e70d1a47c7cee55be1aff9bfd2a73edaa5a4ff2ab08e91a2dc45e07c5671e0a -->

- **Scale**: 248 source modules, 1636 symbols, 13 external packages, 6918 edges.
- **Languages**: TypeScript (142), JavaScript (106).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (50 importers)
- `src/config/index` (37 importers)
- `src/process/index` (31 importers)
- `src/project-files/index` (31 importers)
- `src/providers/workspace` (30 importers)
- `src/hooks/index` (24 importers)
- `src/runtime/invocation` (22 importers)
- `src/gates/index` (20 importers)
- `src/evidence/index` (20 importers)
- `src/templates` (19 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (39 changes/90d)
- `src/adapters/index.ts` (34 changes/90d)
- `src/mcp/index.ts` (27 changes/90d)
- `src/hooks/index.ts` (22 changes/90d)
- `test/adapters.test.mjs` (21 changes/90d)
- `src/graph/index.ts` (20 changes/90d)
- `src/mcp/consolidated.ts` (17 changes/90d)
- `test/mcp.test.mjs` (17 changes/90d)

## Tests
102 test module(s), concentrated in: `test/` (101), `src/verify/` (1).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
