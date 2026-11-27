# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=a11eaa11824c75e54dad2a2233e6fecd6f9fb2367fc2b4ae230bb528aff7c2b9 package.json=2e6d5626c6fd82a7778e0d8156003bbc1be73a8653f91e7fbfbc8cd6a1a8d416 -->

- **Scale**: 240 source modules, 1599 symbols, 13 external packages, 6798 edges.
- **Languages**: TypeScript (139), JavaScript (101).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (49 importers)
- `src/config/index` (37 importers)
- `src/project-files/index` (31 importers)
- `src/process/index` (30 importers)
- `src/providers/workspace` (29 importers)
- `src/runtime/invocation` (22 importers)
- `src/gates/index` (20 importers)
- `src/evidence/index` (20 importers)
- `src/templates` (19 importers)
- `src/manifest/lock` (18 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (38 changes/90d)
- `src/adapters/index.ts` (33 changes/90d)
- `src/mcp/index.ts` (27 changes/90d)
- `test/adapters.test.mjs` (20 changes/90d)
- `src/hooks/index.ts` (20 changes/90d)
- `src/graph/index.ts` (19 changes/90d)
- `test/mcp.test.mjs` (17 changes/90d)
- `src/mcp/consolidated.ts` (16 changes/90d)

## Tests
97 test module(s), concentrated in: `test/` (96), `src/verify/` (1).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
