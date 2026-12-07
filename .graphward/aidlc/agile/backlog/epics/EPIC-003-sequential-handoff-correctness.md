# EPIC-003 · Sequential handoff correctness

- Status: parked (2026-12-07)
- Priority: P3
- Owner: GraphWard maintainers
- Approved brief: [GraphWard competitive gaps and proof plan](https://chatgpt.com/space/page_ea20fe6da9908191b6b966ea982660e1)

## Parked 2026-12-07

Parked by the maintainer. The baseline result is already known: the session handoff is written to `.graphward/flight/session-handoff.json`, which `.gitignore` excludes, so a fresh clone receives none of it. Six of the eight tickets need pilot participants or an independent team that do not exist yet, and the epic does not move the product goal (beat plain Claude Code on tokens or time without losing accuracy). Only the portable handoff survives, as TKT-025 under FEAT-009. Revisit when real multi-developer users report handoff losses.

## Business Outcome

Help teams finish more correct changes when developers using different assistants hand work off across fresh clones. Concurrent edits to a shared contract are deferred.

## Success Metrics

- Primary: reviewer-approved final changes that pass independent acceptance checks, divided by all assigned tickets.
- Diagnostics: first-submission defects, missed consumers, reviewer minutes, retries and total cost.
- Public claim: independent reproduction on separate unseen tickets against the written PR handoff baseline.

## Features

- [FEAT-008 · Measure sequential handoff correctness](../features/FEAT-008-sequential-handoff-baseline.md)
- [FEAT-009 · Carry decisions and verification across clones](../features/FEAT-009-portable-handoff-evidence.md)
- [FEAT-010 · Compare specialist tools and qualify the pilot hosts](../features/FEAT-010-comparisons-and-host-qualification.md)
- [FEAT-011 · Independently reproduce the handoff result](../features/FEAT-011-independent-handoff-reproduction.md)

## Definition of Success

- [ ] Baseline identifies sources of failure under stated pilot conditions.
- [ ] Fresh-clone recipients recover decisions and recognize stale check evidence.
- [ ] Independent study applies its preregistered rule and reports uncertainty, failures and scope.
