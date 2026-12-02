/**
 * Minimal WAV codec for the speech-to-text spike: 16-bit PCM, any channel
 * count. The header is validated (file contents are untrusted input).
 * Samples are float in [-1, 1], one array per channel.
 */

export interface PcmAudio {
  sampleRate: number;
  channels: Float32Array[];
}

export function encodeWav({ sampleRate, channels }: PcmAudio): Buffer {
  const numChannels = channels.length;
  if (numChannels === 0) throw new Error('encodeWav: no channels');
  const frames = channels[0]?.length ?? 0;
  if (channels.some((c) => c.length !== frames)) {
    throw new Error('encodeWav: channels have different lengths');
  }
  const dataBytes = frames * numChannels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * 2, 28);
  buf.writeUInt16LE(numChannels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (const ch of channels) {
      buf.writeInt16LE(floatToInt16(ch[i] ?? 0), o);
      o += 2;
    }
  }
  return buf;
}

export function decodeWav(buf: Buffer): PcmAudio {
  if (
    buf.length < 12 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('decodeWav: not a RIFF/WAVE file');
  }
  let fmt: { channels: number; sampleRate: number; bits: number; format: number } | null = null;
  let data: Buffer | null = null;
  let o = 12;
  while (o + 8 <= buf.length) {
    const id = buf.toString('ascii', o, o + 4);
    const size = buf.readUInt32LE(o + 4);
    const body = o + 8;
    if (body + size > buf.length) throw new Error(`decodeWav: chunk ${id} runs past the end`);
    if (id === 'fmt ') {
      if (size < 16) throw new Error('decodeWav: fmt chunk too short');
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(body, body + size);
    }
    o = body + size + (size % 2); // chunks are word-aligned
  }
  if (!fmt) throw new Error('decodeWav: no fmt chunk');
  if (!data) throw new Error('decodeWav: no data chunk');
  if (fmt.format !== 1 || fmt.bits !== 16) {
    throw new Error(
      `decodeWav: only 16-bit PCM is supported (format ${fmt.format}, ${fmt.bits} bits)`,
    );
  }
  if (fmt.channels < 1 || fmt.sampleRate < 1)
    throw new Error('decodeWav: bad channel count or rate');
  const frames = Math.floor(data.length / (2 * fmt.channels));
  const channels = Array.from({ length: fmt.channels }, () => new Float32Array(frames));
  let p = 0;
  for (let i = 0; i < frames; i++) {
    for (const ch of channels) {
      ch[i] = data.readInt16LE(p) / 32768;
      p += 2;
    }
  }
  return { sampleRate: fmt.sampleRate, channels };
}

export function floatToInt16(v: number): number {
  const c = Math.max(-1, Math.min(1, v));
  return c < 0 ? Math.round(c * 32768) : Math.round(c * 32767);
}
