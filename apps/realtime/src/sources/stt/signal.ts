/**
 * Signal helpers for the synthetic-audio spike: where speech really starts and
 * ends in a clip (the endpointing ground truth), and a time-aligned "telephone"
 * degradation so results can be reported for clean and degraded audio side by side.
 */

/** Frame length for voiced-span detection. Ground truth is accurate to this. */
export const VOICED_FRAME_MS = 10;
/** A frame is voiced if its RMS is within this many dB of the loudest frame. */
export const VOICED_THRESHOLD_DB = -40;

/**
 * First and last voiced sample of a clip (end exclusive), by 10 ms frame RMS
 * against the clip's loudest frame. Null if the clip is silent.
 */
export function voicedSpan(
  samples: Float32Array,
  sampleRate: number,
): { start: number; end: number } | null {
  const win = Math.max(1, Math.round((sampleRate * VOICED_FRAME_MS) / 1000));
  const rms: number[] = [];
  for (let f = 0; f + win <= samples.length; f += win) {
    let s = 0;
    for (let k = f; k < f + win; k++) {
      const v = samples[k] ?? 0;
      s += v * v;
    }
    rms.push(Math.sqrt(s / win));
  }
  const peak = rms.reduce((a, b) => Math.max(a, b), 0);
  if (peak === 0) return null;
  const thr = peak * 10 ** (VOICED_THRESHOLD_DB / 20);
  const first = rms.findIndex((r) => r > thr);
  let last = -1;
  for (let i = rms.length - 1; i >= 0; i--) {
    if ((rms[i] ?? 0) > thr) {
      last = i;
      break;
    }
  }
  if (first < 0 || last < 0) return null;
  return { start: first * win, end: (last + 1) * win };
}

/** Deterministic PRNG (mulberry32), so degraded audio is reproducible from its seed. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MU = 255;
export function muLawRoundTrip(x: number): number {
  const c = Math.max(-1, Math.min(1, x));
  const y = (Math.sign(c) * Math.log1p(MU * Math.abs(c))) / Math.log1p(MU);
  const q = Math.round(y * 127) / 127; // 8-bit code
  return (Math.sign(q) * ((1 + MU) ** Math.abs(q) - 1)) / MU;
}

/** Symmetric windowed-sinc low-pass taps (zero phase when applied centred). */
function lowPassTaps(cutoffHz: number, sampleRate: number, taps = 63): Float32Array {
  const h = new Float32Array(taps);
  const fc = cutoffHz / sampleRate;
  const mid = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - mid;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const hamming = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (taps - 1));
    h[i] = sinc * hamming;
    sum += sinc * hamming;
  }
  for (let i = 0; i < taps; i++) h[i] = (h[i] ?? 0) / sum;
  return h;
}

function convolveCentred(x: Float32Array, h: Float32Array): Float32Array {
  const out = new Float32Array(x.length);
  const mid = (h.length - 1) / 2;
  for (let i = 0; i < x.length; i++) {
    let s = 0;
    for (let k = 0; k < h.length; k++) {
      const j = i + k - mid;
      if (j >= 0 && j < x.length) s += (x[j] ?? 0) * (h[k] ?? 0);
    }
    out[i] = s;
  }
  return out;
}

export interface DegradeOptions {
  sampleRate: number;
  /** Speech-to-noise ratio in dB, against the RMS of the voiced frames. */
  snrDb: number;
  seed: number;
}

export const DEGRADATION_DESCRIPTION =
  'telephone band (300-3400 Hz), 8 kHz G.711 mu-law round trip, white noise at the stated SNR';

/**
 * Telephone-like version of a 16 kHz channel, time-aligned with the input
 * (zero-phase filters, no added delay), so the clean ground truth still holds:
 * band-limit to 300-3400 Hz, resample through 8 kHz mu-law, add seeded white noise.
 */
export function degradeTelephone(x: Float32Array, opts: DegradeOptions): Float32Array {
  const { sampleRate, snrDb, seed } = opts;
  // Band-limit: low-pass at 3.4 kHz, minus a low-pass at 300 Hz (= high-pass), both centred.
  const low = convolveCentred(x, lowPassTaps(3400, sampleRate));
  const rumble = convolveCentred(low, lowPassTaps(300, sampleRate, 255));
  const band = low.map((v, i) => v - (rumble[i] ?? 0));
  // 8 kHz mu-law: quantize every other sample, linearly interpolate back to 16 kHz.
  const step = Math.max(1, Math.round(sampleRate / 8000));
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i += step) out[i] = muLawRoundTrip(band[i] ?? 0);
  for (let i = 0; i < x.length; i += step) {
    const a = out[i] ?? 0;
    const b = i + step < x.length ? (out[i + step] ?? 0) : a;
    for (let k = 1; k < step && i + k < x.length; k++) out[i + k] = a + ((b - a) * k) / step;
  }
  // Noise relative to speech level.
  const speechRms = voicedRms(x, sampleRate);
  const noiseRms = speechRms * 10 ** (-snrDb / 20);
  const rand = seededRandom(seed);
  for (let i = 0; i < out.length; i++) {
    // Box-Muller: a standard normal sample.
    const g = Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
    out[i] = Math.max(-1, Math.min(1, (out[i] ?? 0) + g * noiseRms));
  }
  return out;
}

/** RMS over the voiced 10 ms frames only (silence would understate speech level). */
export function voicedRms(x: Float32Array, sampleRate: number): number {
  const win = Math.max(1, Math.round((sampleRate * VOICED_FRAME_MS) / 1000));
  const frames: number[] = [];
  for (let f = 0; f + win <= x.length; f += win) {
    let s = 0;
    for (let k = f; k < f + win; k++) s += (x[k] ?? 0) ** 2;
    frames.push(s / win);
  }
  const peak = frames.reduce((a, b) => Math.max(a, b), 0);
  if (peak === 0) return 0;
  const thr = peak * 10 ** ((2 * VOICED_THRESHOLD_DB) / 20); // power threshold
  const voiced = frames.filter((p) => p > thr);
  return Math.sqrt(voiced.reduce((a, b) => a + b, 0) / voiced.length);
}
