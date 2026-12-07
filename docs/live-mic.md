# Live microphone mode (local only)

Live mode lets you speak both sides of a practice call into your own microphone
and see the coach's suggestions in real time. It exists to measure **real-voice,
end-to-end latency** that the synthetic speech-to-text spike
([latency.md](latency.md#speech-to-text-spike-synthetic-speech)) could not.

It is a local development tool. It is off by default, refused in production
and never deployed. Replay mode, `render.yaml` and Vercel are unchanged.

## Rules

- **Your own voice only.** No other person's audio, no recordings, no real
  sales calls, no tab or screen capture (the page asks for the microphone
  only).
- **The audio goes to Deepgram**, a third-party speech-to-text service. The
  page shows this notice the whole time it is open.
- **Audio is never stored or logged**, neither in the browser nor in the
  realtime server. The server forwards each 20 ms frame to Deepgram and keeps
  nothing. Only the transcript text is saved, as live-mode utterances
  (`calls.mode = 'live'`), using the same save-before-send rule, single-use
  auth tickets and session resume as replay.
- **Groq is only used when explicitly planned.** One session with the default
  cap costs about **15k Groq tokens** (15 requests × ~1k tokens), from the
  200,000-token daily limit shared with the live site.

## Flags

| Variable               | App                  | Default | Notes                                                                                                                 |
| ---------------------- | -------------------- | ------- | --------------------------------------------------------------------------------------------------------------------- |
| `CUE_LIVE_MIC`         | realtime **and** web | `off`   | `on` enables it. Both apps refuse to start with it on when `NODE_ENV=production`; the web app also refuses on Vercel. |
| `DEEPGRAM_API_KEY`     | realtime             | unset   | Required when `CUE_LIVE_MIC=on`. Lives only in your local `.env`.                                                     |
| `LIVE_MAX_SUGGESTIONS` | realtime             | `15`    | Groq requests per live session. Skipped turns don't count.                                                            |
| `GROQ_API_KEY`         | realtime             | –       | Set it to an empty value (a single space in PowerShell) to run with no suggestions and no Groq tokens.                |

With the flag off, `/live` returns 404, the nav link doesn't exist, and the
realtime server answers binary frames exactly as before (close 4401).

Speech-to-text reuses the spike's Deepgram provider: nova-3, 300 ms
endpointing, with `UtteranceEnd` as the fallback.

## Running it

Use Chrome or Edge (the page needs a 16 kHz `AudioContext` with
`AudioWorklet`; Firefox refuses it and the page says so), on `localhost`.

bash / Git Bash:

```sh
docker compose up -d postgres
# terminal 1 (empty GROQ_API_KEY = transcript only, no Groq tokens)
CUE_LIVE_MIC=on GROQ_API_KEY= pnpm --filter @cue/realtime dev
# terminal 2
CUE_LIVE_MIC=on pnpm --filter @cue/web dev
```

PowerShell (`VAR=value cmd` doesn't work there):

```powershell
docker compose up -d postgres
# terminal 1. Use a single space, not '': PowerShell deletes a variable set to '',
# and then the real key is loaded from .env and Groq is ON.
$env:CUE_LIVE_MIC='on'; $env:GROQ_API_KEY=' '; pnpm --filter @cue/realtime dev
# terminal 2
$env:CUE_LIVE_MIC='on'; pnpm --filter @cue/web dev
```

Either way, check that the realtime log says `GROQ_API_KEY is not set` before
you speak. `$env:` settings last until that PowerShell window closes.

Open <http://localhost:3000/live>, press **Start microphone** and allow the
microphone. **R** sets the speaker to the rep and **P** to the prospect. A switch also
finalizes the current turn (Deepgram `Finalize`). Suggestions follow
prospect turns. **Pause** stops sending audio and closes the Deepgram stream.
**Release microphone** also turns off the browser's mic indicator.

## Limits enforced by the server

- Frames: 16 kHz mono PCM16 LE, 20 ms (640 bytes), even length, at most
  4096 bytes. Anything else closes with 4413.
- Rate: at most 1.5× real time over 5 s, otherwise close 4430. The browser
  doesn't reconnect after 4413 or 4430.
- Audio is only accepted for a live session on that socket, and only while it
  is playing.
- If the Deepgram stream fails, the server retries once after 1 s. If that also fails, it
  pauses the session and the page offers **Resume**.

## What is measured

For every final transcript, the realtime server appends one line to
`data/live-mic/live-measurements.jsonl` (gitignored). Each line holds numbers
and labels only, never audio or transcript text, and carries the label "live
microphone, the developer's own voice (not synthetic speech, not a real
call)".

| Field                                                       | Meaning                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `speechEndedAt`                                             | Wall clock when the last word actually ended: arrival of the audio frame containing Deepgram's last-word end time, minus the rest of that frame.                                                                                                 |
| `finalAt`, `endpointingMs`                                  | When the final arrived, and `finalAt − speechEndedAt`.                                                                                                                                                                                           |
| `via`                                                       | What ended the turn: `speech_final` (endpointing), `utterance_end` (fallback) or `finalize` (a speaker switch).                                                                                                                                  |
| `firstInterimAt`, `providerStartAt`, `firstWordToInterimMs` | The first interim of the turn, when the audio at Deepgram's first-word time arrived, and the gap between them. **This is the primary speech-start measure.** The rep-cancel timer starts at the first interim, so this shows how late it starts. |
| `onsetAt`, `onsetToInterimMs`                               | Secondary: the first frame above −40 dBFS since the last turn boundary (a speaker switch or a final), or after ≥300 ms below −45 dBFS.                                                                                                           |
| `endedBy`                                                   | `endpointing` (`speech_final` / `utterance_end`), `key_press` (Deepgram's answer to the `Finalize` a switch sends) or `other` (the stream closed on pause).                                                                                      |
| `switchToFinalMs`                                           | For a switch made mid-turn: time from the switch to its final.                                                                                                                                                                                   |
| `providerBacklogBytes`                                      | Audio buffered toward Deepgram when the final arrived (should be ~0).                                                                                                                                                                            |

**Live end-to-end latency** = `suggestions.client_rendered_at −
speechEndedAt`, joined on `utteranceId`. It covers endpointing, the server,
Groq and rendering. It doesn't include network time from the browser to the
server, which is negligible on localhost.

**Every summary reports two buckets separately**: turns ended by endpointing
and turns ended by a key press. A key-press turn's latency partly measures when
the key was pressed, so the two must not be mixed. Print a summary with:

```sh
pnpm --filter @cue/realtime live:summary -- --since 2026-12-06T21:00   # or --session <id prefix>
```

It reads the measurements file and the matching suggestion timestamps from the
local database, and prints numbers only (no transcript or suggestion text).

The two clocks are the same machine's (browser and server both on
localhost), but `client_rendered_at` comes from the browser, so treat
differences under ~5 ms as noise.

How this differs from the synthetic spike: one real voice (the developer's), one room,
one headset, with the browser's echo cancellation, noise suppression and
auto gain on. That makes it more realistic than TTS audio, but it is still a
single speaker reading a script, not a real call with crosstalk. Don't
generalise it beyond that.

## Smoke test (Deepgram only, no Groq)

The first run checks the pipeline and the three open questions:
(a) whether Deepgram marks its answer to `Finalize` with `from_finalize`, and how
long a switch takes to produce a final; (b) the onset-to-first-interim lag; (c) any turn
given the wrong role.

1. Use Chrome or Edge, wear headphones, sit in a quiet room, and use only your own voice.
2. Start both apps as above (empty `GROQ_API_KEY`). The suggestion panel
   should say suggestions are unavailable.
3. Open `/live`, read the Deepgram notice, press **Start microphone**, allow
   the mic, and check that the level meter moves.
4. Read the script below, switching with R/P **where marked**. Pause for about
   a second after the turns marked "(pause)" and switch mid-sentence where
   marked "(switch now)".
5. Press **Pause**, then **Release microphone**.

Script (role → line):

1. Rep: "Hi, thanks for taking the time today." (pause)
2. **P**, Prospect: "Sure, I have about fifteen minutes." (pause)
3. **R**, Rep: "Great. What made you look at call coaching tools?" (pause)
4. **P**, Prospect: "Our new reps take too long to ramp and our managers
   can't listen to every call." (pause)
5. **R**, Rep: "How many reps are on the team right—" (**P** _while still
   speaking_) Prospect: "about forty." (pause)
6. **R**, Rep: "And what does ramp time look like today?" (pause)
7. **P**, Prospect: "Around five months. The price is my main worry
   though—" (**R** _while still speaking_) Rep: "understood, let's look at
   that." (pause)
8. **P**, Prospect: "Okay, send me a proposal." (pause)

### Smoke-test findings (2026-12-06)

**Caveat: one voice (the developer's), one room, one headset, 22 turns over
two sessions of the script above.** A smoke test, not a result. Deepgram
nova-3, 300 ms endpointing, Chrome, localhost, no Groq.

| Question                                         | Finding                                                                                                                                                                                               |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (a) Does Deepgram mark its answer to `Finalize`? | Yes. All 12 key-press turns came back marked `from_finalize`. A mid-turn switch produced its final in a **median of 54 ms** (42–81 ms, n=11).                                                         |
| (b) First word to first interim                  | **Median ~0.8 s** (0.24–1.26 s, n=20). Real speech starts about 0.1–0.25 s before the first word, so the rep-cancel timer starts about **1 s** after the rep starts talking, not ~0.3 s as estimated. |
| (c) Wrong role                                   | **None.** Every turn, including both mid-sentence switches, was saved under the role active when it was spoken.                                                                                       |

Two other findings:

- **The role key usually ended the turn.** 12 of 22 turns ended with a key
  press before endpointing fired, even after a short pause. On the 10 turns
  that endpointing ended, speech end to final was p50 638 ms (234–1,593 ms).
  This is why summaries report the two buckets separately.
- **The silence-only onset went stale.** Between close turns the level never
  stayed below −45 dBFS for 300 ms (browser noise suppression and auto gain,
  plus how close the turns were), so 7 onsets were 3–116 s old. The onset now
  re-arms at every turn boundary, and Deepgram's first-word time is the
  primary speech-start measure.

## Measurement sessions (with Groq)

Three sessions of about 5 minutes, in one sitting, started only after an
explicit go. Each one costs about 15k Groq tokens at the cap (45k for all
three, from the shared 200k daily limit). Switch roles naturally, but end
about half of your turns with a real pause (about 1 s of silence before you
press the key), so that both buckets have enough turns. Results are
written up in [latency.md](latency.md), labelled as the developer's own voice.
