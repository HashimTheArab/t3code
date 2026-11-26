import type { InferenceSession } from "onnxruntime-web";

// Smart Turn v3.2 by Daily (pipecat-ai/smart-turn), BSD-2-Clause; acquired and verified by the model store.
export const SMART_TURN = {
  id: "pipecat-ai/smart-turn-v3",
  revision: "f766f81d3cfdf7737ac64aad813d91bbfd56bf93",
  filename: "smart-turn-v3.2-cpu.onnx",
  size: 8_679_182,
  sha256: "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f",
};

/** At or below this completion probability the speaker has not finished their thought. */
export const SMART_TURN_UNFINISHED = 0.5;
/** At or above this one they have, so a provisional stream may end the pause early. */
export const SMART_TURN_FINISHED = 0.8;

/** The window Smart Turn scores: the last 8 s of the stream. */
export const SMART_TURN_SAMPLES = 8 * 16_000;

// Upstream's CPU session; the worker also limits ONNX Runtime's WASM pool to one thread.
export const SMART_TURN_SESSION = {
  executionProviders: ["wasm"],
  executionMode: "sequential",
  interOpNumThreads: 1,
  intraOpNumThreads: 1,
  graphOptimizationLevel: "all",
} satisfies InferenceSession.SessionOptions;

/**
 * Smart Turn's input: Whisper's 80 × 800 log-mel features (mel-major) of the last 8 s of `pcm`,
 * zero-padded in front and normalized as upstream's `WhisperFeatureExtractor(chunk_length=8)`.
 * Self-contained because the native worker embeds it, as it does `createSpeechAudio`.
 */
export function whisperFeatures(pcm: Float32Array) {
  const samples = 128_000;
  const size = 400;
  const hop = 160;
  const bins = size / 2 + 1;
  const mels = 80;
  const frames = samples / hop;
  const audio = new Float64Array(samples);
  const tail = pcm.subarray(Math.max(0, pcm.length - samples));
  audio.set(tail, samples - tail.length);
  let mean = 0;
  for (const sample of audio) mean += sample;
  mean /= samples;
  let variance = 0;
  for (const sample of audio) variance += (sample - mean) ** 2;
  const scale = 1 / Math.sqrt(variance / samples + 1e-7);
  // Centered frames: reflect-padded by half a window on each side.
  const padded = new Float64Array(samples + size);
  for (let index = 0; index < padded.length; index++) {
    let source = Math.abs(index - size / 2);
    if (source >= samples) source = 2 * (samples - 1) - source;
    padded[index] = (audio[source]! - mean) * scale;
  }
  const cos = new Float64Array(size);
  const sin = new Float64Array(size);
  for (let index = 0; index < size; index++) {
    cos[index] = Math.cos((2 * Math.PI * index) / size);
    sin[index] = Math.sin((2 * Math.PI * index) / size);
  }
  // Slaney-scale, Slaney-normalized triangular filters over 0–8 kHz.
  const logStep = Math.log(6.4) / 27;
  const toMel = (hz: number) => (hz < 1000 ? (3 * hz) / 200 : 15 + Math.log(hz / 1000) / logStep);
  const toHz = (mel: number) =>
    mel < 15 ? (200 * mel) / 3 : 1000 * Math.exp(logStep * (mel - 15));
  const edges = Array.from({ length: mels + 2 }, (_, index) =>
    toHz((toMel(8000) * index) / (mels + 1)),
  );
  const filters = new Float64Array(mels * bins);
  for (let mel = 0; mel < mels; mel++) {
    const [low, center, high] = [edges[mel]!, edges[mel + 1]!, edges[mel + 2]!];
    for (let bin = 0; bin < bins; bin++) {
      const hz = (bin * 8000) / (bins - 1);
      const rise = Math.min((hz - low) / (center - low), (high - hz) / (high - center));
      filters[mel * bins + bin] = (Math.max(0, rise) * 2) / (high - low);
    }
  }
  const inRe = new Float64Array(size);
  const inIm = new Float64Array(size);
  const outRe = new Float64Array(size);
  const outIm = new Float64Array(size);
  // Radix-2 halving down to the odd factor (25), whose DFT is direct.
  const transform = (offset: number, stride: number, length: number, at: number) => {
    const step = size / length;
    if (length % 2) {
      for (let k = 0; k < length; k++) {
        let re = 0;
        let im = 0;
        for (let n = 0; n < length; n++) {
          const twiddle = ((n * k) % length) * step;
          const xr = inRe[offset + stride * n]!;
          const xi = inIm[offset + stride * n]!;
          re += xr * cos[twiddle]! + xi * sin[twiddle]!;
          im += xi * cos[twiddle]! - xr * sin[twiddle]!;
        }
        outRe[at + k] = re;
        outIm[at + k] = im;
      }
      return;
    }
    const half = length / 2;
    transform(offset, stride * 2, half, at);
    transform(offset + stride, stride * 2, half, at + half);
    for (let k = 0; k < half; k++) {
      const twiddle = k * step;
      const oddRe = outRe[at + half + k]!;
      const oddIm = outIm[at + half + k]!;
      const re = oddRe * cos[twiddle]! + oddIm * sin[twiddle]!;
      const im = oddIm * cos[twiddle]! - oddRe * sin[twiddle]!;
      outRe[at + half + k] = outRe[at + k]! - re;
      outIm[at + half + k] = outIm[at + k]! - im;
      outRe[at + k] = outRe[at + k]! + re;
      outIm[at + k] = outIm[at + k]! + im;
    }
  };
  const power = new Float64Array(bins);
  const logMel = new Float64Array(mels * frames);
  let peak = -Infinity;
  for (let frame = 0; frame < frames; frame++) {
    for (let index = 0; index < size; index++) {
      inRe[index] = padded[frame * hop + index]! * (0.5 - 0.5 * cos[index]!);
      inIm[index] = 0;
    }
    transform(0, 1, size, 0);
    for (let bin = 0; bin < bins; bin++) power[bin] = outRe[bin]! ** 2 + outIm[bin]! ** 2;
    for (let mel = 0; mel < mels; mel++) {
      let energy = 0;
      for (let bin = 0; bin < bins; bin++) energy += filters[mel * bins + bin]! * power[bin]!;
      const value = Math.log10(Math.max(energy, 1e-10));
      logMel[mel * frames + frame] = value;
      if (value > peak) peak = value;
    }
  }
  return Float32Array.from(logMel, (value) => (Math.max(value, peak - 8) + 4) / 4);
}
