# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=9d9a5b0c2caf168e3286324df42d7d7f4a36fee2bc3fdbe628754ed3af32b070 package.json=d95f0c35bc4c35a39ad0ef6a5bffc7c875024451b034059a7ca63cb79a1bb473 -->

- **Scale**: 227 source modules, 1433 symbols, 13 external packages, 6317 edges.
- **Languages**: TypeScript (133), JavaScript (94).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (43 importers)
- `src/config/index` (34 importers)
- `src/process/index` (31 importers)
- `src/project-files/index` (30 importers)
- `src/providers/workspace` (27 importers)
- `src/runtime/invocation` (21 importers)
- `src/gates/index` (20 importers)
- `src/templates` (19 importers)
- `src/evidence/index` (19 importers)
- `src/manifest/lock` (18 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (35 changes/90d)
- `src/adapters/index.ts` (29 changes/90d)
- `src/mcp/index.ts` (26 changes/90d)
- `test/adapters.test.mjs` (20 changes/90d)
- `src/hooks/index.ts` (17 changes/90d)
- `src/graph/index.ts` (16 changes/90d)
- `test/mcp.test.mjs` (15 changes/90d)
- `src/mcp/consolidated.ts` (15 changes/90d)

## Tests
176 test module(s), concentrated in: `test/` (89), `src/graph/parsers/` (7), `src/graph/` (6), `src/providers/` (6), `src/context/` (6).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
