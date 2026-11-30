# Repo Brief — engineering-intelligence-OS

<!-- Generated deterministically from the dependency graph. ~500-token orientation digest. -->
<!-- freshness derives from the current graph and package manifest evidence below. -->
(evidence: .graphward/graph/dependency-graph.json, package.json)
<!-- graphward:derived-from .graphward/graph/dependency-graph.json=4cd1e93e48d22ed7409b3896035b53f7937e6049f2e10da754e5741f958c3cbc package.json=80309a64d1e311971e1a2a8bab294c774937c1933eb2a721fe84ec2da290f9b5 -->

- **Scale**: 242 source modules, 1608 symbols, 13 external packages, 6842 edges.
- **Languages**: TypeScript (139), JavaScript (103).
- **Entry points**: bin `graphward`: `./dist/cli/index.js`; bin `gw-mcp`: `./dist/mcp/cli.js`; bin `gw`: `./dist/cli/index.js`.

## Most depended-on modules
These are the load-bearing files — changes here ripple widest.
- `src/graph/index` (46 importers)
- `src/project-files/index` (35 importers)
- `src/providers/workspace` (32 importers)
- `src/process/index` (29 importers)
- `src/config/index` (29 importers)
- `src/runtime/invocation` (20 importers)
- `src/gates/index` (20 importers)
- `src/evidence/index` (20 importers)
- `src/verify/index` (19 importers)
- `src/templates` (18 importers)

## Hotspots (highest churn, last 90 days)
- `src/cli/index.ts` (38 changes/90d)
- `src/adapters/index.ts` (33 changes/90d)
- `src/mcp/index.ts` (27 changes/90d)
- `src/hooks/index.ts` (21 changes/90d)
- `test/adapters.test.mjs` (20 changes/90d)
- `src/graph/index.ts` (19 changes/90d)
- `test/mcp.test.mjs` (17 changes/90d)
- `src/mcp/consolidated.ts` (16 changes/90d)

## Tests
99 test module(s), concentrated in: `test/` (98), `src/verify/` (1).

---
_Query deeper: `analyze_impact <file>` (what breaks), `who_calls <fn>` (callers), `find_symbol <name>` (locate). Graph auto-refreshes before each query._
