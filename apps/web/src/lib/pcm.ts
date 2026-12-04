import { LIVE_AUDIO } from '@cue/shared';

/** Samples per frame: 20 ms at 16 kHz = 320. */
export const FRAME_SAMPLES = (LIVE_AUDIO.sampleRate * LIVE_AUDIO.frameMs) / 1000;

/** One float sample (-1..1) to 16-bit PCM, clamped. */
export function floatToInt16(x: number): number {
  const c = Math.max(-1, Math.min(1, x));
  return c < 0 ? Math.round(c * 0x8000) : Math.round(c * 0x7fff);
}

/**
 * Turns the AudioWorklet's 128-sample blocks (already 16 kHz mono, because the
 * AudioContext runs at 16 kHz) into 20 ms frames of 16-bit little-endian PCM,
 * the format the realtime server forwards to speech-to-text. Holds at most one
 * partial frame; nothing is recorded or kept beyond that.
 */
export class PcmChunker {
  private readonly pending = new Int16Array(FRAME_SAMPLES);
  private filled = 0;

  /** Add samples; returns every complete frame (each a fresh 640-byte buffer). */
  push(samples: Float32Array): Uint8Array<ArrayBuffer>[] {
    const frames: Uint8Array<ArrayBuffer>[] = [];
    for (const sample of samples) {
      this.pending[this.filled++] = floatToInt16(sample);
      if (this.filled === FRAME_SAMPLES) {
        const out = new Uint8Array(FRAME_SAMPLES * 2);
        const view = new DataView(out.buffer);
        for (let i = 0; i < FRAME_SAMPLES; i++) view.setInt16(i * 2, this.pending[i] ?? 0, true);
        frames.push(out);
        this.filled = 0;
      }
    }
    return frames;
  }

  /** Drop the partial frame (on pause or stop). */
  reset(): void {
    this.filled = 0;
  }
}

/** Loudness of a block in dBFS (for the on-screen level meter only), -100 for silence. */
export function levelDb(samples: Float32Array): number {
  if (samples.length === 0) return -100;
  let sum = 0;
  for (const s of samples) sum += s * s;
  const rms = Math.sqrt(sum / samples.length);
  return rms > 0 ? Math.max(-100, 20 * Math.log10(rms)) : -100;
}
