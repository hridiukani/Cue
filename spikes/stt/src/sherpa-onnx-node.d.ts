// The subset of sherpa-onnx-node 1.13.x this spike uses (the package ships no type declarations).
declare module 'sherpa-onnx-node' {
  namespace sherpa {
    interface Waveform {
      samples: Float32Array;
      sampleRate: number;
    }

    interface OfflineTtsConfig {
      model: {
        vits: { model: string; tokens: string; dataDir: string };
        numThreads?: number;
        debug?: boolean;
      };
      maxNumSentences?: number;
    }

    class OfflineTts {
      constructor(config: OfflineTtsConfig);
      readonly numSpeakers: number;
      readonly sampleRate: number;
      generate(req: { text: string; sid: number; speed: number }): Waveform;
    }

    class LinearResampler {
      constructor(inputSampleRate: number, outputSampleRate: number);
      resample(samples: Float32Array): Float32Array;
      flush(samples: Float32Array): Float32Array;
    }

    interface OnlineRecognizerConfig {
      featConfig: { sampleRate: number; featureDim: number };
      modelConfig: {
        transducer: { encoder: string; decoder: string; joiner: string };
        tokens: string;
        numThreads?: number;
        debug?: boolean | number;
      };
      decodingMethod?: 'greedy_search' | 'modified_beam_search';
      enableEndpoint?: boolean | number;
      rule1MinTrailingSilence?: number;
      rule2MinTrailingSilence?: number;
      rule3MinUtteranceLength?: number;
    }

    class OnlineStream {
      acceptWaveform(w: Waveform): void;
      inputFinished(): void;
    }

    class OnlineRecognizer {
      constructor(config: OnlineRecognizerConfig);
      createStream(): OnlineStream;
      isReady(s: OnlineStream): boolean;
      decode(s: OnlineStream): void;
      isEndpoint(s: OnlineStream): boolean;
      reset(s: OnlineStream): void;
      getResult(s: OnlineStream): { text: string; tokens: string[]; timestamps: number[] };
    }

    const version: string;
  }
  export = sherpa;
}
