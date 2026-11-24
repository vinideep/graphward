# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=6a4a96b1a1479b19b013a002744c7c5f99cf8f1655acc6b6347fb0c10ef83338 package.json=d95f0c35bc4c35a39ad0ef6a5bffc7c875024451b034059a7ca63cb79a1bb473 -->

- **Scale**: 230 source modules, 1444 symbols, 13 external packages, 6380 edges.
- **Languages**: TypeScript (134), JavaScript (96).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (44 importers)
- `src/config/index` (37 importers)
- `src/process/index` (31 importers)
- `src/providers/workspace` (28 importers)
- `src/project-files/index` (25 importers)
- `src/evidence/index` (25 importers)
- `src/runtime/invocation` (21 importers)
- `src/gates/index` (20 importers)
- `src/templates` (19 importers)
- `src/manifest/lock` (18 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (36 changes/90d)
- `src/adapters/index.ts` (30 changes/90d)
- `src/mcp/index.ts` (26 changes/90d)
- `test/adapters.test.mjs` (20 changes/90d)
- `src/hooks/index.ts` (18 changes/90d)
- `src/mcp/consolidated.ts` (16 changes/90d)
- `src/graph/index.ts` (16 changes/90d)
- `test/mcp.test.mjs` (15 changes/90d)

## Tests
180 test module(s), concentrated in: `test/` (91), `src/graph/parsers/` (7), `src/providers/` (7), `src/graph/` (6), `src/aidlc/` (6).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
