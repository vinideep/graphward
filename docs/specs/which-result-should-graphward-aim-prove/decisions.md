# Decisions: > Which result should GraphWard aim to prove first?

Status: confirmed 2026-12-07 · round 3 · coverage 11/11

Generated from `decisions.json` by GraphWard's `spec_session` tool. Edit through the tool so the two stay in step.

## Request

> Which result should GraphWard aim to prove first?

Teams ship more correct changes across handoffs.

## Decisions

| Area | Question | Answer | Decided by |
|---|---|---|---|
| Scope and non-goals | Which handoffs should the first pilot cover? | Sequential handoffs across fresh clones | user |
| Users and permissions | — | Not applicable: Strategic planning only. The brief defines the sequential roles, fresh clone, final reviewed outcome and independent replication. No new product interface, integration or terminology is requested in this planning session. | — |
| Behaviour and user flow | — | Not applicable: Strategic planning only. The brief defines the sequential roles, fresh clone, final reviewed outcome and independent replication. No new product interface, integration or terminology is requested in this planning session. | — |
| Data and migrations | What evidence does the existing handoff carry? | Intent, dirty files, latest flight and verification summary. | code (`src/flight/index.ts:321`) |
| API and compatibility | — | Not applicable: This decision concerns the benchmark's primary outcome. No command, JSON output, input validation, or operational rollout is proposed. | — |
| Failure modes and limits | — | Not applicable: This decision concerns the benchmark's primary outcome. No command, JSON output, input validation, or operational rollout is proposed. | — |
| Performance, security, accessibility | What evidence should GraphWard require before publicly claiming better handoff correctness? | A held-out comparison reproduced by an independent team | user |
| Integrations | — | Not applicable: Strategic planning only. The brief defines the sequential roles, fresh clone, final reviewed outcome and independent replication. No new product interface, integration or terminology is requested in this planning session. | — |
| Logging, rollout and rollback | — | Not applicable: This decision concerns the benchmark's primary outcome. No command, JSON output, input validation, or operational rollout is proposed. | — |
| Terminology | — | Not applicable: Strategic planning only. The brief defines the sequential roles, fresh clone, final reviewed outcome and independent replication. No new product interface, integration or terminology is requested in this planning session. | — |
| Definition of done | At which point should the pilot judge whether a handed-off change is correct? | After the receiving developer and reviewer finish | user |
