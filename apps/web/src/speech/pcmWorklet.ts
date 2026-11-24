import { PcmResampler } from "./pcmResampler";

declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

const FRAME = 320; // 20 ms energy ticks for the onset gate
const RING = 16_000; // ~1 s of pre-roll
const CHUNK = 1_600; // 100 ms: an utterance's chunk size adds directly to endpoint latency

/** Main thread to worklet, applied in order between render quanta. */
export type ListenCommand =
  | { readonly t: "gate"; readonly open: boolean; readonly gen: number }
  | { readonly t: "cut"; readonly gen: number }
  | { readonly t: "begin"; readonly id: number; readonly from: number }
  // `through` -1 cancels: the staged tail is dropped.
  | { readonly t: "end"; readonly id: number; readonly through: number };

/** Worklet to main thread; samples count the 16 kHz output, the capture clock. */
export type ListenMessage =
  | { readonly t: "origin"; readonly frame: number } // the graph frame of sample 0
  | {
      readonly t: "tick";
      readonly sample: number;
      readonly samples: number;
      readonly rms: number;
      readonly gen: number;
      readonly live: boolean; // the gate was open and no utterance had ended
    }
  | { readonly t: "pcm"; readonly id: number; readonly sample: number; readonly pcm: Float32Array }
  // Everything below `through` was posted before this; -1 after a cancel.
  | { readonly t: "ended"; readonly id: number; readonly through: number };

/**
 * Conversation capture: ticks always, a pre-roll ring while armed, delivery to one utterance at a
 * time. After an utterance ends nothing is kept until a `cut`, whatever the gate does meanwhile.
 * Allocates nothing per quantum unless an utterance takes audio.
 */
class ListenCapture {
  private readonly port: MessagePort;
  private readonly resampler = new PcmResampler(sampleRate);
  private mono = new Float32Array(128);
  private output = new Float32Array(129);
  private readonly ring = new Float32Array(RING);
  private ringLength = 0; // ends at `count`
  private readonly staging = new Float32Array(CHUNK);
  private staged = 0;
  private stagedFrom = 0;
  private count = 0;
  private gateOpen = false;
  private gen = 0;
  private mode: "ring" | "delivering" | "sealed" = "ring";
  private id = -1;
  private deliverFrom = 0;
  private endAt: number | null = null; // a pending `end` waits for this sample
  private deliveredEnd = 0;
  private frameStart = 0;
  private frameLength = 0;
  private frameEnergy = 0;
  private originSent = false;

  constructor(port: MessagePort) {
    this.port = port;
  }

  private post(message: ListenMessage, transfer: Transferable[] = []) {
    this.port.postMessage(message, transfer);
  }

  command(command: ListenCommand) {
    switch (command.t) {
      case "gate":
        this.tick();
        this.gen = command.gen;
        if (!command.open) {
          this.ringLength = 0;
          if (this.mode === "delivering") this.stopDelivery();
        } else if (!this.gateOpen) this.resampler.clearHistory();
        this.gateOpen = command.open;
        break;
      case "cut":
        this.tick();
        this.gen = command.gen;
        this.ringLength = 0;
        this.staged = 0;
        this.endAt = null;
        this.mode = "ring";
        this.id = -1;
        this.resampler.clearHistory();
        break;
      case "begin": {
        this.id = command.id;
        this.mode = "delivering";
        this.deliverFrom = command.from;
        this.endAt = null;
        this.staged = 0;
        const start = Math.max(command.from, this.count - this.ringLength);
        if (start < this.count) {
          const pcm = new Float32Array(this.count - start);
          for (let i = 0; i < pcm.length; i++) pcm[i] = this.ring[(start + i) % RING]!;
          this.post({ t: "pcm", id: this.id, sample: start, pcm }, [pcm.buffer]);
        }
        this.ringLength = 0;
        break;
      }
      case "end":
        if (command.id !== this.id) this.post({ t: "ended", id: command.id, through: -1 });
        else if (command.through < 0) {
          this.staged = 0;
          if (this.mode === "delivering") this.stopDelivery();
          this.post({ t: "ended", id: command.id, through: -1 });
        } else if (this.mode !== "delivering")
          this.post({
            t: "ended",
            id: this.id,
            through: Math.min(command.through, this.deliveredEnd),
          });
        else if (command.through > this.count) this.endAt = command.through;
        else this.seal(command.through);
    }
  }

  // Posts the staged samples below `through`, then the acknowledgement.
  private seal(through: number) {
    this.publish(Math.max(0, Math.min(this.staged, through - this.stagedFrom)));
    this.mode = "sealed";
    this.deliveredEnd = through;
    this.endAt = null;
    this.post({ t: "ended", id: this.id, through });
  }

  // The gate closed under an utterance: what was staged goes, and so does a pending end's ack.
  private stopDelivery() {
    this.publish(this.staged);
    this.mode = "sealed";
    this.deliveredEnd = this.count;
    if (this.endAt !== null) this.post({ t: "ended", id: this.id, through: this.count });
    this.endAt = null;
  }

  private publish(length: number) {
    if (length > 0) {
      const pcm = this.staging.slice(0, length);
      this.post({ t: "pcm", id: this.id, sample: this.stagedFrom, pcm }, [pcm.buffer]);
    }
    this.staged = 0;
  }

  // Posts the frame so far, if any: a gate or cut never mixes two states in one tick.
  private tick() {
    if (this.frameLength === 0) return;
    this.post({
      t: "tick",
      sample: this.frameStart,
      samples: this.frameLength,
      rms: Math.sqrt(this.frameEnergy / this.frameLength),
      gen: this.gen,
      live: this.gateOpen && this.mode !== "sealed",
    });
    this.frameStart = this.count;
    this.frameLength = 0;
    this.frameEnergy = 0;
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.originSent) {
      this.originSent = true;
      this.post({ t: "origin", frame: currentFrame });
    }
    const channels = inputs[0];
    const first = channels?.[0];
    if (!channels || !first) return true;
    let input = first;
    if (channels.length > 1) {
      if (this.mono.length < first.length) this.mono = new Float32Array(first.length);
      this.mono.fill(0, 0, first.length);
      for (const channel of channels)
        for (let i = 0; i < first.length; i++) this.mono[i]! += channel[i]! / channels.length;
      input = this.mono;
    }
    if (this.output.length <= first.length) this.output = new Float32Array(first.length + 1);
    const produced = this.resampler.pushInto(input, first.length, this.output);
    for (let i = 0; i < produced; i++) this.take(this.output[i]!);
    return true;
  }

  private take(value: number) {
    const sample = this.count++;
    if (this.gateOpen && this.mode === "ring") {
      this.ring[sample % RING] = value;
      this.ringLength = Math.min(this.ringLength + 1, RING);
    } else if (this.gateOpen && this.mode === "delivering" && sample >= this.deliverFrom) {
      if (this.staged === 0) this.stagedFrom = sample;
      this.staging[this.staged++] = value;
      if (this.staged === CHUNK) this.publish(CHUNK);
    }
    this.frameEnergy += value * value;
    if (++this.frameLength === FRAME) this.tick();
    if (this.endAt !== null && this.count >= this.endAt) this.seal(this.endAt);
  }
}

class PcmCaptureProcessor extends AudioWorkletProcessor {
  private readonly resampler = new PcmResampler(sampleRate);
  private chunk = new Float32Array(8_000);
  private length = 0;
  private recording = false;
  private flushed = false;
  private samples = 0;
  private levelSamples = 0;
  private levelEnergy = 0;
  private level = 0;
  private readonly meterOnly: boolean;
  private readonly listen: ListenCapture | null;

  constructor(options?: {
    readonly processorOptions?: { readonly meterOnly?: boolean; readonly listen?: boolean };
  }) {
    super();
    this.meterOnly = options?.processorOptions?.meterOnly === true;
    const listen = options?.processorOptions?.listen ? new ListenCapture(this.port) : null;
    this.listen = listen;
    if (listen) {
      this.port.onmessage = ({ data }: MessageEvent<ListenCommand>) => listen.command(data);
      return;
    }
    this.port.onmessage = ({ data }) => {
      if (data === "start") this.recording = true;
      if (data === "stop") {
        this.recording = false;
        if (!this.meterOnly && !this.flushed) this.append(this.resampler.flush());
        this.flushed = true;
        if (this.length) this.publish();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.port.postMessage("stopped");
      }
    };
  }

  private publish() {
    const pcm = this.chunk.slice(0, this.length);
    this.port.postMessage(pcm, [pcm.buffer]);
    this.length = 0;
  }

  private append(pcm: Float32Array) {
    for (const sample of pcm) {
      if (this.samples === 16_000 * 300) {
        this.recording = false;
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.port.postMessage("limit");
        break;
      }
      this.chunk[this.length++] = sample;
      this.samples++;
      if (this.length === this.chunk.length) this.publish();
    }
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.listen) return this.listen.process(inputs);
    if (!this.recording) return true;
    const channels = inputs[0];
    if (!channels?.[0]) return true;
    const mono = new Float32Array(channels[0].length);
    for (const channel of channels)
      for (let i = 0; i < mono.length; i++) mono[i]! += channel[i]! / channels.length;
    // Metering must not wait for the half-second transcription chunks.
    for (const sample of mono) {
      this.levelEnergy += sample * sample;
      this.levelSamples++;
      if (this.levelSamples >= sampleRate / 20) {
        const target = Math.min(1, Math.sqrt(this.levelEnergy / this.levelSamples) * 4);
        // Soften brief peaks without delaying meter updates or transcription.
        const timeConstant = target > this.level ? 0.075 : 0.2;
        const decay = Math.exp(-this.levelSamples / sampleRate / timeConstant);
        this.level = target + (this.level - target) * decay;
        this.port.postMessage(this.level, []);
        this.levelEnergy = 0;
        this.levelSamples = 0;
      }
    }
    if (!this.meterOnly) this.append(this.resampler.push(mono));
    return true;
  }
}

registerProcessor("t3-pcm-capture", PcmCaptureProcessor);
