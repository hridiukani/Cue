# STT spike (time-boxed)

Measures real speech-to-text **endpointing delay**: the time from when speech actually ends to when the final transcript arrives. That's the part of latency that replays leave out ([docs/latency.md](../../docs/latency.md)).

> **All audio here is synthetic speech** (text-to-speech of the Apache-2.0 gwenshap transcripts), not real-call audio. Results are always reported for **clean and degraded** audio side by side. Never present them as real-call performance.

## Why it lives outside the pnpm workspace

Render runs `pnpm install --frozen-lockfile` over the whole workspace. Native and vendor dependencies (sherpa-onnx) would change the deployed build even if nothing imported them. This folder has its own `package-lock.json` (npm). The root lockfile and the deployed build stay unchanged. Root `eslint` skips this folder; type-check it here with `npm run typecheck`.

The parts the realtime server needs (manifest schema, WAV codec, signal helpers, the cloud privacy guard) live in `apps/realtime/src/sources/stt/` and are tested by `pnpm test`. This folder imports them by relative path.

## Rules

- **No real call audio goes to a third-party service.** liva-ai/real-sales has no stated license and contains real people's voices. `cloudAudioViolation()` (apps/realtime) refuses anything that isn't under `data/blobs/synthetic/`, has no synthetic manifest, or comes from a dataset that is local-only or lacks an allowed license.
- The corpus generator only synthesizes datasets with an allowed license, and only from the **local** docker database.

## Dependencies

| Package                            | Why                                                                                                                                                                                        | Considered instead                                                                                                                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sherpa-onnx-node` 1.13.8          | Local streaming ASR with configurable endpointing, and local Piper TTS, in one native library with a Windows x64 prebuilt. Pinned to 1.x: 2.0 removed the built-in phonemizer Piper needs. | `sherpa-onnx` (WASM: single-threaded, slower); whisper.cpp (not streaming, so endpointing would be ours to invent); Vosk (Node binding needs `ffi-napi`, broken on Node 22); Windows SAPI voices (robotic, Windows-only) |
| `postgres`                         | Read transcripts and dataset licenses from the local database. Same driver as `@cue/db`.                                                                                                   | Exporting JSON by hand (another step to keep in sync)                                                                                                                                                                    |
| `zod`                              | Validate env (same rule as the rest of Cue).                                                                                                                                               | n/a                                                                                                                                                                                                                      |
| `tsx`, `typescript`, `@types/node` | Run and type-check TypeScript outside the workspace.                                                                                                                                       | n/a                                                                                                                                                                                                                      |

## Setup (PowerShell or Git Bash)

```sh
cd spikes/stt
npm install

# Models (gitignored, under data/models): streaming English zipformer (int8) and a Piper voice.
mkdir -p ../../data/models && cd ../../data/models
curl -L -O https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-en-2023-06-26.tar.bz2
curl -L -O https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-libritts_r-medium.tar.bz2
tar xjf sherpa-onnx-streaming-zipformer-en-2023-06-26.tar.bz2
tar xjf vits-piper-en_US-libritts_r-medium.tar.bz2
cd ../../spikes/stt
```

The Piper voice is trained on LibriTTS-R (CC BY 4.0).

## Build the synthetic corpus

Needs the local database with gwenshap imported (`pnpm db:setup`).

```sh
npm run synth -- --limit 20            # 20 gwenshap calls, ~12 s each
```

For each call, under `data/blobs/synthetic/gwenshap/sales-transcripts/<id>/`:

- `clean.wav`: 16 kHz, channel 0 = rep, channel 1 = prospect (separate channels, like a rep mic and a phone line).
- `degraded.wav`: the same timeline, telephone band (300–3400 Hz), 8 kHz mu-law, white noise at 20 dB SNR (`--snr`).
- `manifest.json`: what it is, the source dataset and license, the voices, and each line's real `speechStartMs`/`speechEndMs` (energy-trimmed, 10 ms resolution). This is the ground truth endpointing delay is measured against.

Lines are placed so each one's speech starts 600 ms (`--gap-ms`) after the previous line's speech ends, the same pause the importer estimates for these text-only datasets.

## Measure

Every result is labelled synthetic speech and written to `data/stt-spike/`.

```sh
npm run offline-check                                            # sherpa, audio time, local
npm run harness -- --provider local --setting 0.4 --concurrency 2  # real time through SttSource
npm run harness -- --provider deepgram --setting 300 --concurrency 2  # cloud, needs DEEPGRAM_API_KEY
npm run degraded-check                                           # band vs noise vs ground truth, local
npm run speculation-check                                        # interim-stability estimate, local
```

- **Deepgram:** keep `--concurrency` at 2 or lower on a home uplink (4 real-time streams). The harness reports the socket backlog, so you can tell when a run was starved.
- **`speculation-check`:** replays the prospect channel through sherpa and simulates starting a suggestion once the interim text hasn't changed for N ms. It's an estimate, and it makes no network calls.
