import { LIVE_AUDIO } from '@cue/shared';
import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES, floatToInt16, levelDb, PcmChunker } from './pcm';

describe('floatToInt16', () => {
  it('maps -1..1 to the full 16-bit range and clamps outside it', () => {
    expect(floatToInt16(0)).toBe(0);
    expect(floatToInt16(1)).toBe(32767);
    expect(floatToInt16(-1)).toBe(-32768);
    expect(floatToInt16(2)).toBe(32767);
    expect(floatToInt16(-3)).toBe(-32768);
    expect(floatToInt16(0.5)).toBe(16384);
  });
});

describe('PcmChunker', () => {
  it('makes 20 ms frames of 640 bytes from 128-sample worklet blocks', () => {
    expect(FRAME_SAMPLES).toBe(320);
    const c = new PcmChunker();
    const block = new Float32Array(128);
    expect(c.push(block)).toEqual([]); // 128
    expect(c.push(block)).toEqual([]); // 256
    const frames = c.push(block); // 384: one frame, 64 left over
    expect(frames).toHaveLength(1);
    expect(frames[0]?.byteLength).toBe(640);
    expect(frames[0]?.byteLength).toBeLessThanOrEqual(LIVE_AUDIO.maxFrameBytes);
    // 64 + 128 * 2 = 320: exactly one more frame.
    expect(c.push(block)).toEqual([]);
    expect(c.push(block)).toHaveLength(1);
  });

  it('writes little-endian 16-bit samples in order', () => {
    const c = new PcmChunker();
    const samples = new Float32Array(FRAME_SAMPLES);
    samples[0] = 1;
    samples[1] = -1;
    samples[319] = 0.5;
    const [frame] = c.push(samples);
    if (!frame) throw new Error('no frame');
    const view = new DataView(frame.buffer);
    expect(view.getInt16(0, true)).toBe(32767);
    expect(view.getInt16(2, true)).toBe(-32768);
    expect(view.getInt16(638, true)).toBe(16384);
  });

  it('returns a fresh buffer per frame (the socket may still hold the last one)', () => {
    const c = new PcmChunker();
    const frames = c.push(new Float32Array(FRAME_SAMPLES * 2).fill(0.25));
    expect(frames).toHaveLength(2);
    expect(frames[0]?.buffer).not.toBe(frames[1]?.buffer);
  });

  it('drops a partial frame on reset', () => {
    const c = new PcmChunker();
    c.push(new Float32Array(300));
    c.reset();
    expect(c.push(new Float32Array(300))).toEqual([]);
    expect(c.push(new Float32Array(20))).toHaveLength(1);
  });
});

describe('levelDb', () => {
  it('is -100 for silence and 0 dBFS for a full-scale square wave', () => {
    expect(levelDb(new Float32Array(128))).toBe(-100);
    expect(levelDb(new Float32Array([1, -1, 1, -1]))).toBeCloseTo(0);
    expect(levelDb(new Float32Array(128).fill(0.1))).toBeCloseTo(-20);
  });
});
