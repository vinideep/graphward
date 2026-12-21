# Retrieval benchmark (model-free)

This checks the per-prompt context pack that GraphWard adds to each request: the `file:line` pointers from `buildPromptContext`. It uses no model and no tokens, and takes about 5 seconds on this repository.

```bash
npm run build
node benchmark/retrieval/run.mjs                    # both halves, a table
node benchmark/retrieval/run.mjs --split tune       # only the tune half (use this while changing ranking)
node benchmark/retrieval/run.mjs --misses           # held-out items whose pack has none of the expected files
node benchmark/retrieval/build-corpus.mjs <repo> --out <file>   # a corpus from another repository's history
node benchmark/retrieval/run.mjs --corpus <file> --root <repo>
```

## How the corpus is made

Each commit in the repository's history is turned into one item:
- **The request** is the commit's subject, without its `type(scope):` prefix.
- **The expected files** are the non-test source files the commit changed.

A commit is kept only if:
- it changes 1–4 such files;
- those files still exist;
- its subject says what changed (no version bumps, merges or releases).

About one item in three is held out, chosen by a hash of the commit id. The held-out half is frozen by its sha256, so the runner refuses to run if that half changes.

Tune ranking changes on the tune half only, and judge them on the held-out half.

## Metrics

| Metric | Meaning |
|---|---|
| Recall | Share of the expected files that appear among the pack's pointers |
| Hit@1 | The first pointer is an expected file |
| Any hit | At least one expected file is in the pack |
| Precision | Share of the pack's files that were expected |
| MRR | 1 / rank of the first expected file |

## Limits

- **Today's code, not the code of the time.** The pack is built on the current code, where each change has already been made. The scores compare ranking versions with each other; they are not the recall an agent saw back then.
- **Native ranking only.** Ranking is forced to native search, so results do not depend on whether the CCE index is installed or warm.
- **Commit subjects are terse.** Real prompts are usually longer.

## Results

| Version | Tune recall | Tune hit@1 | Tune any hit | Tune MRR |
|---|---|---|---|---|
| 2026-12-21, before graph ranking (`d0cca9f`) | 57% | 49% | 82% | 0.62 |
