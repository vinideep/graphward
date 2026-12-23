# FEAT-014 · Grounded behaviour questions

- Epic: EPIC-004
- Status: done (2026-12-08; no measurable gain)
- Approval: approved (maintainer, 2026-12-08: "start the grounded questions work")
- Priority: P1
- Risk: low
- Depends On: FEAT-013

## User Story

As the maintainer, I want spec sessions to ask the questions that plain "ask me whatever you need" sessions miss, so GraphWard's accuracy, not only its speed, beats asking first.

## Acceptance Criteria

- Questions from the code about message text and stream, reach, invalid setting values and fields kept on edit, each citing what the code already does.
- Measured on fresh real requests picked after the questions were written, against plain + ask.

## Tickets

- [TKT-031 · Behaviour questions and held-out round 7](../tickets/TKT-031-behaviour-questions-round-7.md)

## Result

Round 7 (`benchmark/spec-2026-12/REPORT.md`): no measurable gain. The plain + ask agent asked equally grounded questions on s13 and s14. GraphWard kept its time and cost lead (1.6 against 3.5 minutes, $0.25 against $0.33) and lost s12 to a routing miss.
