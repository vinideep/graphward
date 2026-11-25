# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=45289cbf069896089a1aa58a24fe49f65a7269c35be8fc45fe550b258dccbcfa package.json=14801aa5fb3eb10cc7bc132e27f28b1c1c653347bbcbd962c7015af0fe6bfdec -->

- **Scale**: 240 source modules, 1599 symbols, 13 external packages, 6889 edges.
- **Languages**: TypeScript (139), JavaScript (101).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (45 importers)
- `src/project-files/index` (36 importers)
- `src/providers/workspace` (35 importers)
- `src/config/index` (31 importers)
- `src/process/index` (30 importers)
- `src/runtime/invocation` (23 importers)
- `src/graph/symbol-identity` (23 importers)
- `src/gates/index` (20 importers)
- `src/evidence/index` (20 importers)
- `src/graph/parsers/typescript-compiler` (19 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (37 changes/90d)
- `src/adapters/index.ts` (32 changes/90d)
- `src/mcp/index.ts` (27 changes/90d)
- `test/adapters.test.mjs` (20 changes/90d)
- `src/hooks/index.ts` (19 changes/90d)
- `src/graph/index.ts` (18 changes/90d)
- `test/mcp.test.mjs` (17 changes/90d)
- `src/mcp/consolidated.ts` (16 changes/90d)

## Tests
97 test module(s), concentrated in: `test/` (96), `src/verify/` (1).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
