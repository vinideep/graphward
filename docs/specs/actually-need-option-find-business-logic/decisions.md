# Decisions: actually we need a option to find the business logic errors and logic errors and security, bcz then 

Status: in progress · round 0 · coverage 0/11

Generated from `decisions.json` by GraphWard's `spec_session` tool. Edit through the tool so the two stay in step.

## Request

actually we need a option to find the business logic errors and logic errors and security, bcz then only it should be a good tools, so we need to figure out how can we efficiently achieve these.
It should analyse the codebase based on the cce and graphify context and figure out the issues and ask questions about the issues with examples and give the suggestions to fix it and keep it in the record, also ask is there any intention for this logic or any external system is using this, this will make this tool trustworthy and perfect.
Also in the claude we can orchestrate the models i think for decision and analysis we can use the higher model like opus, for coding and all we can use the sonnet and haiku so that we can reduce the token cost also right think about that too and let do a plan for that and lets implement this in the other AI IDE too

## Decisions

| Area | Question | Answer | Decided by |
|---|---|---|---|
| Behaviour and user flow | What should one audit run cover by default? | open | open |
| Behaviour and user flow | When a finding might be intentional ("is this logic on purpose, or does an external system rely on it?"), how should the answer be kept? | open | open |
| Behaviour and user flow | How should models be split by role? | open | open |
| Behaviour and user flow | After you confirm a finding is a real bug, what should happen? | open | open |
| API and compatibility | What exactly does it print on success, and what does --json return? | open | open |
| Failure modes and limits | What happens on bad input: a missing argument, or a name or ID that does not exist? | open | open |

Not yet covered: Scope and non-goals, Users and permissions, Behaviour and user flow, Data and migrations, API and compatibility, Failure modes and limits, Performance, security, accessibility, Integrations, Logging, rollout and rollback, Terminology, Definition of done.
