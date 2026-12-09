# Triage routing check

Measures how well GraphWard's request triage (`triageRequest` in `src/aidlc/triage.ts`) picks a lane for real request wording. It makes no model calls, spends no tokens, and finishes in well under a second. Ticket: TKT-026 (EPIC-004).

```bash
npm run benchmark:triage                       # build, then summary + held-out confusion matrix
node benchmark/triage/run.mjs --misses         # also list every held-out miss with triage's reason
node benchmark/triage/run.mjs --split tune --misses   # look at tune-half misses while changing triage
node benchmark/triage/run.mjs --check          # exit 1 if an EPIC-004 target is missed (for CI later)
node benchmark/triage/run.mjs --json           # full result as JSON
```

Triage runs with the options the prompt hook uses when the task gate is off, the default since 2026-12-02 (`corpus.json` → `options`).

## Corpus

`corpus.json` holds 435 labelled prompts:

- **264 real issues**, the 40 most recent per repository on 2026-12-07 from astral-sh/uv, BurntSushi/ripgrep, prettier/prettier, vitejs/vite, excalidraw/excalidraw, go-gitea/gitea and sharkdp/bat. Each prompt is the issue title plus up to about 300 characters of its body, with templates, code blocks and links stripped. `source` links each prompt to its issue. 16 issues were excluded (spam, duplicates, non-English, a release checklist); their IDs are listed under `excluded`.
- **36 probe prompts** (`probe-*`), written on 2026-12-07 in common GitHub-issue phrasings using GraphWard's own vocabulary.
- **67 question-labelled issues** (`origin: github-question-label`), added on 2026-12-08 to the **tune half only**, because the corpus had 13 questions. Each is one of the 12 most recent issues with a question or support label in six of the repositories above (vite has no such label), cleaned the same way. They were labelled before triage was run on them; 31 are questions and the rest are defects, requests or a plan, by the guide below. One non-English issue was excluded.
- **68 enhancement-labelled issues** (`origin: github-enhancement-label`), added on 2026-12-08 to the **tune half only** (TKT-032), because the tune half had no feature titles that open with a plain verb or a "should" clause, the shape spec-benchmark s12 was misrouted on. Each is one of the 12 most recent issues with an enhancement or feature label in uv, ripgrep, vite, excalidraw, gitea (`type/feature`) and bat (`feature-request`) that was not already in the corpus (prettier has no such label). They were labelled before triage was run on them. Four were excluded: two spam issues, one with no body and one mostly non-English.

None of these repositories or prompts was used to tune triage before the baseline. jrnl and GitHub CLI were left out because spec-benchmark scenarios s7–s11 came from them.

### Labels

Labels were set before triage was run on any of these prompts. Each item has one `lane` and, when two readings are fair, `alsoOk` alternatives. A prediction counts as right if it matches either.

| Lane | Use it when the request… |
|---|---|
| `direct` | reports a defect (crash, wrong output, regression, observed vs expected), or asks for a change whose result is already pinned down: a dependency bump, typo or doc fix, removing a named thing, or a new option whose behaviour the request spells out |
| `spec` | asks for a new capability or a behaviour change and leaves real decisions open: names, output, defaults, errors or limits |
| `answer` | asks a question or for information, and no change is requested |
| `clarify` | asks for a change with no concrete target or a vague goal ("improve…", "fix the bugs") |
| `plan` | asks for a design or plan, not the change itself |

### Frozen held-out half

`assignSplits` in `lib.mjs` orders each lane's items by `sha256(id)` and alternates them between `heldout` and `tune`, so neither half is picked by hand. `heldOut.sha256` hashes every held-out item's id, labels and prompt. `run.mjs` refuses to run if that hash changes.

- Judge triage changes only on the held-out half.
- Add new or corrected cases to the tune half, with `split: "tune"`.
- Never relabel a held-out item to make a number move. If a held-out label is truly wrong, record the correction in REPORT.md and re-freeze, saying so.

## Targets (EPIC-004, held-out half)

- Spec recall ≥ 85%: under-specified feature requests reach the spec lane.
- Fix→spec ≤ 5%: defects and pinned-down changes are not told "do not edit files yet".
- Question→edit ≤ 5%: questions are not sent to an edit lane.
- All 14 spec-benchmark prompts (`benchmark/spec-2026-12/scenarios.mjs`) route to spec. s12 went to the answer lane until TKT-032.

## Limits

Issue text is not exactly what people type to an agent. A pasted bug report rarely says "fix this", so bug → answer misses are inflated, and they are also the least harmful kind: the agent just behaves like plain Claude Code. The costly misses are fix → spec (it blocks edits with questions) and spec → answer (the spec session never starts). REPORT.md breaks misses down by kind. The answer, clarify and plan lanes have few items (13, 3 and 1), so their rates are rough.
