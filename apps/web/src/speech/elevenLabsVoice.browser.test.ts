import { expect, it } from "vite-plus/test";

import fixtureUrl from "../../test/fixtures/elevenlabs-440hz.mp3?url";
import { createMp3Decoder, createMp3FrameSplitter, probeMp3Support } from "./elevenLabsVoice";

const ID3_BYTES = 10 + 0x38; // the fixture's tag: a 10-byte header and its syncsafe size
const SPLITS = [7, 333, 1_001, 2, 418]; // odd cuts across tags, headers and frames

// The real WebCodecs decoder on a 0.3 s ffmpeg mp3 with an ID3v2 tag and a Xing frame.
it("decodes the relay's mp3 to 24 kHz PCM as it arrives, segment after segment on one decoder", async () => {
  const bytes = new Uint8Array(await (await fetch(fixtureUrl)).arrayBuffer());
  const frames = createMp3FrameSplitter()(bytes).length;
  const samples: number[] = [];
  let arrived = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const output = {
    pcm(chunk: Int16Array) {
      samples.push(chunk.length);
      arrived.resolve();
    },
    error: () => errors.push("decode"),
  };
  if (!(await probeMp3Support())) {
    // Where the browser cannot decode mp3, the relay is never used: the source falls back.
    expect(() => createMp3Decoder(output)).toThrow();
    return;
  }
  const decoder = createMp3Decoder(output);
  const feed = (from: Uint8Array) => {
    let at = 0;
    for (let index = 0; at < from.length; index++) {
      const length = SPLITS[index % SPLITS.length]!;
      decoder.decode(from.subarray(at, at + length));
      at += length;
    }
  };
  // One mp3 frame at 44.1 kHz is 1,152 samples, 627 at 24 kHz.
  const expected = (count: number) => (count * 1_152 * 24_000) / 44_100;

  feed(bytes);
  await arrived.promise; // before the segment ends
  await decoder.flush();
  const first = samples.reduce((sum, length) => sum + length, 0);
  expect(Math.abs(first - expected(frames))).toBeLessThan(expected(1));

  samples.length = 0;
  arrived = Promise.withResolvers<void>();
  feed(bytes.subarray(ID3_BYTES)); // the stream goes on without a tag
  await arrived.promise;
  await decoder.flush();
  const second = samples.reduce((sum, length) => sum + length, 0);
  expect(Math.abs(second - expected(frames))).toBeLessThan(expected(1));
  expect(errors).toEqual([]);
  decoder.close();
});
