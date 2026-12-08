# EPIC-004 · Route real requests to the right lane

- Status: in-progress
- Priority: P0
- Owner: GraphWard maintainers
- Evidence: 2026-12-07 model-free triage probe (see Problem)

## Problem

Every lane GraphWard offers (spec questions, direct edits, answers) starts from `triageRequest` in `src/aidlc/triage.ts`, which uses `requestIntent` in `src/routing/catalog.ts`. Both are regex lists grown one benchmark failure at a time. They route all 11 spec-benchmark prompts correctly, and those are the prompts they were tuned on. On 36 unseen phrasings, written 2026-12-07 in common GitHub-issue styles, with the hook's real options (gate off), 17 were routed as expected:

- 15 of 24 under-specified feature requests went to the answer lane, so the spec session never started. Examples: "Support reading the config from an environment variable.", "Would be nice to have a dry-run mode for sync.", "Can we get a progress bar during graph builds?", "Make the cache size configurable.", "Allow configuring the timeout for the Stop hook." Cause: `requestIntent` recognises a change only when the prompt starts with an action verb or a listed wish phrase. Everything else is "ambiguous", which triage maps to answer.
- 3 of 6 concrete fixes or chores went to the spec lane, which tells the agent "do not edit files yet". Examples: a `TypeError` crash report, "the --json output … is missing the author field", and "Remove the unused import…". Cause: `classifyRequest` labels them features, and the spec rule fires on any feature that lacks a settled value.

The spec lane is GraphWard's largest measured accuracy gain (88–97% of hidden tests passed vs 36–45% for plain Claude Code, on scenarios GraphWard's own author wrote). Routing caps how much of that gain reaches users. Misrouting bugs into it brings back the edit friction that made GraphWard lose to plain Claude Code before round 13.

## Success Metrics

- On a held-out, labelled prompt set that was not used for tuning: spec-lane recall ≥ 85%; fixes and chores sent to spec ≤ 5%; questions sent to an edit lane ≤ 5%.
- All 11 spec-benchmark prompts and the existing triage tests still route as today.
- No added latency in the prompt hook, and no model call in routing.

## Features

- [FEAT-012 · Routing that holds on unseen phrasings](../features/FEAT-012-routing-on-unseen-phrasings.md)
- [FEAT-013 · Re-measure the spec lane on real requests](../features/FEAT-013-remeasure-spec-lane.md)
