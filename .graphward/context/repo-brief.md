# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=a9b0d8c2315db7a20f111c0b8abb8d67b677e285ee8488dc84f470f99b840417 package.json=0e70d1a47c7cee55be1aff9bfd2a73edaa5a4ff2ab08e91a2dc45e07c5671e0a -->

- **Scale**: 254 source modules, 1666 symbols, 13 external packages, 6853 edges.
- **Languages**: TypeScript (145), JavaScript (109).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (49 importers)
- `src/config/index` (33 importers)
- `src/providers/workspace` (29 importers)
- `src/process/index` (29 importers)
- `src/project-files/index` (29 importers)
- `src/hooks/index` (22 importers)
- `src/evidence/index` (20 importers)
- `src/runtime/invocation` (19 importers)
- `src/gates/index` (19 importers)
- `src/templates` (17 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (40 changes/90d)
- `src/adapters/index.ts` (35 changes/90d)
- `src/mcp/index.ts` (27 changes/90d)
- `src/hooks/index.ts` (24 changes/90d)
- `test/adapters.test.mjs` (22 changes/90d)
- `src/graph/index.ts` (20 changes/90d)
- `src/mcp/consolidated.ts` (18 changes/90d)
- `test/mcp.test.mjs` (17 changes/90d)

## Tests
105 test module(s), concentrated in: `test/` (104), `src/verify/` (1).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
