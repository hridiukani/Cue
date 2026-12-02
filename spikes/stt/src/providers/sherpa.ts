import path from 'node:path';
import sherpa from 'sherpa-onnx-node';
import type {
  SttProvider,
  SttResult,
  SttStream,
} from '../../../../apps/realtime/src/sources/stt/provider';

export const SHERPA_MODEL = 'sherpa-onnx-streaming-zipformer-en-2023-06-26';

/**
 * Local streaming ASR (sherpa-onnx zipformer, int8, CPU). Audio never leaves
 * this machine. Decoding runs synchronously in push(), on the caller's event
 * loop; the harness measures what that does to send timing.
 */
export function createSherpaProvider(opts: {
  modelsDir: string;
  rule2MinTrailingSilenceS: number;
  numThreads?: number;
}): SttProvider {
  const dir = path.join(opts.modelsDir, SHERPA_MODEL);
  const recognizer = new sherpa.OnlineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: path.join(dir, 'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx'),
        decoder: path.join(dir, 'decoder-epoch-99-avg-1-chunk-16-left-128.onnx'),
        joiner: path.join(dir, 'joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx'),
      },
      tokens: path.join(dir, 'tokens.txt'),
      numThreads: opts.numThreads ?? 1,
    },
    decodingMethod: 'greedy_search',
    enableEndpoint: 1,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: opts.rule2MinTrailingSilenceS,
    rule3MinUtteranceLength: 20,
  });

  return {
    name: 'sherpa-onnx zipformer en-2023-06-26 int8 (local)',
    settings: `rule2MinTrailingSilence=${opts.rule2MinTrailingSilenceS}s`,
    open: ({ sampleRate, onResult }) => {
      const stream = recognizer.createStream();
      let lastText = '';
      let closed = false;
      const emit = (r: SttResult) => {
        onResult(r);
      };
      const handle: SttStream = {
        push: (samples) => {
          if (closed) return;
          stream.acceptWaveform({ samples, sampleRate });
          while (recognizer.isReady(stream)) recognizer.decode(stream);
          const text = recognizer.getResult(stream).text.trim();
          if (recognizer.isEndpoint(stream)) {
            if (text) emit({ kind: 'final', text, via: 'endpoint' });
            recognizer.reset(stream);
            lastText = '';
          } else if (text && text !== lastText) {
            lastText = text;
            emit({ kind: 'interim', text });
          }
        },
        close: () => {
          if (closed) return Promise.resolve();
          closed = true;
          // Flush: whatever is still undecided becomes a last final.
          stream.inputFinished();
          while (recognizer.isReady(stream)) recognizer.decode(stream);
          const text = recognizer.getResult(stream).text.trim();
          if (text) emit({ kind: 'final', text, via: 'flush' });
          return Promise.resolve();
        },
      };
      return Promise.resolve(handle);
    },
  };
}
