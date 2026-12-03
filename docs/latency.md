# Suggestion latency: what we measure and what it means

Latency is Cue's core product metric. Every suggestion stores five timestamps in the `suggestions` table. **Never remove them.**

| Column               | Meaning                                                                | Clock                                                    |
| -------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------- |
| `utterance_end_at`   | The prospect's final transcript arrived. **See the limitation below.** | realtime server                                          |
| `request_sent_at`    | The request to the model was sent.                                     | realtime server                                          |
| `first_token_at`     | The first token of the answer arrived.                                 | realtime server                                          |
| `last_token_at`      | The last token arrived, or we stopped at 20 words.                     | realtime server                                          |
| `client_rendered_at` | The suggestion was painted in the rep's browser.                       | server time plus a browser-measured duration (see below) |

`packages/db` → `toSuggestionTimings()` turns a row into the shared `SuggestionTimings` shape. `packages/evals` → `summarizeEndToEnd()` computes p50 and p95 from those.

## ⚠️ Limitation: replay has no speech-to-text

Replays play the dataset's **own transcript**. Nothing listens to audio, so nothing detects the end of speech. During replay:

- **`utterance_end_at` is when the replay emitted the prospect's final transcript line.** That's the moment a speech-to-text service _would_ deliver its final result. In a live call, the speaker stops first and the final result arrives later.
- So **replay latency excludes the speech-to-text delay**: endpointing (waiting to be sure the speaker stopped) and the transcription itself. On synthetic speech the spike measured roughly 0.4 to 1.4 s at p50, set mostly by the endpointing setting (see the spike section below). Real end-to-end latency will be **higher** than what replay shows.
- **What replay does measure:**
  - saving the final;
  - building the prompt;
  - the model's time to first token and to last token;
  - delivery to the browser and painting.

  In other words, everything Cue controls downstream of the transcript.

**`utterance_end_at` keeps this meaning everywhere: the final transcript arrived.** The speech-to-text spike (`SttSource`, behind `CUE_STT_PROVIDER`, off by default) doesn't change it. With speech-to-text on, `utterance_end_at` is when the provider's final arrived, so it already includes endpointing. The moment speech actually ended (`speech_ended_at`) is only known for synthetic audio, where the script that made the audio knows it. It's written to the spike's results files (`data/stt-spike/`), never to the database. The measured gap is in [Speech-to-text spike (synthetic speech)](#speech-to-text-spike-synthetic-speech) below.

Other replay caveats:

- **Interims are simulated** (a few words at a time), not real speech-to-text partials.
- **Datasets without timestamps** (gwenshap, SaaS) use an estimated pace: about 160 words per minute, with 600 ms between turns. The gap before the rep "speaks" again is artificial. At 2× it's only 300 ms real time, so most suggestions there are cancelled because the rep started talking (see below).

## Audio playback doesn't change the timeline

Replays of recordings with stored audio (real-sales) play the audio in the browser. **The transcript timeline on the realtime server stays the only clock**:

- The server's `state` messages drive the audio. The audio never sends anything back.
- Play, pause, seek and speed go to the server, and the audio follows what the server reports. The audio has no controls of its own, apart from mute.
- So buffering audio never delays a transcript line, a final or a suggestion. The latency timestamps are unaffected.

`apps/web/src/lib/audio-sync.ts` keeps the two together:

- **Measuring drift:** drift is the audio position minus the transcript position. Between server updates, the transcript position is extrapolated at the replay speed. Drift is measured every 250 ms and always shown on the page:
  - within **200 ms**, in sync;
  - beyond that, "drifting", with the number.
- **Correcting drift:** if drift stays beyond 200 ms for **1 s**, the audio is moved back onto the timeline. The correction is counted and shown as a resync ("Resynced 2× (last: 640 ms behind at 3:04)"). It isn't hidden.
- **Seeks:** a seek, or a new session after a backward seek, moves the audio at once. That isn't counted as drift.
- **Other states the page shows:** buffering (the transcript keeps going), audio ended before the transcript, a load error, a browser that blocked autoplay (with an "Enable audio" button), and no audio at instant speed.

## How `client_rendered_at` avoids clock skew

The browser and server clocks can disagree by tens or hundreds of milliseconds, so we never store a browser wall-clock time:

1. The server sends `suggestionCompleted` and records its own send time.
2. The browser measures, with `performance.now()` on its own clock, the time from receiving that message to the frame where the suggestion is painted (two animation frames after React commits). It reports that **duration** (`suggestionRendered{renderDelayMs}`).
3. The server stores `client_rendered_at = send time + renderDelayMs`.

**Caveat:** this leaves out network transit from server to browser. On localhost that's under a millisecond; on a real network it's typically 10 to 50 ms.

## Fast fallback: no suggestion rather than a late one

- **Only at 1× or 2×.** Instant-speed replays skip suggestions entirely.
- **At most one request in flight per session.** A newer prospect line cancels the previous request (`cancelled_newer`).
- **The rep taking the turn cancels it** (`cancelled_rep_spoke`). A short backchannel ("mm-hmm", "right", "yeah, totally") doesn't, because the rep is still listening. See the rule below.
- **Pause, seek, switching to instant, disconnecting and shutdown** also cancel it (`cancelled_stopped`).
- **Deadlines:**
  - No first token within **1.5 s** of the request: dropped (`first_token_timeout`). `SUGGESTION_FIRST_TOKEN_TIMEOUT_MS` sets this.
  - Not finished within **5 s**: dropped (`timeout`).
- **Provider errors:**
  - A **429**: dropped (`rate_limited`), and new suggestions are skipped until the provider's `retry-after` has passed.
  - Other errors: dropped (`api_error`). Nothing is retried.

### When the rep's speech cancels a suggestion

A rep utterance cancels the suggestion in flight only if it has **more than 4 words** or lasts **more than 1.5 s**. Both limits are exclusive: exactly 4 words or exactly 1500 ms still counts as a backchannel.

- **While the rep is talking** (interims), it checks the words and speaking time so far. A real reply cancels as soon as it crosses either limit, and a backchannel never gets that far.
- **When the line is final,** it checks the whole utterance.
- **Where to change it:** `REP_CANCEL_MAX_WORDS` and `REP_CANCEL_MAX_MS` in `apps/realtime/src/suggestions/backchannel.ts`. The engine also accepts custom limits through its `backchannel` option.

Why: in real calls the rep often says "mm-hmm" while the prospect is still talking. In the first real Groq replay (2026-11-17), 3 of 4 suggestions were cancelled this way.

What it does to the numbers: the timestamps don't change. Fewer suggestions are dropped as `cancelled_rep_spoke`, so more of them reach `last_token` and `rendered_in_client`, and the completed sample includes some that would have been cancelled before.

Known limit: in replay, the duration comes from the transcript's own timestamps (recording time, so at 2× the 1.5 s limit passes in 0.75 s of wall time).

#### Recordings with estimated timing: rep speech never cancels

On recordings with `timing = 'estimated'` (the text-only datasets, gwenshap and saas, which are the only ones in the deployment), **rep speech doesn't cancel suggestions at all** (since 2026-11-21). The switch is `repSpeechCanCancel(timing)` in `backchannel.ts`, passed to the engine as `cancelOnRepSpeech`. Recordings with real timing (real-sales) keep the rule above.

**Why:**

- **The rep's timing is invented.** Those transcripts have no timestamps. The importer gives every utterance 375 ms per word (at least 800 ms) with a fixed 600 ms between turns. So "the rep started talking" is an artefact of our estimate, not something a rep did.
- **Cancelling would bias the latency sample.** At 1× the rep's reply starts 0.6 s after the prospect's line and crosses the 1.5 s limit about 2.1 s after it (about 1.05 s at 2×). The suggestions still streaming at that point are the slowest ones. Cancelling only those would leave the fast ones in the sample and make p95 look better than it is.

**What still cancels on these recordings:** a newer prospect line, pause, seek, speed change, disconnect, and the 1.5 s first-token deadline.

**Why not lengthen the estimated pause between turns instead:**

- It would change the imported timeline for every turn, not just after prospect lines. That means dead air throughout the replay and longer recordings, and everything would have to be re-imported.
- It would only move the bias, not remove it. Whatever the pause, the slowest suggestions would still be the ones cut off.

**What it does to the numbers:** the timestamps are unchanged. On estimated recordings, no suggestion is dropped as `cancelled_rep_spoke`. Suggestions that used to be cancelled now complete, so the completed sample grows and its p95 includes the slow tail.

### Which prospect lines get a suggestion

Since 2026-11-22, an **isolated short prospect reply** gets no suggestion. "Short" means **at most 3 words with no question mark**, for example "yeah", "okay sure" or "mm-hmm". There's nothing to answer, and a suggestion would only get in the rep's way.

- **Three short replies in a row trigger a suggestion.** A prospect who keeps answering "yeah… sure… okay" is disengaging, which is exactly when the rep needs help (the eval has a "disengaged" category for this).
  - The run counts prospect lines only. Rep lines in between don't break it.
  - It resets after a substantive line, and after it triggers.
- **Substantive lines trigger as before:** more than 3 words, or any line with a "?".
- **A skipped reply doesn't cancel the suggestion in flight.** A prospect "mm-hmm" while the previous answer streams is the prospect-side twin of the rep backchannel rule. Every other cancel still applies.
- **Where to change it:** `PROSPECT_SKIP_MAX_WORDS` (3) and `DISENGAGED_RUN_LENGTH` (3) in `packages/suggest/src/prospect-trigger.ts` (shared with the eval harness). The engine also accepts custom limits through its `prospectTrigger` option.
- **The run lives in memory.** After a reconnect or server restart it starts again from 0.

**Skips are recorded, not silent.** A skipped line gets a `suggestions` row with `status = 'skipped'` and `skip_reason = 'prospect_backchannel'`. Only `utterance_end_at` is set, because no request was sent. Nothing is sent to the browser.

**What it does to the numbers:**

- The five timestamps are unchanged for every requested suggestion.
- **Skipped rows are never latency samples.** `/latency` leaves them out of the samples and out of the "of N suggestions" count, and shows them on a separate "Skipped" card, by reason.
- **Fewer `cancelled_newer` drops.** A short reply used to cancel the suggestion still streaming for the previous line. It no longer does, so more suggestions complete.

**The eval doesn't see this rule.** `pnpm eval` calls the prompt directly, never the realtime engine, so it grades a line for every case. 3 of the 6 "disengaged" cases end on an isolated short reply that production would now skip.

A dropped suggestion is stored with `status = 'failed'` and its `failure_reason`, so p50 and p95 can be computed over completed suggestions while the drop rate is tracked separately. Report both: excluding drops makes latency look better than it is.

## Prompt caching

The prompt is ordered from most to least stable:

1. the static system prompt (`prompt_version`);
2. the playbook;
3. the last 12 utterances.

That way a provider's automatic prefix caching can reuse the leading tokens. As of 2026-11-17, Groq documents automatic prefix caching for its `openai/gpt-oss-*` models, which includes the default `openai/gpt-oss-20b`. Hits aren't guaranteed, and the cache expires after a while without use.

## The default model and reasoning settings

The default is `openai/gpt-oss-20b` (`GROQ_MODEL` changes it). The first choice, `llama-3.1-8b-instant`, returned `404 model_not_found` for our Groq account.

gpt-oss is a **reasoning model**: it writes hidden "thinking" tokens before the visible answer. That affects latency, because the first _visible_ token only arrives after the reasoning. It's sent with:

- `reasoning_effort: "low"`: less thinking, so the visible answer starts sooner.
- `include_reasoning: false`: the reasoning isn't streamed to us.
- `max_completion_tokens: 512`: with only 48, the reasoning used up the whole budget and no answer came back.

The visible line is still capped at 20 words, and generation stops as soon as it gets there.

A single check on 2026-11-17 returned a full answer in about 300 ms. That's one request, not a latency result.

## Latency in the offline evals

`pnpm eval` (packages/evals) also reports first-token p50/p95. It measures from the moment the harness sends the request to the first visible token, against the real provider, for every generated line. Lines whose first token arrives after the 1.5 s deadline are counted.

That's a different measurement from replay: there is no transcript emission, no database save and no browser. Report it as "model time to first token in the eval harness", never as end-to-end latency. Its cost-per-1,000 figure comes from the provider's own token counts, which include hidden reasoning tokens, multiplied by the prices in `packages/evals/src/pricing.ts`.

## The prompt changes latency too (suggest-v2)

On 2026-11-20 production moved from prompt `suggest-v1` to `suggest-v2`. v2 tells the model to count the words in its line before answering. The model does that counting in hidden reasoning tokens, before the first visible token, so `first_token` comes later:

| Eval harness, gpt-oss-20b, 43 cases × 3 (model time) | suggest-v1 | suggest-v2 |
| ---------------------------------------------------- | ---------- | ---------- |
| First token p50 / p95                                | 314/499 ms | 408/699 ms |
| Hidden reasoning tokens, median                      | 11         | 100        |
| Over the 1.5 s deadline                              | 0          | 0          |

- **About +94 ms p50 and +200 ms p95** of model time. End-to-end latency (`utterance_end` → `rendered_in_client`) grows by about the same, since the extra time sits between `suggestion_request_sent` and `first_token`.
- **Measured in the eval harness, not end to end.** Confirm it with replays once there's a real end-to-end p50/p95.
- **The trade:** v1 had 29 of 129 lines over 20 words, which production cut off mid-sentence; v2 had 4. The pass rate went from 43.4% to 62.0% (packages/evals/README.md).

## Measured numbers

Only record numbers measured against a **real** provider, with the date, model and sample size. Numbers from the mock model used in tests and local smoke checks (fixed delays) are not latency results.

### Deployed replays, 2026-11-24

**Setup:** Vercel + Render + Supabase (free tiers), real Groq `openai/gpt-oss-20b`, prompt `suggest-v2/no-playbook`, gwenshap and saas replays at 1×. From `/latency`.

**Samples:** 185 suggestions with all five timestamps, out of 190 requested. 0 were dropped, 5 were incomplete, and 6 short prospect replies were skipped (not counted).

| Stage (ms)                                             | p50 | p95 | max    |
| ------------------------------------------------------ | --- | --- | ------ |
| Cue pipeline (`utterance_end` → `request_sent`)        | 6   | 13  | 422    |
| Time to first token (`request_sent` → `first_token`)   | 320 | 599 | 1,148  |
| Rest of the line (`first_token` → `last_token`)        | 22  | 30  | 200    |
| Delivery + paint (`last_token` → `rendered_in_client`) | 28  | 37  | 10,327 |
| Line ended → first token                               | 325 | 671 | 1,153  |
| End to end (`utterance_end` → `rendered_in_client`)    | 379 | 909 | 10,679 |

**What this includes and excludes:**

- **No speech-to-text.** In replay, `utterance_end` is when the transcript line was emitted.
- **Network is real.** Render → Groq time is inside time to first token; Render → browser time is inside delivery + paint.

**The outliers:**

- **Paint max, 10.3 s:** this looks like a background tab, where the browser throttles the frame callbacks that report "painted". p95 is unaffected.
- **First token max, 1,148 ms:** under the 1.5 s drop deadline, so nothing was dropped.

## Speech-to-text spike (synthetic speech)

> **Every number in this section is from synthetic speech (text-to-speech), not real-call audio.** Treat it as the floor for what a real call costs, not as real-call performance. Real calls have overlapping speech, hesitations, accents and network jitter that a clean TTS voice doesn't.

Measured 2026-12-02 on branch `stt-spike`. It isn't deployed: `CUE_STT_PROVIDER` is `off` by default and config refuses anything else in production.

### What was measured

**Endpointing delay** = when the final transcript arrived − when the speech actually ended. It's the gap between the end of speech and `utterance_end_at`, the stage replay leaves out.

- **Audio.** 20 gwenshap calls (Apache-2.0 transcripts), synthesized locally with Piper (`vits-piper-en_US-libritts_r-medium`, CC BY 4.0, 8 voices). That's 389 lines and 44.7 min per channel, with 600 ms of silence between turns.
  - **No real-sales audio went to any third-party service.** `SttSource` runs a cloud privacy guard before opening a cloud stream. It refuses audio outside `data/blobs/synthetic/`, audio whose manifest isn't marked synthetic, local-only datasets (real-sales), and any license other than Apache-2.0.
- **Clean and degraded, side by side.** Each call has a **clean** version (16 kHz) and a **degraded** version: band-limited to 300–3400 Hz, 8 kHz μ-law, white noise at 20 dB SNR. Both are time-aligned to the same lines.
- **Ground truth.** The script that made the audio knows where each line's speech ends, measured by energy on the clean audio (10 ms frames, −40 dB). The harness takes the wall-clock time it actually sent the 20 ms chunk containing that point and corrects it to the exact sample.
- **Real time, real pipeline.** Audio goes through the same `SttSource` code the server uses, paced at 1× on the wall clock. Both speakers are streamed (one stream per channel), and 2 calls run at once. That's 4 audio streams, kept under the home uplink limit (see the uplink caveat).
- **Matching finals to lines.** A final closes every line whose speech ended since the previous final, and its delay is measured against the last of them.
  - An **early split** is a final that closes no line: the provider ended a turn mid-line.
  - A line closed together with another is **merged**. A line never closed is **missed**. There were none of either in any run.
- **WER** (word error rate) is reported **raw**, and **normalized** after spelling out numbers, unifying okay/ok and expanding contractions. The normalized figure is the fairer one: the raw one counts "3" vs "three" as an error.
- **Providers:**
  - **Deepgram** `nova-3` (cloud), with `endpointing` at 300 ms and 800 ms and `utterance_end_ms=1000` as the fallback. A turn ends on `speech_final`, or on `UtteranceEnd` if that never comes.
  - **sherpa-onnx** streaming zipformer (`en-2023-06-26`, int8), **fully local**, with `rule2MinTrailingSilence` at 0.4 s and 0.8 s.

### Results

Wall-clock endpointing in ms. 20 calls, 389 lines per variant, every line measured. Synthetic speech.

| Provider, setting     | Audio    | p50   | p95   | max   | Early splits | WER raw | WER normalized |
| --------------------- | -------- | ----- | ----- | ----- | ------------ | ------- | -------------- |
| Deepgram, 300 ms (b)  | clean    | 518   | 1,258 | 1,374 | 4            | 3.7%    | 2.9%           |
| Deepgram, 300 ms (b)  | degraded | 395   | 1,177 | 3,862 | 140          | 5.8%    | 5.1%           |
| Deepgram, 300 ms (a)  | clean    | 537   | 1,254 | 2,280 | 5            | 3.7%    | 2.9%           |
| Deepgram, 300 ms (a)  | degraded | 405   | 1,232 | 3,834 | 141          | 5.9%    | 5.1%           |
| Deepgram, 800 ms      | clean    | 1,055 | 1,347 | 1,576 | 6            | 3.7%    | 2.9%           |
| Deepgram, 800 ms      | degraded | 961   | 2,311 | 4,649 | 4            | 5.5%    | 4.7%           |
| sherpa (local), 0.4 s | clean    | 988   | 1,217 | 1,500 | 46           | 16.4%   | 15.3%          |
| sherpa (local), 0.4 s | degraded | 958   | 1,201 | 1,331 | 93           | 31.7%   | 30.6%          |
| sherpa (local), 0.8 s | clean    | 1,396 | 1,642 | 1,815 | 10           | 16.4%   | 15.3%          |
| sherpa (local), 0.8 s | degraded | 1,352 | 1,595 | 1,731 | 10           | 31.7%   | 30.6%          |

Deepgram at 300 ms was run twice (a, b) to check repeatability. p50 and p95 agree within about 55 ms.

**Deepgram's p95 comes from its fallback, not its endpointer.** Split by what ended the turn (300 ms, run b):

| What ended the turn                    | Audio    | Turns | p50   | p95   |
| -------------------------------------- | -------- | ----- | ----- | ----- |
| `speech_final` (the 300 ms endpointer) | clean    | 349   | 508   | 595   |
| `UtteranceEnd` (1 s word-gap fallback) | clean    | 40    | 1,254 | 1,338 |
| `speech_final`                         | degraded | 361   | 387   | 659   |
| `UtteranceEnd`                         | degraded | 28    | 1,216 | 2,583 |

- About 10% of lines end on the fallback, which takes about 1.25 s. That alone sets p95.
- With noise at 800 ms, 119 of 389 degraded lines end on the fallback (88 clean). That's where the 2.3 s p95 comes from. Noise keeps Deepgram from hearing 800 ms of clean silence, so it falls back.
- A lower `utterance_end_ms` can't fix it: 1,000 ms is Deepgram's minimum.

**What the results say:**

- **Deepgram at 300 ms is the only setting near half a second at p50** (518 ms clean), and it has by far the best transcripts (2.9% normalized WER clean, 5.1% degraded). The cost is early splits on degraded audio: 140 of about 530 turns end mid-line. Each split would trigger a suggestion on half a sentence. The prospect-trigger rules would skip many of those, but not all.
- **800 ms buys almost nothing on clean audio** (6 vs 4 early splits) for about +540 ms p50. On degraded audio it removes the splits, but the fallback tail gets worse.
- **sherpa (local) is slower and much less accurate,** but it never sends audio anywhere and its delay is predictable: about the rule2 setting plus 550 ms, with a tight p95. WER doubles on telephone-band audio (16% → 31%). The model was trained on wideband speech.
- **No setting meets the 1 s goal at p95 end to end** (see the budget below).

### Is "degraded is faster" an artifact? Mostly, yes.

Degraded audio looks faster than clean in every run. Per line, degraded − clean, median:

- Deepgram 300 ms: −125 to −132 ms
- Deepgram 800 ms: −97 ms
- sherpa: 0 to 3 ms (mean −36 to −40 ms)

That isn't the endpointer speeding up. It's the ground truth.

- **The telephone band moves the end of speech earlier.** Ground truth is measured on clean audio. Cutting everything above 3.4 kHz removes the quiet tails of words (final "s", "t", breaths). Re-measured on band-limited audio without noise, speech ends **70 ms earlier at p50** (p5 −160 ms, p95 −10 ms), and earlier on 372 of 389 lines. In degraded audio, speech really does end about 70 ms before the clean ground truth says. The endpointer starts counting silence 70 ms sooner and gets credit for it.
- **Scored against the band-limited ground truth, sherpa's degraded audio is slightly slower,** not faster (rule2 0.8 s, audio time, p50 / p95):

  | Audio                   | vs clean truth | vs band truth |
  | ----------------------- | -------------- | ------------- |
  | clean                   | 1,370 / 1,620  | (n/a)         |
  | band only (no noise)    | 1,360 / 1,600  | 1,430 / 1,690 |
  | degraded (band + noise) | 1,330 / 1,560  | 1,410 / 1,630 |

  Band-limited and degraded audio take 40–60 ms longer at p50 than clean audio against clean truth. The noise itself changes little: degraded is within about 20 ms of band-only.

- **For Deepgram, the band shift explains about 70 ms of its 125 ms advantage at 300 ms.** The rest comes with the 140 early splits. A split leaves a short last segment, and its final arrives sooner. So degraded "speed" at 300 ms is partly mid-line finals. The band-only variant wasn't run through Deepgram, which would have cost network time. That split between band and noise is an estimate from the sherpa check, not a Deepgram measurement.
- **Practical reading:** compare clean numbers between settings, and treat degraded numbers as about 70 ms optimistic at p50. The degraded p95 isn't optimistic: noise pushes Deepgram onto its slow fallback.

### Latency budget with endpointing added

The endpointing row is from this spike: **synthetic speech, local runs, 2026-12-02**. The other numbers are the deployed replays of 2026-11-24 (185 suggestions, 379 / 909 ms end to end).

| Provider, setting     | Audio    | Endpointing p50 / p95 | + replay end to end (379 / 909) | ≈ speech ended → rendered, p50 / p95 |
| --------------------- | -------- | --------------------- | ------------------------------- | ------------------------------------ |
| Deepgram, 300 ms      | clean    | 518 / 1,258           | 379 / 909                       | **897 / 2,167**                      |
| Deepgram, 300 ms      | degraded | 395 / 1,177           | 379 / 909                       | **774 / 2,086**                      |
| Deepgram, 800 ms      | clean    | 1,055 / 1,347         | 379 / 909                       | **1,434 / 2,256**                    |
| Deepgram, 800 ms      | degraded | 961 / 2,311           | 379 / 909                       | **1,340 / 3,220**                    |
| sherpa (local), 0.4 s | clean    | 988 / 1,217           | 379 / 909                       | **1,367 / 2,126**                    |
| sherpa (local), 0.4 s | degraded | 958 / 1,201           | 379 / 909                       | **1,337 / 2,110**                    |
| sherpa (local), 0.8 s | clean    | 1,396 / 1,642         | 379 / 909                       | **1,775 / 2,551**                    |
| sherpa (local), 0.8 s | degraded | 1,352 / 1,595         | 379 / 909                       | **1,731 / 2,504**                    |

- **Adding percentiles is an approximation.** The two stages were measured in different runs on different lines, so the sum isn't the percentile of the sum. Two slow stages rarely land on the same line, so the summed p95 is an upper estimate. The p50 sum is closer to what a combined run would show.
- **Degraded rows are about 70 ms optimistic at p50** (see the artifact above).
- **Against the 1 s goal (speech ended → first token, 325 / 671 ms in replay):** Deepgram 300 ms is inside it at p50: **843 ms** clean, 720 ms degraded (about 70 ms optimistic, and partly mid-line finals). At p95 it's about 1.9 s, outside. Every other setting is over 1 s even at p50.
- **No Groq call was made for this table.** It adds the spike's endpointing to the deployed replay numbers. An end-to-end run with STT and Groq together (2–3 calls, because each call uses about 35k of the 200k daily Groq tokens shared with the live site) is pending, and will only run when approved.

### Caveats

- **Synthetic speech.** TTS lines end cleanly, with no trailing "um", no overlap, and the same 600 ms gap every time. Real calls will have more early splits, more fallback endings and a longer tail.
- **Home uplink.** About 4 Mbit/s up holds roughly 4 real-time 16 kHz streams. A first attempt at 8 calls at once (16 streams) saturated it, and every Deepgram stream timed out. Those results were thrown away.
  - The harness now records the socket backlog (audio queued but not yet sent). Run a had brief backlogs, 0.15% of sends, up to about 2 s queued once, which probably caused its 2,280 ms clean max. Run b peaked at about 0.2 s, and its p50/p95 match run a within 20 ms and 55 ms.
- **sherpa decodes on the harness's event loop.** Event-loop delay p99 was 58–82 ms. Chunks went out up to 40–54 ms late at p95 (Deepgram runs: 15 ms). That's why the wall-clock p50 is about 40 ms (38–46) above the audio-time p50. A production setup would decode in a worker thread.
- **Timer granularity.** On Windows timers are about 15 ms, so individual delays carry ±15 ms of jitter. That's small next to the differences above.
- **One call pattern.** gwenshap calls are scripted sales conversations, with long rep lines and short prospect lines. Results are pooled over both speakers.

### Reproducing

Commands, model downloads and the dataset rules are in `spikes/stt/README.md`.

- **Results:** `data/stt-spike/harness-<provider>-<setting>-<tag>-<time>.{jsonl,summary.json}`, one JSON line per final with `speech_ended_at`, `finalAt`, the matched line and what ended the turn. Plus `degraded-check.log` and `speculation-check.log`.
- **Running it:**
  - `npm run harness -- --provider deepgram --setting 300 --concurrency 2`
  - `npm run degraded-check`
  - `npm run speculation-check`
  - All run in `spikes/stt/`, outside the pnpm workspace.

### Future work: speculating on interim transcripts

Endpointing is now the largest stage in the budget, bigger than the model's time to first token. The way around it is to stop waiting for it.

- **Start the suggestion request on a stable interim** instead of the final: for example, when the interim text hasn't changed for N ms. The estimate below shows N has to be longer than the recognizer's interim update interval.
- **Discard the speculative answer** if the final text differs materially, or if the speaker keeps talking.
- **What it could buy:** most of the 300–1,000 ms of endpointing would overlap with the model's 320 ms time to first token.
- **What it costs:**
  - Wasted model calls on lines that keep going. That matters against the 200k-token daily Groq limit.
  - A risk of answering half a sentence. On degraded audio at 300 ms, 140 of about 530 turns were already early splits.
  - Two new numbers to track: the speculation hit rate, and tokens per shown suggestion.
- **It needs a new timestamp** for when the speculative request was sent. `utterance_end_at` would keep meaning "final transcript arrived".
- **Not built.** The estimate below is a simulation over sherpa's interims. A built version would still need measuring end to end.

### Speculation estimate (synthetic speech, simulated, sherpa only)

> **An estimate from a simulation on synthetic speech (text-to-speech), not a measurement of a built system.** Nothing speculative was built. No Groq or Deepgram calls were made. Measured 2026-12-03.

**Method** (`npm run speculation-check`, local, audio time):

- The prospect channel of the same 20 synthetic calls (189 prospect lines) was replayed through sherpa (rule2 0.4 s and 0.8 s), recording every change of the interim text.
- **A speculative start** fires when the interim text has been non-empty and unchanged for N ms (150, 250, 350). It fires again whenever the text changes and then holds still for N ms.
- **Wasted start:** the interim text changed after the start, before the final, so its answer would be thrown away. The change comes from more speech, or from the recognizer adding the last word late. Wasted starts are costed at **about 1,000 tokens each**.
- **Surviving start:** a start whose text equals the final's. **Head start** = final arrival − surviving start, per prospect line.
- A line whose final has no surviving start gets no head start. It falls back to waiting for the final, as today.

**sherpa updates its interim text every 320 ms** (p10, p50 and p90 are all 320 ms, one decode chunk of the streaming model). That interval decides everything below.

| rule2 | Audio    | N      | Lines with a head start | Head start p50 / p95 | Wasted / all starts | Wasted rate | Wasted per prospect line | Wasted tokens per call |
| ----- | -------- | ------ | ----------------------- | -------------------- | ------------------- | ----------- | ------------------------ | ---------------------- |
| 0.4 s | clean    | 150 ms | 189 (100%)              | 480 / 480 ms         | 2,318 / 2,530       | 92%         | 12.3                     | ~116k                  |
| 0.4 s | clean    | 250 ms | 189 (100%)              | 380 / 380 ms         | 2,318 / 2,530       | 92%         | 12.3                     | ~116k                  |
| 0.4 s | clean    | 350 ms | 124 (66%)               | 280 / 280 ms         | 37 / 166            | 22%         | 0.20                     | ~1.9k                  |
| 0.4 s | degraded | 150 ms | 189 (100%)              | 480 / 480 ms         | 2,170 / 2,394       | 91%         | 11.5                     | ~109k                  |
| 0.4 s | degraded | 250 ms | 189 (100%)              | 380 / 380 ms         | 2,170 / 2,394       | 91%         | 11.5                     | ~109k                  |
| 0.4 s | degraded | 350 ms | 127 (67%)               | 280 / 280 ms         | 67 / 203            | 33%         | 0.35                     | ~3.4k                  |
| 0.8 s | clean    | 150 ms | 189 (100%)              | 800 / 800 ms         | 2,335 / 2,530       | 92%         | 12.4                     | ~117k                  |
| 0.8 s | clean    | 250 ms | 189 (100%)              | 700 / 700 ms         | 2,335 / 2,530       | 92%         | 12.4                     | ~117k                  |
| 0.8 s | clean    | 350 ms | 189 (100%)              | 600 / 600 ms         | 54 / 249            | 22%         | 0.29                     | ~2.7k                  |
| 0.8 s | degraded | 150 ms | 189 (100%)              | 800 / 800 ms         | 2,198 / 2,391       | 92%         | 11.6                     | ~110k                  |
| 0.8 s | degraded | 250 ms | 189 (100%)              | 700 / 700 ms         | 2,198 / 2,391       | 92%         | 11.6                     | ~110k                  |
| 0.8 s | degraded | 350 ms | 189 (100%)              | 600 / 600 ms         | 98 / 291            | 34%         | 0.52                     | ~4.9k                  |

"Per call" is per synthetic call: about 9.5 prospect lines in 2.2 minutes of audio.

**What it says:**

- **N below 320 ms is unusable with sherpa.** A rule with N under the update interval fires between every update while the prospect is still talking. That's about 12 wasted starts per prospect line, roughly 110–117k tokens per call. A full call costs about 35k tokens today, and the daily Groq limit is 200k, shared with the live site. N = 150 and N = 250 give identical counts for the same reason: both are inside one 320 ms step.
- **N = 350 ms (just over one step) is the only workable setting here:**
  - Wasted starts: **22% of starts clean, 33–34% degraded**, which is 0.2–0.5 per prospect line. That's about **2–5k extra tokens per call**, or roughly +5–14% on a 35k-token call.
  - Almost all of them fire **during** a line, at the pause between two sentences of a multi-sentence reply. Degraded audio has more of them, probably because noise and band-limiting make the recognizer pause its output more often.
  - Head start: **600 ms at rule2 0.8 s** (every line) and **280 ms at rule2 0.4 s** (only 66–67% of lines). At 0.4 s the final often arrives less than 350 ms after the last word appears, so there's nothing to win on those lines.
- **What that would mean for endpointing** (subtracting from the wall-clock p50 in the results table, a rough estimate):
  - rule2 0.8 s clean: 1,396 − 600 ≈ **800 ms**.
  - rule2 0.4 s clean: 988 − 280 ≈ **710 ms**, on two-thirds of lines.
  - Both are still slower than Deepgram at 300 ms without speculation (518 ms p50), and sherpa's transcripts are worse (15% vs 3% normalized WER).
- **p50 equals p95 because synthetic speech is too regular.** Every interim change lands on a 320 ms step, TTS lines end cleanly, and the final follows the last change after a fixed number of steps. Real speech would spread these values, and the wasted rate would likely be higher, from hesitations, "um"s and trailing words.

**Deepgram wasn't simulated.** The harness didn't record interim timings, and new Deepgram calls were out of scope. All that can be said from the existing finals is an upper bound. A start can't come earlier than N ms after the last interim change, so at 300 ms endpointing (`speech_final` p50 508 ms on clean audio) the head start is at most about 508 − N ms at p50, before recognition lag. That's at most about 360 / 260 / 160 ms for N = 150 / 250 / 350. Measuring it would need a harness run that logs interims.

**Caveats:**

- Audio time, not wall clock (in-process sherpa adds about 40 ms on the wall clock).
- The prospect channel only. Rep lines were never sent, so there's no cross-talk.
- The model cost of a wasted start is a flat assumption (~1,000 tokens). Its real cost depends on the prompt size and on whether the request is cancelled before the answer finishes.
