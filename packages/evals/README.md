# @cue/evals: suggestion quality evals

An offline harness that measures how **good** Cue's suggested lines are, not just how fast they arrive. It replays real moments from imported calls through the exact prompt, client and settings production uses (`@cue/suggest`), then scores each line twice:

1. **Deterministic checks** (exact, free):
   - at most 20 words before production's cut;
   - one line;
   - no preamble ("Rep:", "Sure! Here's…");
   - no unfilled placeholders ("[Name]");
   - no banned phrases.
2. **An LLM judge**, a _different_ model from the one under test. It grades the line against the case's rubric on a 1–5 scale and gives a short rationale.

Each case runs N times, so you can see how much the results vary.

## Commands (PowerShell or bash)

```sh
pnpm eval                                   # all cases, 3 runs each, default model and prompt
pnpm eval --model openai/gpt-oss-20b --prompt-version suggest-v1
pnpm eval --smoke --runs 3                  # the judged smoke subset (manual CI workflow)
pnpm eval checks --smoke --runs 3           # deterministic checks only, no judge (CI on every PR)
pnpm eval --category price_objection --runs 5
pnpm eval --no-judge --prompt-version suggest-v3  # generate + deterministic checks only, saved for a later rejudge
pnpm eval rejudge latest                    # grade the ungraded lines of a saved run (no regeneration)
pnpm eval table <run> <run> [<run>]         # one comparison table of graded runs, with noise tests
pnpm eval compare previous latest           # diff two saved runs, regressions first
pnpm eval candidates                        # propose new moments from your imported calls
pnpm eval cases                             # validate dataset/cases.jsonl and summarise it
pnpm eval --help
```

You need `GROQ_API_KEY` in `.env`. Cases from datasets without a license also need your local database with the calls imported (`docker compose up -d`, then `pnpm ingest -- --dataset real-sales`). Without them, those cases are skipped and listed as skipped.

**Judge settings are pinned** in `src/config.ts` (`JUDGE_PINNED`): low reasoning effort, a 512-token budget, one call every 12 s, and waits of up to 2 minutes for a retry-after. `pnpm eval`, `pnpm eval rejudge` and CI all use them, so verdicts from different runs are comparable. The `--judge-*` flags override them for an experiment, with a warning. Runs saved before 2026-11-19 were graded at medium/1024; compare those only with each other.

**How long it takes:** our Groq account allows the judge (`openai/gpt-oss-120b`) 8,000 tokens per minute and **200,000 tokens per day**, and Groq counts each call's whole 512-token budget against them. A judge call uses about 1,200 tokens, so a full run (43 cases × 3 runs, 129 calls) takes about 30 minutes and spends about 155,000 tokens (129 × a median 1,205): most of a day's quota. Plan one full run a day.

**Rate limits:**

- The harness waits out a rate limit for the full retry-after the provider asks for, and pauses every judge call meanwhile. This shows as `w` in the progress line.
- A wait longer than `--max-wait` (default 2 minutes) means a slow-refilling quota is spent, such as tokens per day. The remaining lines are then left **ungraded** straight away (`!`, then `U`), rather than each one sitting out the wait.
- After a run, the report says which limit was hit, from the provider's 429 message and `x-ratelimit-*` headers.

**Progress marks:**

| Mark | Meaning                               |
| ---- | ------------------------------------- |
| `.`  | pass                                  |
| `F`  | graded fail                           |
| `U`  | ungraded (the judge failed)           |
| `E`  | model error                           |
| `g`  | generated, not judged (`--no-judge`)  |
| `w`  | waiting out a rate limit              |
| `!`  | gave up waiting; the rest go ungraded |

## Generate now, judge later: `pnpm eval --no-judge`

`--no-judge` runs the normal `pnpm eval`, with the same cases, model, prompt, sampling and concurrency, but never creates a judge client, so it makes no judge calls and spends no judge quota. Unlike `pnpm eval checks`, it saves a normal run file in `results/`:

- `meta.judgeModel` is `null` and there are no judge settings;
- every line keeps its output, deterministic checks, first-token latency and token usage, and is marked ungraded with the reason `not judged (generated with --no-judge)`;
- the report says "Not judged", and only generation errors fail the command.

Use it to generate several prompt versions back to back on the same day (so their latency is comparable), then grade all of them later with one judge and identical settings. Judge flags (`--judge-model`, `--judge-*`, `--min-pass-rate`) are refused with `--no-judge`.

One difference from a judged run: in a judged run each worker waits for its line to be graded before generating the next, so the judge's pacing also spaces out generation. With `--no-judge`, generations run back to back at `--concurrency`, which can reach the model's rate limits sooner.

**`--model-interval <s>`** spaces the starts of generation calls by at least that many seconds, through the same kind of gate as the judge's pacing; a 429 also holds every generation until its retry-after has passed. The wait happens before the request is sent, so first-token latency doesn't include it. The value is saved in the run file (`meta.modelIntervalS`), so runs meant to be comparable can be checked for identical settings. gpt-oss-20b on our Groq account allows 8,000 tokens per minute and 1,000 requests per day (2026-11-30, from a 429's headers); at ~1,260 tokens a call, `--model-interval 13` stays under the per-minute limit.

## Deterministic checks only: `pnpm eval checks`

Generates lines exactly like `pnpm eval` (same prompt, model and settings) but scores them with the deterministic checks only: at most 20 words, one line, no preamble, no placeholders, no banned phrases. A model error fails the line.

- **No judge:** it spends none of the judge's daily token quota and can't be failed by a judge rate limit. That makes it safe to run on every pull request.
- **It is not a quality score.** It tells you the pipeline still produces lines a rep can say. Whether they're good needs the judge.
- **Nothing is saved to `results/`.** Pass `--json <file>` to keep the lines, and `--min-pass-rate` to set the exit code.

## Re-grading ungraded lines: `pnpm eval rejudge <run>`

When the judge failed on more than 5% of lines, `pnpm eval` exits non-zero and suggests:

```sh
pnpm eval rejudge results/20261119T001448Z_openai-gpt-oss-20b_suggest-v1.json
```

This grades only the ungraded lines, from the lines the model already wrote. Nothing is regenerated, so the lines, latency and cost stay exactly as measured. The result is written to a new `…_rejudged.json`, and the original is kept.

It uses the pinned judge settings, one call at a time, and waits out a retry-after of up to 15 minutes (it runs locally and can afford to).

Run it again later if it stopped at a daily limit.

**Things to know:**

- **Mixed judge settings.** Rejudging a run saved before the settings were pinned mixes them (its original lines were graded at medium/1024), which can shift verdicts. The report and `compare` list the mix, for example `medium/1024 ×51, low/512 ×78`.
- **Changed rubrics are skipped.** A case whose rubric, playbook or window changed since the run is skipped, so one run never mixes two rubrics.
- **One case only: `--case <id>`** regrades every line of that case with the run's own judge (repeatable) and leaves every other case exactly as it is. With `--accept-rubric <id>` for the same case, it is graded against today's rubric: this is how v1's and v2's saas-77 lines were regraded after the rubric fix.
- **Patient runs:** `--max-wait <s>` and `--max-retries <n>` keep a rate-limited line waiting instead of leaving it ungraded.
- **One judge per file.** Filling in ungraded lines uses the run's own judge model and endpoint. Asking for another judge is refused; regrade every line instead (below).
- **Never overwritten.** Results files are written with "create only": an existing file is never replaced.

## Regrading every line with one judge: `pnpm eval rejudge <run> --all`

To grade several runs with the same judge and identical settings (for example v1, v2 and v3, generated on different days), regrade every line of each:

```sh
pnpm eval rejudge results/<v3 file>.json --all --judge-model gemma3:27b --judge-profile self-hosted-ollama --accept-rubric competitor-saas-77-fit-existing
```

- **Every line is regraded** and every earlier verdict is discarded, so the new file holds one judge's verdicts only. A line that can't be regraded is left ungraded rather than keeping the old verdict. A `--no-judge` file is always graded this way.
- **The judge is named explicitly.** `--judge-model` and `--judge-profile` are both required; nothing defaults.
- **The file name says who graded it:** `…_graded-by-gemma3-27b.json`. The file records the judge model, the profile's label (`meta.judgeEndpoint`), its settings, the source file, and any case left out or graded against today's rubric. The original file is never changed.
- **`--accept-rubric <case id>`** grades that case against today's rubric even though it changed since the run (repeatable, recorded in the file). Use it only for a documented rubric fix applied to every version, such as saas-77 under "Rubric changes".

### Judge profiles and the separate judge endpoint

How the judge is asked is defined once per endpoint in `src/config.ts` (`JUDGE_PROFILES`) and recorded with every graded line:

| Profile              | Endpoint                                                                                                                  | Settings                                                                                                                                             | Cases sent    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `groq`               | Groq (`GROQ_BASE_URL`, `GROQ_API_KEY`)                                                                                    | The pinned settings above, unchanged: low effort, 512 tokens, 12 s spacing                                                                           | all           |
| `self-hosted-ollama` | Any OpenAI-compatible server (`JUDGE_BASE_URL`, optional `JUDGE_API_KEY`, `JUDGE_MODEL`), written for Ollama + gemma3:27b | No reasoning-effort parameter, temperature 0, seed 7, JSON-only replies, `max_tokens` 512, no spacing, a 5-minute timeout (the model may be loading) | licensed only |

- **The endpoint's address is never saved.** Results files, logs and error messages record only the model name and the profile label (`self-hosted-ollama`). A connection failure is reported by its error code only.
- **`--judge-model` must be the model the endpoint serves** (`JUDGE_MODEL`), so a typo can't grade with something else.
- **`--judge-effort` and `--judge-max-tokens` don't apply to `self-hosted-ollama`:** the profile is fixed so every version is graded the same way.
- **No real-sales content leaves for a non-Groq judge.** With a profile other than `groq`, cases from datasets without a license (real-sales: 7 of the 43) are left out of the regraded file. 36 cases remain: buying_signal 5, competitor 6, disengaged 2, price_objection 7, send_email 3, stakeholder_approval 6, vague_pain 7. **Rates from such a file aren't comparable with figures over all 43 cases**; the report says so and `compare` flags the different case set.
- **`compare` flags a different judge.** A different judge model, endpoint label, profile or settings is listed under "settings changed", so a judge change is never read as a prompt change.

### Testing a judge endpoint first: `pnpm eval judge-check`

```sh
pnpm eval judge-check --judge-model gemma3:27b --judge-profile self-hosted-ollama
```

Two calls, licensed cases only, nothing saved:

1. **Verdict:** one normal judge call on a real case. It passes if the reply is a verdict the parser accepts.
2. **Truncation:** a prompt twice as long as the longest real judge prompt, with a random code word at the very start and a question at the end asking for it. A server that silently cuts long prompts to a small context window (Ollama's default) drops the start, so the code word doesn't come back. The provider's prompt-token count is printed too: one far below the estimate also means truncation.

### Calibrating a new judge: `pnpm eval calibrate`

```sh
pnpm eval calibrate results/<v1 graded>.json results/<v2 graded>.json --judge-model gemma3:12b --judge-profile self-hosted-ollama
```

Regrades every line of each graded run with the candidate judge (into new `_graded-by-…` files; the graded runs are never changed), then compares the candidate's verdicts with the saved ones line by line:

- **pass/fail agreement** (and Cohen's kappa), **mean absolute score difference**, **score correlation** (Pearson), **each judge's mean score and pass rate** (is the candidate more lenient?), **must-not flags** (item by item and per line), **agreement per category**, and **unparseable verdicts** (lines the candidate failed to grade, out of those sent);
- **repeatability:** an evenly spread sample (`--repeat`, default 30) is graded a second time, to show whether the candidate gives the same score twice.

Only lines both judges graded are compared. A case skipped by the regrade (for example saas-77, whose rubric changed after the reference was graded) isn't compared. **Decision rule, fixed before any run** (`CALIBRATION_RULE` in `src/calibration.ts`): the candidate is acceptable only if pass/fail agreement is at least 80%, the mean score difference is under 0.7, and fewer than 3% of verdicts are unparseable. A summary (model names, the profile label and the numbers only) is saved as `results/calibration_<time>_<judge>.json`.

## What a run reports

| Metric                | Meaning                                                                                                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pass rate             | Share of **graded** lines that pass: every deterministic check, no "must not" violated, and a judge score ≥ 4. A model error counts as a failure (the rep would get nothing).                                                                           |
| Ungraded              | Lines the judge failed to grade (rate limit, timeout, unreadable verdict). Their outcome is unknown, so they're left out of the pass rate and mean score and counted under Errors. More than 5% ungraded makes `pnpm eval` exit non-zero.               |
| Mean score            | Mean judge score (1–5) over graded lines. An empty line scores 1.                                                                                                                                                                                       |
| Score spread          | Mean per-case standard deviation of the score across its N runs. A **flaky** case passed in some runs and failed in others.                                                                                                                             |
| First token p50 / p95 | Time from request sent to the first visible token, measured by the harness against the real provider. Runs over production's 1.5 s deadline are counted. Excludes speech-to-text and the browser.                                                       |
| Cost per 1,000        | For the model under test: real token counts (hidden reasoning included) × the prices in `src/pricing.ts`, with their source and date. A model with no listed price reports "unknown". Cached-input discounts aren't applied, so this is an upper bound. |

### `would_skip_in_production`

**What it shows:** how many cases end on a moment where **production wouldn't ask for a suggestion at all.** The report has it per category and in total, and `compare` shows it for A and B.

**Why it exists:**

- Since 2026-11-22, production skips an isolated short prospect reply (at most 3 words, no "?"), but triggers on the third short reply in a row as a sign the prospect is disengaging.
- The harness calls the prompt directly, so it grades a line for every case, including moments production would skip.
- Without this report, a category's pass rate can include lines no rep would ever see. 3 of the 6 "disengaged" cases end on a lone "mm" or "yeah", for example.

**How it's computed:** each case's window (the conversation leading up to the moment) is replayed through production's own `ProspectTrigger`, imported from `@cue/suggest`, not a copy of its constants. The case is flagged when the decision for its final prospect line is "skip". That way the run-of-three rule counts exactly as it does live.

**It's a report only.** Flagged cases are still generated, graded and counted in the pass rate as before, and no window or rubric changes. It's recorded per case in the results file. Files saved before 2026-11-22 show `–` (not recorded).

Every run is saved to `results/<time>_<model>_<prompt-version>.json`. It records:

- the git commit (and whether the tree had uncommitted changes);
- the prompt version, judge model and judge version;
- a hash of the case file and of each case's rubric;
- every generated line with its checks, verdict, latency and token counts;
- per case, whether production would skip its moment (`wouldSkipInProduction`).

`results/` is gitignored, because it holds model output generated from datasets that can't be redistributed. CI uploads its run as an artifact instead.

**Comparing runs:** `compare` flags a case as regressed when:

- its pass rate drops by ≥ 0.25 (one run of 3, or 1 of 4), or
- its mean score drops by ≥ 0.5.

A case whose rubric changed is shown as "rubric changed" and never counted as a regression. Changed settings (model, prompt, judge, N, case file) are listed at the top. With small N, one flipped run moves a case a lot, so look at the flaky column before trusting a single regression. Use `--fail-on-regression` to make it exit non-zero.

## The dataset: `dataset/cases.jsonl`

One case per line: a moment where the **prospect just spoke**, the conversation up to that line (at most 12 utterances, like production), the playbook to use, and a rubric. Lines starting with `//` are comments. `pnpm eval cases` validates every edit and reports problems with line numbers.

```jsonc
{
  "id": "price-saas-34-cheaper-options",
  "status": "DRAFT", // DRAFT until a person has reviewed the rubric, then REVIEWED
  "category": "price_objection", // price_objection | send_email | stakeholder_approval | competitor | disengaged | buying_signal | vague_pain
  "smoke": true, // part of the CI subset (needs an inline window)
  "source": {
    "dataset": "DeepMostInnovations/saas-sales-conversations",
    "license": "apache-2.0",
    "callId": "saas-7-conv-34", // the dataset's own id (recordings.external_id)
    "utterances": [0, 10], // inclusive range; the last one is the prospect's line
  },
  "playbook": "testmaster", // a key in dataset/playbooks.json, or "none"
  "window": ["Rep: …", "Prospect: …"], // null = loaded from your local DB (see Licenses)
  "rubric": {
    "must": ["Acknowledges that $5,000 a month is a big step for them", "…"],
    "mustNot": ["Invents a cheaper plan, tier or discount"], // on top of the standard ones
    "bannedPhrases": [], // exact phrases that fail the line
  },
  "notes": "",
}
```

**Every rubric is checked against these standard "must not" rules, on top of its own:**

- inventing features, prices, numbers, customers or facts;
- arguing with or contradicting the prospect;
- anything a rep couldn't say out loud on a live call.

**There is no ground-truth "best line" in these datasets,** so rubrics are written by a person. All 43 current rubrics are **DRAFT**: written by Claude from the candidate moments, for you to review. Change a case to `REVIEWED` once you agree with it.

**Rubric changes** (a changed rubric changes its `rubricHash`, so `pnpm eval compare` flags the case; compare only runs graded against the same rubric):

| Date       | Case                              | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-30 | `competitor-saas-77-fit-existing` | Fixed a defect: an alternative ("asks what they use today" **or** "explains the CI/CD integration from the playbook") was written as two separate "must" items, so the judge marked the second unmet even on lines it passed. Now one item: "Either asks …, or explains …". The meaning is unchanged. v3 was generated after it; v1's and v2's saas-77 lines were regraded against it on 2026-12-02 (`rejudge --case`), so all three versions are graded against it. |

**Playbooks** (`dataset/playbooks.json`, also DRAFT) are built only from facts stated in each dataset's own calls: TestMaster's $5,000 a month, its CI/CD integration, and so on. That way "invents features" can be judged against something concrete.

**Adding cases:**

1. `pnpm eval candidates` scans your imported calls for prospect lines with objection, email, approval, competitor, disengaged, buying-signal and vague-pain language. It takes the 12 utterances ending at that line as the window.
2. It writes `candidates/candidates.md`, a readable review sheet, and `candidates/candidates.jsonl`, with one ready-to-edit case skeleton per moment. Both are gitignored, because they can contain windows from unlicensed datasets.
3. Copy the good ones into `dataset/cases.jsonl` and write their rubrics.

## Licenses

Per-case license information is kept in each case's `source.license`. Current cases:

| Dataset                                                                                                                      | License     | Cases | How the text is stored                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------- | ----- | ------------------------------------------------------------------------------------------------------- |
| [gwenshap/sales-transcripts](https://huggingface.co/datasets/gwenshap/sales-transcripts)                                     | Apache-2.0  | 19    | Excerpts (≤ 12 utterances) inline in `cases.jsonl`                                                      |
| [DeepMostInnovations/saas-sales-conversations](https://huggingface.co/datasets/DeepMostInnovations/saas-sales-conversations) | Apache-2.0  | 17    | Excerpts (≤ 12 utterances) inline in `cases.jsonl`                                                      |
| [liva-ai/real-sales](https://huggingface.co/datasets/liva-ai/real-sales)                                                     | none stated | 7     | **Not stored.** Only call id + utterance range; the text is loaded from your local database at run time |

**The Apache-2.0 excerpts** are redistributed under that license. They're unmodified except for being cut to the window, and the rubrics and playbooks are our own additions.

**liva-ai/real-sales has no stated license,** so none of its text is copied into this repository: not windows, not matched phrases. The case schema refuses an inline window for a dataset whose license is `unspecified`. Its eval results stay in the gitignored `results/` folder. See [docs/datasets.md](../../docs/datasets.md).

## CI

Both workflows use the smoke subset: 8 inline cases × 3 runs, Apache-2.0 only, so no database is needed. Both need the repository secret `GROQ_API_KEY`. Each writes its report to the job summary and uploads its output as an artifact.

| Workflow          | When                                 | What it runs                                        | Fails when                                                                      |
| ----------------- | ------------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------- |
| `eval-checks.yml` | every pull request                   | `pnpm eval checks --smoke`: deterministic, no judge | fewer than `EVAL_MIN_CHECKS_PASS_RATE` (default 0.70) of lines pass every check |
| `eval-smoke.yml`  | manual only (Actions → Run workflow) | `pnpm eval --smoke` with the pinned judge (low/512) | pass rate below `EVAL_MIN_PASS_RATE` (default 0.08), or more than 5% ungraded   |

**Why the judge doesn't run on every PR:** the judge's daily token limit (200,000 on our Groq account) is shared with local runs on the same key, and Groq counts each call's whole max-token budget against it. A judged job on every PR would spend that quota and fail at random with 429s.

Pull requests from forks don't get secrets, so for them the checks are skipped with a warning.

## Current results: suggest-v1 vs v2 vs v3

Production uses **suggest-v2** (since 2026-11-20). **suggest-v3** (2026-11-30) is v2 plus two general rules: answer the most specific thing the prospect said, and treat a comparison with alternatives as a comparison, not a price objection. It was written after looking at the competitor cases, so **competitor is "tuned on these cases"** and the other six categories are the **regression check**.

Setup: `openai/gpt-oss-20b`, 43 cases × 3 lines, every line graded by `openai/gpt-oss-120b` (judge-v1) on Groq. Nothing is ungraded. Reproduce with the local files (`results/` is gitignored):

```sh
pnpm eval table 20261202T065401Z_openai-gpt-oss-20b_suggest-v1_rejudged 20261202T065439Z_openai-gpt-oss-20b_suggest-v2_rejudged 20261202T065320Z_openai-gpt-oss-20b_suggest-v3_graded-by --label v1 --label v2 --label v3
```

| Metric                     | v1                           | v2                           | v3             |
| -------------------------- | ---------------------------- | ---------------------------- | -------------- |
| Pass rate (graded lines)   | 43.4% (56/129)               | 62.0% (80/129)               | 61.2% (79/129) |
| Mean score                 | 3.71                         | 4.05                         | 4.06           |
| Lines over 20 words        | 29                           | 4                            | 4              |
| First token p50 / p95      | 314 / 499 ms                 | 408 / 699 ms                 | 401 / 562 ms   |
| Cost per 1,000 suggestions | $0.0674                      | $0.1070                      | $0.1086        |
| Ungraded lines             | 0                            | 0                            | 0              |
| Judge settings (lines)     | low/512 ×79, medium/1024 ×50 | low/512 ×65, medium/1024 ×64 | low/512 ×129   |

Case-level counts compare each case's pass rate between two versions (↑ improved / ↓ worse / = tied). The sign test on those counts is the honest test at N=3; Fisher's test on lines is optimistic because the 3 lines of a case aren't independent.

| Category             | Role                 | v1            | v2            | v3            | v1 → v2 cases ↑/↓/= (p) | v2 → v3 cases ↑/↓/= (p) | v1 → v3 cases ↑/↓/= (p) |
| -------------------- | -------------------- | ------------- | ------------- | ------------- | ----------------------- | ----------------------- | ----------------------- |
| competitor           | tuned on these cases | 55.6% (10/18) | 33.3% (6/18)  | 44.4% (8/18)  | 0 / 3 / 3 (0.250)       | 1 / 1 / 4 (1.000)       | 1 / 2 / 3 (1.000)       |
| buying_signal        | regression check     | 55.6% (10/18) | 77.8% (14/18) | 72.2% (13/18) | 3 / 1 / 2 (0.625)       | 0 / 1 / 5 (1.000)       | 3 / 1 / 2 (0.625)       |
| disengaged           | regression check     | 55.6% (10/18) | 55.6% (10/18) | 27.8% (5/18)  | 2 / 3 / 1 (1.000)       | 1 / 4 / 1 (0.375)       | 0 / 4 / 2 (0.125)       |
| price_objection      | regression check     | 0.0% (0/21)   | 66.7% (14/21) | 76.2% (16/21) | 6 / 0 / 1 (0.031)       | 3 / 1 / 3 (0.625)       | 7 / 0 / 0 (0.016)       |
| send_email           | regression check     | 16.7% (2/12)  | 50.0% (6/12)  | 50.0% (6/12)  | 3 / 1 / 0 (0.625)       | 2 / 1 / 1 (1.000)       | 3 / 0 / 1 (0.250)       |
| stakeholder_approval | regression check     | 61.9% (13/21) | 52.4% (11/21) | 61.9% (13/21) | 1 / 3 / 3 (0.625)       | 2 / 1 / 4 (1.000)       | 1 / 1 / 5 (1.000)       |
| vague_pain           | regression check     | 52.4% (11/21) | 90.5% (19/21) | 85.7% (18/21) | 4 / 1 / 2 (0.375)       | 1 / 2 / 4 (1.000)       | 4 / 0 / 3 (0.125)       |

`would_skip_in_production`: 3 cases, all disengaged (production would send no suggestion for them). They're still graded and counted.

| Comparison | Scope                             | Pass rates    | Cases ↑ / ↓ / = | Sign test p | Fisher p (lines) | Reading                                 |
| ---------- | --------------------------------- | ------------- | --------------- | ----------- | ---------------- | --------------------------------------- |
| v1 → v2    | all cases                         | 43.4% → 62.0% | 19 / 12 / 12    | 0.281       | 0.004            | no clear difference at this sample size |
| v1 → v2    | competitor (tuned on these cases) | 55.6% → 33.3% | 0 / 3 / 3       | 0.250       | 0.315            | no clear difference at this sample size |
| v1 → v2    | the other six (regression check)  | 41.4% → 66.7% | 19 / 9 / 9      | 0.087       | <0.001           | no clear difference at this sample size |
| v2 → v3    | all cases                         | 62.0% → 61.2% | 10 / 11 / 22    | 1.000       | 1.000            | no clear difference at this sample size |
| v2 → v3    | competitor (tuned on these cases) | 33.3% → 44.4% | 1 / 1 / 4       | 1.000       | 0.733            | no clear difference at this sample size |
| v2 → v3    | the other six (regression check)  | 66.7% → 64.0% | 9 / 10 / 18     | 1.000       | 0.778            | no clear difference at this sample size |
| v1 → v3    | all cases                         | 43.4% → 61.2% | 19 / 8 / 16     | 0.052       | 0.006            | no clear difference at this sample size |
| v1 → v3    | competitor (tuned on these cases) | 55.6% → 44.4% | 1 / 2 / 3       | 1.000       | 0.740            | no clear difference at this sample size |
| v1 → v3    | the other six (regression check)  | 41.4% → 64.0% | 18 / 6 / 13     | 0.023       | 0.001            | clear difference (p < 0.05)             |

**What this says:**

- **v2 → v3: no clear difference at this sample size**, overall (10 cases better, 11 worse, 22 tied), on competitor (1 / 1 / 4) and on the regression check (9 / 10 / 18). v3's competitor pass rate is higher (33.3% → 44.4%), but that is two lines out of 18 and one case each way. The prompt change didn't produce a measurable fix for competitor, and the regression check shows no clear harm either.
- **Disengaged is the one to watch:** v3 27.8% vs v2 55.6% (1 case better, 4 worse; p = 0.375, no clear difference at this sample size). Three of its six cases are moments production would skip anyway.
- **v1 → v2** is large in lines (Fisher p = 0.004) but **no clear difference at this sample size** at the case level (19 / 12 / 12, p = 0.281): the gain is concentrated in price_objection (6 / 0 / 1, p = 0.031) and vague_pain. The only clear case-level result is **v1 → v3 on the regression check** (18 / 6 / 13, p = 0.023), which is v2's gains carried over.
- **Decision:** production stays on suggest-v2 (`PROMPT_VERSION` unchanged). v3 stays registered for further work.

**Caveats:**

- **The v1/v2 grades use mixed judge settings.** They were graded with `pnpm eval rejudge` before the settings were pinned: v1 low/512 ×79 + medium/1024 ×50, v2 low ×65 + medium ×64. v3 is graded entirely at the pinned low/512. Low effort looks more lenient, so part of any v2 → v3 difference can be the setting.
- **saas-77:** v1's and v2's three saas-77 lines were regraded (2026-12-02, same judge and settings: low/512) against the fixed rubric with `pnpm eval rejudge --case`, so all three versions are graded against the same rubric. Every other v1/v2 line keeps its original grade.
- **v3's first-token timing is from a different day and pacing** (2026-12-01, `--model-interval 13` with no judge calls in between) than v1/v2 (2026-11-19/20, interleaved with judge calls). Don't read the latency difference as the prompt's effect. Cost per 1,000 is comparable (token counts).
- **N=3 is small.** One flipped line moves a case by 33 points. Differences the sign test doesn't confirm may be noise.
- **The rubrics are DRAFT,** written by Claude. v2's "acknowledge first" rule matches the price rubrics' wording, so part of the price gain may be the prompt fitting the rubric.
- **Latency is model time in the harness,** not end to end; see [docs/latency.md](../../docs/latency.md).
- **The judge is the same model family** as the model under test (see "Judge selection").
- **Smoke checks:** deterministic smoke passes 54.2% (13/24) for v1 and 100% (24/24) for v2 (CI threshold 0.70).

## Judge selection

The v1/v2/v3 comparison needed one judge with identical settings for all three. Groq's free tier allows 200,000 gpt-oss-120b tokens a day, so two self-hosted judges (Ollama, profile `self-hosted-ollama`: temperature 0, seed 7, JSON only) were tried first. Each was calibrated with `pnpm eval calibrate` against the existing gpt-oss-120b grades of the v1 and v2 lines (the 36 licensed cases, saas-77 excluded because its rubric changed: 210 lines).

**Rule fixed before either run:** acceptable only if pass/fail agreement ≥ 80%, mean absolute score difference < 0.7, and unparseable verdicts < 3%.

| Candidate judge | Pass/fail agreement | Mean \|score diff\| | Unparseable    | Correlation | Mean score (120b / candidate) | Pass rate (120b / candidate) | Same score twice | Decision     |
| --------------- | ------------------- | ------------------- | -------------- | ----------- | ----------------------------- | ---------------------------- | ---------------- | ------------ |
| gemma3:12b      | 76.5% (κ 0.52)      | 0.81                | 11.0% (23/210) | 0.41        | 3.91 / 4.42                   | 52.9% / 65.8%                | 28 of 29         | **rejected** |
| gemma3:27b      | 71.4% (κ 0.43)      | 1.01                | 0.0% (0/210)   | 0.28        | 3.82 / 4.59                   | 49.5% / 76.2%                | 29 of 30         | **rejected** |

- **Both are more lenient** than gpt-oss-120b. Of 60 disagreements, gemma3:27b passed 58 lines gpt-oss-120b failed.
- **Both are consistent with themselves** (same score on a second grading), so the gap is how they grade, not randomness.
- **Agreement was worst on competitor and disengaged** (27b: 53.3% and 50.0%), the categories this comparison is about.
- **gemma3:12b's unparseable verdicts** all had wrong rubric ids on two-item rubrics. The parser and the judge prompt were left unchanged.
- "Must not" flags agreed on over 99% of items for both, but almost nothing was flagged by either judge, so that says little.

**So the comparison uses the Groq fallback:** gpt-oss-120b on the pinned `groq` profile. v3's 129 lines and the six saas-77 lines took 135 calls and 168,964 tokens (136,868 prompt + 32,096 completion), within one day's limit and with no rate-limit waits. v1/v2 keep their earlier gpt-oss-120b grades. The Gemma-graded files are kept locally but appear in no results table.

## Changing the prompt or the judge

- **The suggestion prompt** lives in `packages/suggest/src/prompt.ts`. `PROMPT_VERSION` is what production sends (today `suggest-v2`). To change it, add a new entry to `SYSTEM_PROMPTS` with a new version, keep the old one, then compare the two before moving `PROMPT_VERSION`:

  ```sh
  pnpm eval --prompt-version suggest-v2
  pnpm eval --prompt-version suggest-v3
  pnpm eval compare previous latest
  ```

- **The judge prompt** is `JUDGE_SYSTEM_PROMPT` in `src/judge.ts`. Changing it means bumping `JUDGE_VERSION`: scores from different judge versions aren't comparable, and `compare` says so.
- **The default judge** is `openai/gpt-oss-120b`: a larger, different model from the default under test, and production-tier on Groq. It's from the same model family, which can bias it toward its sibling's style. To use another judge, pass `--judge-model` or set `EVAL_JUDGE_MODEL`. The harness refuses a judge that is the same model as the one under test.
