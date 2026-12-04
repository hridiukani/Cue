import { LIVE_AUDIO } from '@cue/shared';
import { levelDb, PcmChunker } from './pcm';

/**
 * Browser microphone capture for live mode (Chrome/Edge only). Browser APIs
 * only, so it isn't unit-tested; the logic it relies on (PcmChunker, levelDb)
 * is. Audio flows mic → 16 kHz AudioContext → AudioWorklet → PcmChunker →
 * onFrame (the WebSocket). Nothing is recorded, stored or kept beyond one
 * partial 20 ms frame.
 */

/**
 * The worklet: copies each 128-sample block to the main thread. Loaded from a
 * Blob URL so it needs no separate static file.
 */
const WORKLET_SOURCE = `
class CueMicCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) {
      const copy = channel.slice(0);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('cue-mic-capture', CueMicCapture);
`;

export class MicError extends Error {
  constructor(
    readonly kind: 'denied' | 'unsupported' | 'error',
    message: string,
  ) {
    super(message);
  }
}

export interface MicHandle {
  /** What the browser applied, e.g. "16000 Hz · echo cancellation on · …". */
  readonly settings: string;
  /** Drop the partial frame (call when sending stops, so stale audio isn't sent later). */
  reset(): void;
  stop(): Promise<void>;
}

const UNSUPPORTED =
  'Live mode needs Chrome or Edge (a 16 kHz audio pipeline with AudioWorklet). This browser cannot run it.';
const LEVEL_EVERY_MS = 100;

export async function startMic(opts: {
  onFrame: (frame: Uint8Array<ArrayBuffer>) => void;
  onLevel: (db: number) => void;
}): Promise<MicHandle> {
  if (
    typeof window === 'undefined' ||
    typeof AudioWorkletNode === 'undefined' ||
    typeof navigator.mediaDevices.getUserMedia !== 'function'
  ) {
    throw new MicError('unsupported', UNSUPPORTED);
  }

  let stream: MediaStream;
  try {
    // Audio only, one channel, the person's own microphone. Never screen or tab capture.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
  } catch (err) {
    const name = err instanceof DOMException ? err.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      throw new MicError(
        'denied',
        'Microphone access was refused. Allow it in the address bar to continue.',
      );
    }
    throw new MicError('error', `Could not open the microphone (${name || String(err)}).`);
  }

  let ctx: AudioContext | null = null;
  const stopTracks = () => {
    for (const t of stream.getTracks()) t.stop();
  };
  try {
    ctx = new AudioContext({ sampleRate: LIVE_AUDIO.sampleRate });
    if (ctx.sampleRate !== LIVE_AUDIO.sampleRate) throw new MicError('unsupported', UNSUPPORTED);
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }));
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    // Firefox refuses a mic in a context at another sample rate: that throws here.
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'cue-mic-capture', { channelCount: 1 });
    // Keep the graph pulling without playing the mic back (no echo).
    const mute = ctx.createGain();
    mute.gain.value = 0;
    source.connect(node);
    node.connect(mute);
    mute.connect(ctx.destination);

    const chunker = new PcmChunker();
    let lastLevelAt = 0;
    node.port.onmessage = (e: MessageEvent<Float32Array>) => {
      for (const frame of chunker.push(e.data)) opts.onFrame(frame);
      const now = performance.now();
      if (now - lastLevelAt >= LEVEL_EVERY_MS) {
        lastLevelAt = now;
        opts.onLevel(levelDb(e.data));
      }
    };
    if (ctx.state === 'suspended') await ctx.resume();

    const s = stream.getAudioTracks()[0]?.getSettings() ?? {};
    const onOff = (v: boolean | string | undefined) =>
      v === undefined ? 'unknown' : typeof v === 'string' ? v : v ? 'on' : 'off';
    const settings = [
      `${String(ctx.sampleRate)} Hz pipeline`,
      `mic ${s.sampleRate ? `${String(s.sampleRate)} Hz` : 'rate unknown'}`,
      `echo cancellation ${onOff(s.echoCancellation)}`,
      `noise suppression ${onOff(s.noiseSuppression)}`,
      `auto gain ${onOff(s.autoGainControl)}`,
    ].join(' · ');

    const audio = ctx;
    return {
      settings,
      reset: () => {
        chunker.reset();
      },
      stop: async () => {
        node.port.onmessage = null;
        source.disconnect();
        stopTracks();
        await audio.close();
      },
    };
  } catch (err) {
    stopTracks();
    await ctx?.close().catch(() => undefined);
    if (err instanceof MicError) throw err;
    throw new MicError('unsupported', UNSUPPORTED);
  }
}
