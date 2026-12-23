# Triage routing report

## Baseline (2026-12-07, build of `a53d348`, before any EPIC-004 change)

Held-out sha256 `1a2f66a6daf45fe2a12b6054440ec2a7020c44ed5ca0115f4b1a0f3dd231fa0f`. 300 prompts were routed in 58 ms.

| Split | n | Accuracy | Spec recall | Fix → spec | Question → edit |
|---|---|---|---|---|---|
| held-out | 152 | 28% | 35% | 21% | 29% (2 of 7) |
| tune | 148 | 25% | 35% | 22% | 33% (2 of 6) |
| **EPIC-004 target** | | | **≥ 85%** | **≤ 5%** | **≤ 5%** |

All 11 spec-benchmark prompts route to spec. Triage was tuned on those 11.

### Held-out confusion (rows: label, columns: predicted)

| | answer | direct | spec | clarify | plan | recall | precision |
|---|---|---|---|---|---|---|---|
| answer | 5 | · | 2 | · | · | 71% | 9% |
| direct | 64 | 18 | 26 | · | · | 21% | 95% |
| spec | 21 | 1 | 11 | 1 | · | 35% | 38% |
| clarify | · | · | · | 2 | · | 100% | 67% |
| plan | · | · | 1 | · | · | 100% | — |

### Misses by kind (held-out, 109)

| Miss | Count | Cost to the user |
|---|---|---|
| direct → answer | 62 | Low. No lane note, so the agent behaves like plain Claude Code. Inflated because pasted issue text rarely says "fix this". |
| direct → spec | 23 | **High.** The agent is told "do not edit files yet" and runs a question session on a crash report, a dependency refresh or a missing-semicolon bug. |
| spec → answer | 20 | **High.** The spec session never starts, so GraphWard's largest measured accuracy gain is lost. |
| answer → spec | 2 | Medium. A question about whether something is intended gets a feature session. |
| spec → direct / clarify | 2 | Medium. |

### Causes

The miss reasons on the held-out half come from two places:

1. **"no change is clearly requested" (81 misses).** `requestIntent` in `src/routing/catalog.ts` treats a prompt as a change only if it starts with a listed action verb (implement, fix, add, …) or a listed wish phrase. It returns "ambiguous" for everything else, and `triageRequest` maps ambiguous prompts with no behaviour words to the answer lane. Issue-style titles fall through this way:
   - noun phrases: "Option to lay out Markdown tables…", "Support 32-bit ARM…";
   - verbs that aren't on the list: "Allow…", "Offer…", "Drop…", "Bump…", "Indicate…";
   - plain statements of a defect: "Font color not readable in light mode".
2. **"new feature that the request does not fully specify" (25 misses).** When a defect report does reach the change path, `classifyRequest` often labels it a feature rather than a bug. It has no rule for "crash", "panic", "leak", "is removed", "is dropped", "does not run" or "regression". The spec rule then fires because no value is settled. "Remove tokio-tar backend", "Refresh Cargo.lock…" and "Remove the unused import…" (probe-30) are chores that take the same path.

### What this means

On real wording, triage sends about 1 in 5 defects into a question session, and about 2 in 3 under-specified feature requests never get one. The tuning set was the 11 spec-benchmark prompts. All 11 are feature requests phrased as asks; none is a defect report or an issue-style title. So neither failure shape ever came up, and every benchmark round looked fine. TKT-027 restructures triage against this corpus.

## TKT-027: question, defect, chore and capability signals (2026-12-07)

Changes:
- `src/aidlc/triage.ts`: `requestSignals()` reads four kinds of signal from the request.
  - It asks how to do something, or whether today's behaviour is intended.
  - It asks for a capability: a "Feature request:" or "Proposal:" label; a capability verb ("Support…", "Allow…", "Let…"); a missing ability ("no way to", "does not support"); a wish ("would be nice"); a need; "should warn/check/…"; "when X, do Y"; or a request phrased as a question ("Is it possible to have…?"). An area prefix ("API: …") is skipped first.
  - It reports a defect. Strong signals are crashes, regressions, error types and reproduction steps. Weak signals are wrong behaviour in plain words.
  - It is a chore: a bump, lockfile refresh, removal, advisory or typo.
- Routing now works like this:
  - Capability requests asked as questions are no longer sent to the answer lane.
  - Defect reports are fixes. A strong defect is always a fix; a weak one is a fix unless the request also asks for a capability.
  - Chores go direct.
  - A capability request never counts as a refactor.
  - A statement with none of these signals stays in the answer lane, but now gets one conditional line ("if it reports wrong behaviour, fix it; if it asks for new behaviour it does not spell out, use spec_session first").
- `src/routing/catalog.ts`: a leading verb followed by "." or "(" (as in `build.cache: …`) names code and no longer counts as a request.
- Unchanged: `classifyRequest` and the gated modes. Security, API and database defects still go to confirm when a gate is on; they become fixes only with the gate off.

Process: the rules were built against the tune half and the 11 spec-benchmark prompts. The held-out half was measured once, at the end. Caveat: the baseline run above printed the held-out misses, so their wording was seen before tuning. No rule names a project or quotes a corpus prompt.

| Split | n | Accuracy | Spec recall | Fix → spec | Question → edit |
|---|---|---|---|---|---|
| held-out, baseline | 152 | 28% | 35% | 21% | 29% (2 of 7) |
| **held-out, TKT-027** | 152 | **80%** | **85%** | **2%** | 29% (2 of 7) |
| tune, baseline | 148 | 25% | 35% | 22% | 33% |
| tune, TKT-027 | 148 | 78% | 91% | 2% | 17% (1 of 6) |
| **EPIC-004 target** | | | ≥ 85% met | ≤ 5% met | **≤ 5% missed** |

All 11 spec-benchmark prompts still route to spec. Routing 300 prompts takes about 90 ms, or 0.3 ms per prompt.

Held-out misses (31): 22 are bug reports sent to the answer lane. Those are low cost: the agent gets the conditional line and otherwise behaves like plain Claude Code. The costly ones:
- 4 spec → answer: "Show changed passages…", "Offer ML-DSA…", "Parallelise search…", "Resolve an import without…". All use verbs outside the capability list.
- 2 direct → spec: a missing `--json` field followed by "it should include it", and a security report that says "deletion" with no defect word.
- 1 spec → direct: "Remove installation page", which is read as a removal chore.
- 2 question → edit: "Consider honoring XDG_CONFIG_HOME…?" and "Adding non-builtin support for a new language". These are the whole question-target miss. With 7 held-out questions, a single miss is already 14%, so the corpus needs more questions before that target means much.

Next: add question-shaped prompts and leading-verb feature titles to the **tune** half (not held-out), then re-measure. TKT-028 re-runs the real spec requests with this routing. (Questions: done in TKT-030 below.)

## TKT-030: questions that look like requests (2026-12-08)

The corpus had 13 questions, so one miss moved question → edit by 14 points. 67 question-labelled issues were added to the tune half (see README); 31 of them are questions.

Changes in `src/aidlc/triage.ts`:
- **`OPEN_QUESTION`:** phrasings that ask for help or information but also look like a request:
  - "is there a way/option…";
  - "this is a question about…", "clarification on…";
  - a sentence that starts with "why is/does/its…";
  - "any sample code", "can someone help", "suggestions are welcome", "what should I do";
  - "if my understanding is right".

  They count as a question only when the request has no explicit ask ("please add", "would be nice", "feature request") and no strong defect.
- **`REQUEST_AS_QUESTION`:** it contained the literal word `ripgrep`, a corpus project, from TKT-027. It was removed. Held-out numbers are the same without it, and no rule names a project now.

| Split | n | Accuracy | Spec recall | Fix → spec | Question → edit |
|---|---|---|---|---|---|
| tune, before (TKT-027 rules, with the new items) | 215 | 79% | 92% | 2% | 27% (10 of 37) |
| **tune, TKT-030** | 215 | **81%** | 92% | 2% | **14% (5 of 37)** |
| held-out, TKT-027 | 152 | 80% | 85% | 2% | 29% (2 of 7) |
| held-out, TKT-030 | 152 | 80% | 85% | 2% | 29% (2 of 7) |

All 11 spec-benchmark prompts still route to spec.

The held-out half was measured once, after the change. As noted under TKT-027, its misses were seen before, so this is its second look after a change.

**The question target (≤ 5%) is still missed on held-out.** Its two misses read as proposals: "Consider honoring XDG_CONFIG_HOME…" and "Is it possible to add support for a new language…". No new phrasing targets that shape, and held-out labels are not changed to move a number.

Remaining tune misses:
- two titles that start with a command verb ("Using…", "Update from 1.22…"), where a direct instruction keeps priority;
- one issue that mentions the "Bug Report" template, which counts as a strong defect;
- "can't change cron config", which has no general question wording;
- an offer of a service.

With 7 held-out questions, the target cannot be measured finely. A second frozen held-out set of questions, drawn from other repositories, would make it meaningful.


## TKT-032: issue titles that state the change (2026-12-08)

Spec benchmark round 7 found a routing miss on a held-out request: "Display location of config file and documentation after initial setup… It would help new users if setup said…" (s12, jrnl#1694) went to the answer lane, so GraphWard built it without asking. Four held-out misses had the same shape: a title that opens with a plain verb ("Offer…", "Show…", "Parallelise…", "Resolve…"). The tune half had none, so 68 enhancement-labelled issues were added to it (see README). 26 of them were misrouted, 14 of those to the answer lane.

Changes in `CAPABILITY_REQUEST` (`src/aidlc/triage.ts`):
- **More change verbs** that open a request: scrub, strip, redact, mask, highlight, offer, auto-detect, preserve, reuse, treat, persist, hide. Read verbs (show, list, display, print) stay out, and so do include, limit, detect, follow, remember and share. In chat these ask to see something or set terms for the answer ("Include the test files in your answer").
- **"<thing> should <do>" in the opening clause** of the title, unless:
  - the line is a question;
  - it starts with a question word;
  - the verb is work, crash, fail, panic, error, throw or happen (defect phrasings).
- **A named new option:** "A `--x` option/flag/setting/command to…".
- **"would help"** as a wish, unless it is "would help (me) to know/understand/see/find…", which asks for information.
- The wish pattern "show/tell me…" no longer fires before who/what/where/which/how/why/all/the. Before this, "Show me who calls loadGwConfig" went to the spec lane (a pre-existing miss, found while probing).

| Split | n | Accuracy | Spec recall | Fix → spec | Question → edit |
|---|---|---|---|---|---|
| tune, before (TKT-030 rules, with the new items) | 283 | 76% | 72% | 3% | 14% |
| **tune, TKT-032** | 283 | **78%** | **78%** | 3% | 14% |
| held-out, TKT-030 | 152 | 80% | 85% | 2% | 29% |
| **held-out, TKT-032** | 152 | **81%** | **88%** | 2% | 29% |

- Tune: 6 misses fixed, none new.
- Held-out: 2 misses fixed ("Offer ML-DSA when registering passkeys", "Extensionless `README` should not be inferred as Markdown"), none new.
- All 14 spec-benchmark prompts route to spec, s12 included.
- `run.mjs` prints the held-out row on every run, so held-out was seen again after a last narrowing step. That step only moved the "should" clause so it cannot cross a comma or semicolon, to keep a defect test passing. Its numbers did not change.

Remaining new-batch misses on the tune half are mostly noun-phrase titles with no verb ("Css font imports in manifest.json", "Rich text paste into markdown", "AI code review feature"). Reading those as requests would also catch statements and questions, so they were left.
