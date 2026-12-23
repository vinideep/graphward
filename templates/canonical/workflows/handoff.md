---
name: handoff
description: Serialize active conversation context, verified facts, working tree diffs, and pending actions into a durable handoff packet for seamless session transfer.
---

# Handoff

Use the `session-handoff-engine` capability to package the current execution state into a portable, resumeable handoff artifact.

## Pipeline

1. **Scan In-Flight Changes** — Inspect working tree status, modified files, and active task progress.
2. **Classify Claims** — Separate machine-verified repository facts (`[VERIFIED: path#lines]`) from unverified assumptions (`[ASSUMPTION]`).
3. **Write Handoff Artifact** — Generate `.graphward/handoffs/HO-YYYYMMDD-<task-slug>.md` with task summary, ground truth, modified files, and next immediate steps.
4. **Output Continuity Instructions** — Provide the exact command for a new session or agent to resume without context loss.

To continue in another clone or with another person, run `graphward handoff create --out <file.json> --note "<state>"`. It packs the uncommitted changes, the user's request and answers, and the recorded checks; `graphward handoff load <file.json>` applies it there. For a pull request description, run `graphward handoff create --markdown`. The file quotes the user: tell them to read it before they share it.

## Completion Report

Finish with:
- Location of the generated handoff document
- Summary of verified ground truth vs. pending work
- Resume command for the next agent/session

**Contract**: This workflow does not modify product code.
