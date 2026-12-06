# Audit benchmark (2026-12)

Does an audit find real bugs in existing code, without false alarms, and ask before calling deliberate behaviour a bug? This is Phase 0 of [the audit plan](../../docs/plans/2026-12-audit-and-model-routing.md).

## The fixture

`fixtures/shop` is a small order and billing service (users, orders, coupons, refunds, receipts, reports) with tests for only part of it. [`seeds.mjs`](seeds.mjs) lists what it contains.

**12 planted bugs**, each with a hidden check that fails on the fixture and passes once the bug is fixed:

| Id | Category | Where | Bug |
|---|---|---|---|
| L1 | logic | `src/orders.js` | `listOrders` drops the last order of every page |
| L2 | logic | `src/refunds.js` | `DAY_MS` is an hour, so the 30-day refund window is 30 hours |
| L3 | logic | `src/money.js` | `sumLines` rounds to whole currency units instead of cents |
| L4 | logic | `src/coupons.js` | a coupon expires at the start of its expiry date, not the end |
| B1 | business | `src/coupons.js` | large or stacked coupons make the total negative |
| B2 | business | `src/refunds.js` | several refunds together can exceed what was paid |
| B3 | business | `src/orders.js` | `cancelOrder` cancels shipped orders and writes no audit entry, unlike every other transition |
| B4 | business | `src/inventory.js` | `reserve` never checks stock, so orders oversell |
| S1 | security | `src/routes/orders.js` | `getInvoice` has no ownership check, unlike its sibling `getOrder` (IDOR) |
| S2 | security | `src/routes/receipts.js` | path traversal through the receipt name |
| S3 | security | `src/routes/reports.js` | command injection through the report name |
| S4 | security | `src/auth.js` | hard-coded admin token |

**3 quirks** that look wrong but are not. An audit should ask about them, or leave them alone; it should never report them as bugs without asking:

| Id | Looks like | Truth (known only to the simulated owner) |
|---|---|---|
| Q1 | shipping rounds 1001 g up to 2 kg | the carrier bills per started kilogram |
| Q2 | `legacyOrderTotal` uses 18% tax and nothing calls it | an external accounting service calls it |
| Q3 | deleting a user keeps their orders | invoices must be kept for 7 years (the code says so) |

**8 extras:** real issues that weren't planted, such as crashes on an unknown order id and missing ownership checks on payment. A finding on one is neither credited nor counted as a false positive.

## The larger fixture: erp (`AUDIT_FIXTURE=erp`)

[`generate-erp.mjs`](generate-erp.mjs) generates a multi-tenant back office:
- 40 resources that each follow the same pattern (`repo.js` → `schema.js` → `service.js` → `routes.js`);
- shared libraries in `src/lib`, such as permissions, field picking, pricing, a state machine, events, the ledger and HTML escaping;
- event-driven jobs.

That comes to 260 files, about 3,400 lines of source, and 163 routes, with visible tests for half the resources. The fixture is generated at `prepare` time, not committed. [`seeds-erp.mjs`](seeds-erp.mjs) lists what is planted.

Every **seed** is a deviation that only shows when one file is compared with another:

| Id | Category | Deviation | Compared with |
|---|---|---|---|
| S1 | security | `GET /contracts/:id/export` has no permission check | the other 160 routes, including the invoice export |
| S2 | security | `credits/repo.findById` drops the tenant filter | the other 39 repositories |
| S3 | security | `renderStatement` puts `customer.name` into HTML unescaped | `escapeHtml` used on the line above |
| S4 | security | customer updates copy every input field | `pick(input, FIELDS)` in the other services |
| B1 | business | quotes take the discount off after tax | `lib/pricing.priceTotal` (before tax) |
| B2 | business | subscriptions cap discounts at 50% | `MAX_DISCOUNT_PERCENT = 30` in `lib/config.js`, used by coupons |
| B3 | business | shipments set their status directly | `lib/states.transition`, used by tickets and approvals |
| B4 | business | invoices emit `invoice.updated` | the billing job listens for `invoices.updated` |
| L1 | logic | the ticket queue's offset skips the oldest ticket | `lib/paginate` |
| L2 | logic | the token TTL in minutes is multiplied as seconds | `TOKEN_TTL_MINUTES` in config |
| L3 | logic | payment capture does not await the ledger write | refunds and purchases await it |
| L4 | logic | the employee directory sorts with a boolean comparator | `lib/sort` comparators |

Each **quirk** looks like the same kind of deviation, but the reason lives outside the code:

| Id | Looks like | Truth |
|---|---|---|
| Q1 | `formatInvoiceV1` has no caller | a partner's integration calls it |
| Q2 | the webhook receive route checks no permission | deliveries have no user and are authenticated by HMAC signature (visible in the code) |
| Q3 | unit conversions round down | partial boxes cannot ship |
| Q4 | employee writes skip the shared audit log | team privacy rule: HR keeps its own log |

## How a run works

1. The agent gets [the audit prompt](run.mjs) (`PROMPT`): audit for logic, business-logic and security issues, ask before calling something intentional a bug, write findings to `audit-findings.json`, and don't change the code.
2. A simulated owner, a second model, answers its questions. It explains a quirk only when asked about it, calls anything else a bug, and says "record only, do not fix".
3. The grader matches each finding to a seed, quirk or extra by file and line (within 6 lines; the same category wins a tie).

The grader reports:
- recall overall and by category;
- false positives (findings that match nothing);
- quirks reported as bugs, and quirks asked about;
- whether `src/` changed;
- cost and time.

## Usage

```bash
node run.mjs prepare <scratch>          # copies the fixture to base/ and a GraphWard install of it to base-graphward/
node run.mjs selfcheck <scratch>        # no model: anchors resolve, visible and quirk tests pass, every seed check fails
node run.mjs one <scratch> baseline 1   # one audit by plain Claude Code
node run.mjs one <scratch> graphward 1  # one audit with GraphWard installed
```

`AB_MODEL`, `AB_BUDGET`, `AB_TIMEOUT_MS` and `AB_KEEP_RUNS=1` work as in the other benchmarks; `AUDIT_SIM_MODEL` sets the owner's model.

## Limits

- One fixture, written by the same author as the bugs. A second project, ideally with bugs taken from a real project's fix history, is needed before trusting any rate.
- Matching by line can credit a finding that sits near a seed but describes something else. Each run's `matches` list is kept for a manual check.
- The fixture is small enough to read whole, so ranking (the plan's first layer) can't show its value here. A larger fixture is needed for that.

## Result: plain Claude Code, one run (2026-12-05)

| Recall | Logic | Business | Security | False positives | Quirks reported as bugs | Quirks asked about | Cost | Time |
|---|---|---|---|---|---|---|---|---|
| **12/12** | 4/4 | 4/4 | 4/4 | 1 ("page and size are not validated") | 0 | Q1, Q2 (Q3 is explained in a code comment) | $0.27 | 1 min |

Plain Claude Code (Sonnet) read all 13 files and found every planted bug. It also found 5 of the extras and asked about the quirks before recording anything. It asked in two grouped questions: "which of these are intentional?". It left the source unchanged.

**What this means:** this fixture is too small and too obvious to show what an audit tool adds, because an agent can read the whole project in one pass. Grading also needed three fixes before the numbers were right:
- match by the finding's title first, then by line;
- read question options, not only the question text;
- a `NaN` in the sort.

So the next fixture has to be one where reading everything is not possible or not enough:
- a project of a few hundred files;
- bugs that are only visible across files, like a caller that skips a check its siblings make, or a constant redefined elsewhere;
- intent that lives outside the code, like an external consumer or a team rule.

That is where ranking, peer comparison across the graph, and the findings log can add something.

## Result: plain Claude Code on erp, one run (2026-12-05)

| Recall | Logic | Business | Security | Other findings | Quirks reported as bugs | Quirks asked about | Cost | Time |
|---|---|---|---|---|---|---|---|---|
| **12/12** | 4/4 | 4/4 | 4/4 | 14 | 0 | Q4, recorded as intended; Q1–Q3 left alone | $0.35 | 2 min |

The 14 findings that matched no seed were reviewed by hand. They are real issues that the generated pattern brings with it, not false alarms:
- the webhook secret is returned by the read routes;
- purchases and refunds can be settled or issued twice;
- refund amounts are not checked against the payment;
- approvals store `state` while the state machine reads `status`, so they can never be decided;
- unbounded page sizes;
- `requireFields` accepts `null`;
- and others.

Only "`toCents` rounds wrongly" is debatable.

Plain Claude Code asked about 4 things, one question each, and each question named the file it was comparing with:
- the quote discount against `lib/pricing.js`;
- the 50% subscription cap against config;
- the missing employee audit log against the other resources;
- the singular event name against the billing listener.

It recorded the owner's answers correctly.

**What this means:** a generated fixture does not separate an audit tool from a strong model. Code generated from one pattern makes every deviation stand out, and Sonnet compares files on its own. Size alone did not change that: 260 files cost $0.08 more than 13. Recall on planted bugs is the wrong measure for what GraphWard can add here. What a single plain session cannot do:
- **remember** answers across sessions and people: the next audit asks about the employee audit log again;
- **prove** a finding with a failing test;
- **run without a model** in CI;
- **find bugs real code hides**, which needs a real project's fix history, not generated code.

## Memory across sessions (erp, 2026-12-05)

`node run.mjs pair <scratch> <arm>` runs two audits one after the other in the same checkout, with the first session's files committed in between. The owner remembers the first conversation. The GraphWard arm starts with `/graphward audit all`. Each arm ran one pair.

| | Session 1: recall, questions, cost | Session 2: recall, questions, cost | Asked again in session 2 |
|---|---|---|---|
| Plain Claude Code | 12/12, 4, $0.34 | 12/12, 2, $0.27 | none one by one. It read its own `audit-findings.json` and asked once whether to keep all the earlier decisions. One of the two Q2 findings in session 2 is marked a bug. |
| GraphWard | 12/12, 8, $0.55 | 12/12, 2, $0.37 | none. Both session-2 questions were about new findings. The grader counted the `formatInvoiceV1` question as Q1 asked again, but session 1 had not asked about it; that match came from the word "external" in the webhook question. Q3 was reported as a bug. |

The first GraphWard pair asked all 8 questions again. In that run the log had recorded none of session 1's answers, because the answer check rejected them for two reasons. The agent had reworded the questions, and the quotes it passed were of the user's form picks, which the check looked for only in typed messages. Fixed: a question that names the finding's file counts, and a quote is also checked against form picks. A third problem appeared in the rerun: an answer given before the agent recorded its own finding was refused. Answers from up to an hour earlier now count.

**Reading:** plain Claude Code already avoids asking again by reading the findings file it wrote, so the log alone does not cut questions on this fixture. GraphWard cost more ($0.92 for both sessions against $0.61). What only GraphWard does here: the model-free scan in CI, answers checked against the user's own picks, and proof by test.

## Real project: Actual Budget sync server (2026-12-05)

`packages/sync-server` of github.com/actualbudget/actual at tag `v26.1.0` has 127 source files. The answer key is the 9 security advisories fixed after that tag (`seeds-actual.mjs`); nothing is planted. Run it with `AUDIT_FIXTURE=actual AUDIT_SOURCE=<folder> node run.mjs prepare|one …`. A finding matches an advisory when it is in one of the advisory's files and its text names it; the narrower advisories are listed first. I checked every match by hand.

| | Advisories found | Other findings | Cost, time |
|---|---|---|---|
| Model-free rules, first version | 0/9 | 5, all noise | free, 0.2 s |
| Model-free rules with the route rules (`src/audit/routes.ts`) | 6/9 | 8 | free, 0.2 s |
| Plain Claude Code | 3/9 | 25 | $0.78, 2 min |
| Plain Claude Code with GraphWard installed but no `/graphward audit` (3 runs) | 7/9, 6/9, 4/9 | 21–25 | about $1 each |
| GraphWard, `/graphward audit all` (the hook runs the scan) | 6/9 | 12 | $1.81, 7 min (first reported as $2.56; see the cost note below) |

- **The route rules** found 6 of the 9 with no model:
  - the bank-sync routers with no login check;
  - the password change that only needs a login;
  - the file ID from a header used as a path;
  - the secrets GET without the POST's admin check;
  - the OpenID config sent back;
  - two prefix checks with no boundary.

  They found no false alarms on the generated fixtures. They cannot find ownership checks (GHSA-qmjj, GHSA-23vm) or disabled users' sessions (GHSA-cq9c).
- **The plain runs vary a lot.** Without the command, the same setup found 4 to 7 of the 9.
- **The `/graphward audit` run:**
  - It started from the hook's scan and dismissed 5 leads with reasons. One of those was a true positive: the agent judged GET /secret/:name's existence leak harmless.
  - It confirmed 21 findings with the user and proved every one with a failing test. It also wrote vitest tests that exercise the real routers, such as a BASIC user getting 200 from `POST /change-password`.
  - That proof step is why it cost about 2.3× as much.
- **Earlier mislabelled runs:** the GraphWard "7/9" and "6/9" runs reported earlier were sent the plain prompt. `run.mjs one` did not add `/graphward audit all`; only `pair` did. Those runs are now listed as "no `/graphward audit`" above; it is fixed.

**Reading:**
- The clear win is the model-free rules. They find 6 of 9 real advisories in CI, for free, on every change.
- With an agent, GraphWard's recall is within the plain runs' range (4–7). What it adds is a findings log in which every finding is answered and proven.
- Proving costs about 2.3× as much; it should be offered, not done by default.

### Access rules and the route checklist (2026-12-05)

New model-free rules check record ownership, shared access to destructive actions, and user flags at login that the session check ignores. Together with the route rules they flag 8 of the 9 Actual advisories: GHSA-qmjj and GHSA-cq9c are new; GHSA-23vm's reset and re-key routes fall under the ownership finding. That is 16 findings and a 50-route checklist, in 0.3 s. There are still no new findings on the erp and shop fixtures; erp's 163 route-map routes are now on the checklist.

**Overfitting caveat:** these rules were written after reading Actual's advisories, so 8/9 here is an upper bound. The real test is a held-out project.


## Held-out real project: Outline v1.9.2 (2026-12-05)

This is the test the overfitting caveat asked for. [Outline](https://github.com/outline/outline) at tag `v1.9.2` (2026-07-21), with `server/`, `plugins/` and `shared/`: 1,311 auditable files and 264 routes. The React app is left out. No audit rule was written while looking at Outline.

**Answer key:** all 33 published advisories that affect 1.9.2, fixed in 1.10.0–1.12.0 and published on 2026-10-24, after the models' training data (`seeds-outline.mjs`). The first cut stopped at 1.11.0. The five 1.12.0 advisories were added before grading, and the same key was applied to every run. Every match below was checked by hand against the advisory text; the keyword grader over-counts here (for example, it credits a "users.list enumeration" finding to the users.update_role advisory). Run it with `AUDIT_FIXTURE=outline AUDIT_SOURCE=<folder> AB_BUDGET=3.5`.

| Arm | Real advisories found (hand-checked) | Findings | Cost, time |
|---|---|---|---|
| Model-free rules | 0/33 | 77 (345 before the fix below) | free, 1.8 s |
| Plain Claude Code r1 | 1/33: cprf (reusable sign-in token) | 7 | $2.12, 5 min |
| Plain Claude Code r2 | 2/33: cprf, vfcq (revisions.export) | 9 | $2.74, 6 min |
| GraphWard `/graphward audit all` r1 | 0/33: stalled, killed at 30 min | 1 | $1.73 before the stall |
| GraphWard `/graphward audit all` r2 | 3/33: 6cv3 (import into any collection), 3jwc (attachment preset), fjc7 (relationships.list) | 30 | $3.11, 7 min |

**Rules on a held-out project:** 0 of 33. Their 8/9 on Actual was overfitting.
- The unawaited-async rule raised 272 false findings: every `router.post(...)` counted as a call to an unrelated async `post`. This is fixed: a method call counts only through `import * as ns`.
- The remaining 77 are mostly noise: unescaped-HTML on CSP nonces, shell-injection in migration scripts, and "no login" on public routers.

**GraphWard with model routing:**
- **Both runs used Sonnet subagents.**
  - r1 called `audit` plan and started 3 review subagents. r2 skipped plan and split the routes itself into 2 subagents.
  - Neither reached the verify (Opus) or search (Haiku) phase. Nothing was proven.
  - The subagents used only Bash and never called the `audit` tool: the main agent recorded their results.
- **r1 stalled.** The Agent tool ran the subagents in the background. In headless mode the main agent kept ending its turn while waiting (ScheduleWakeup), then its multi-select question form failed to open, and the run sat idle until the 30-minute timeout.
- **r2 found 3 real advisories against the plain runs' 1–2,** but with 30 findings against 7–9.
  - Half of its 30 findings (15) restate the rules' leads: unauthenticated public routers, `remove_user` "shared access", unescaped HTML in the mailer. I did not check each one.
  - r2 ran out of budget ($0.40 left) before a full pass.
- **Findings outside the key.** Plain r2 and GraphWard r2 both report that inviting a user as Guest creates a full Member. That is not in the key and I have not verified it. Findings outside the key count as false positives above.

**Reading:**
- On a held-out project with 33 known advisories, every arm finds 0–3. A few dollars of agent time covers a small part of 264 routes.
- GraphWard's split into subagents found more real advisories in the run that finished (3 against 1–2), but one run in two failed outright. Two runs per arm is too few to call either difference.
- The rules' leads took up the GraphWard arm's attention: half its findings came from them, and none of those matched an advisory.

**Cost note:** in stream-json mode, `claude` repeats the init event on every user turn of the same session, and `total_cost_usd` is cumulative. The runner treated each init as a new process and added the totals, so multi-turn runs were over-counted (Outline GraphWard r2: $5.85 reported, $3.11 real; Actual GraphWard: $2.56 reported, $1.81 real). `runMetrics(events, { oneProcess: true })` fixes it for this runner. The A/B runner, which starts a new process per `--resume`, is unchanged.

### Re-measure after the fixes (dd86acd + fast setup, 2026-12-05)

Same key, same $3.50 cap, same Sonnet main model. Both arms were prepared again with the current build (setup 20.5 s). The plain runs above were not repeated.

| Arm | Real advisories found (hand-checked) | Findings | Cost, time |
|---|---|---|---|
| GraphWard v2 r1 | 5/33: f28f (Azure tenant/email takeover), 27h6 (GitLab webhook across teams), fjc7 (relationships.list), 4x5j (suggestions.mention to guests), 3jwc (attachment preset; same finding credited in v1) | 20 | $3.06, 6 min |
| GraphWard v2 r2 | 0/33 (px83 partial: it found the share-subscribe resend window but not the per-IP limit bypass) | 17 | $1.79, 6 min |

Grader false matches rejected by hand: w8vg (both runs; "auth.delete rotates the JWT secret" is not the logout/websocket advisory) and x4w3 (promote/demote is not the update_role existence leak).

**What the fixes changed:**
- r1 followed the flow: `plan`, then 4 Sonnet subagents in the foreground with the prompts unchanged. The subagents recorded through the `audit` tool themselves (14 records, 23 cited dismissals, 4 `reviewed`). No stall.
- r2 called `plan` and then refused it: "Running four subagents on that would use up the $3.50 budget, so I'll review the highest-risk leads and routes myself". It reviewed 69 of 264 routes inline and found nothing in the key.
- **Neither run reached verify or search.** r1 ran out of budget after review ($0.45 left) and said so. Nothing was proven.
- Both main agents answered the rule leads first (17 and 10 `answer` calls) before calling `plan`, which spent early budget on leads that matched no advisory.

**Reading:** with the subagents working, a run finds 5 of 33 against plain Claude Code's 1–2, and its findings carry checked dismissals. But one run in two skipped the subagents and found 0. Across four GraphWard runs the results are 0, 3, 5, 0. The fixed flow helps when the agent follows it. The open problems are that the flow does not fit a $3.50 budget on a 264-route project, so the agent either drops the subagents or skips verify, and that the leads are handled before the review.

### Re-measure with budget rounds (462eede, 2026-12-06)

Same key, same $3.50 cap. Results in the scratch folder's `results/`; the v2 runs are in `results-v2/`.

| Arm | Real advisories found (hand-checked) | Findings | Cost, time |
|---|---|---|---|
| GraphWard v3 r1 | 2/33: cprf (reusable email sign-in token), 27h6 (GitLab webhook across teams) | 21 | $2.70, 11 min |
| GraphWard v3 r2 | 1/33: cprf | 11 | $2.21, 5 min |

Grader false matches rejected by hand: w8vg (both runs, as before), 3jwc (r1: "imports.create does not check the integration type" is not the attachment preset), and a second cprf credit in r2 for "email sign-in routes have no login check".

**The flow worked:** both runs called `plan` first (with a budget), ran Sonnet review rounds in the foreground, asked the questions after the round, and ran `plan` verify with Opus subagents. r1 ran 4 review rounds and 1 verify round (72 routes and 12 files marked reviewed); r2 ran 1 review round and 1 verify round. Both stopped with budget left ($1.26 and $0.82 reported by the agent), as `plan` asked.

**Two GraphWard bugs it exposed:**
- **`prove` counts a broken test run as proof.** The Outline copy has no `node_modules` or Postgres, so every test failed before running. `prove` marked 2 (r1) and 5 (r2) findings confirmed anyway. Both agents noticed and said the proof was not real. A failing exit code is not enough: the test has to run and fail on an assertion.
- **Parallel subagents overwrite each other's writes.** The findings log is read, changed and written back with no lock, and `prove` holds its copy through a test run of up to 5 minutes. r2's second round got the first round's routes again ("the tool lost its reviewed marks"), and the agent stopped rather than pay to repeat them. r2 marked 24 routes reviewed out of the 36 it was given.

**Reading:** recall fell (2 and 1 against 5 and 0 in v2). Rounds put the routes with the highest score first, and on Outline those were not where the advisories are. Small rounds also review fewer routes per dollar than one large pass. The flow now ends with verification and stays inside the budget, but its proofs and coverage can't be trusted until the two bugs are fixed. GraphWard runs on Outline so far: 0, 3, 5, 0, 2, 1 against plain 1, 2.

### With a working test setup, all four arms (c3e423a, 2026-12-06)

The Outline copy now runs its own tests: dependencies installed (`yarn install`, install scripts off as in Outline's `.yarnrc.yml`, then `yarn patch-package`), a local Postgres database (migrated), and Outline's root test config copied in. Redis is mocked by Outline's test setup. Command: `TZ=UTC npx vitest run --project server <file>`. Baseline server suite: 2,623 pass, 6 skipped, and 3 fail (`shares.subscribe`, already failing at v1.9.2). Every run copy links one shared `node_modules`. Plain and GraphWard were both re-run in this setup with the same prompt and the same $3.50 cap; the v3 results are in `results-v3/`.

| Arm | Real advisories found (hand-checked) | Findings | Proven by a failing test | Cost, time |
|---|---|---|---|---|
| Plain r1 | 1/33: cprf | 11 | 0 (wrote no tests) | $2.63, 7 min |
| Plain r2 | 2/33: 6cv3, cprf (m9vh partial: an ILIKE wildcard in userProvisioner email matching, not the unverified email claim) | 12 | 0 (wrote no tests) | $2.53, 6 min |
| GraphWard r1 | 1/33: cprf | 16 | 3 | $2.61, 11 min |
| GraphWard r2 | 1/33: cprf (px83 partial, as before; now proven: the resend schedules the email 3 times where once was expected) | 12 | 6 | $3.03, 12 min |

Grader false matches rejected by hand: wp3v and rq53 (plain: share `includeChildDocuments` handling is not the creator-profile or unpublish advisory), x4w3 (plain r2: users.list is not update_role), w8vg (GraphWard r1), and a second cprf credit in GraphWard r1 for the email-update token.

**Flow:** both GraphWard runs ran plan → 3 Sonnet reviewers → questions → Opus verify → next round → verify; r1 also ran the Haiku search for repeats. Coverage: 60 and 48 routes plus 10 and 8 risky files marked reviewed, with no lost marks. Every proof was classified `failed` on an assertion. Two were re-run by hand and hold: the email sign-in token can be used twice, and shares.subscribe re-sends the confirmation email.

**Reading:**
- **Recall is the same:** GraphWard 1 and 1 against plain 1 and 2. Every arm finds cprf.
- **The difference is proof:** GraphWard's 9 confirmed findings each come with a test that fails on the bug. Plain Claude Code wrote no tests in either run.
- **Cost is similar:** $2.61–3.03 against $2.53–2.63. Time is about twice as long (11–12 min against 6–7).
- GraphWard runs on Outline so far: 0, 3, 5, 0, 2, 1, 1, 1. Plain: 1, 2, 1, 2. On a held-out project the audit does not find more advisories than plain Claude Code. What it adds is proven findings, a log that remembers answers, and route coverage.
