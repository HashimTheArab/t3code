import { expect, it } from "vite-plus/test";

import { PcmResampler } from "./pcmResampler";

it("resamples 44.1 kHz to 24 kHz with the same output however the input is split", () => {
  const tone = Float32Array.from({ length: 44_100 }, (_, i) =>
    Math.sin((2 * Math.PI * 440 * i) / 44_100),
  );
  const whole = new PcmResampler(44_100, 24_000).push(tone);
  const split = new PcmResampler(44_100, 24_000);
  const parts: number[] = [];
  for (let at = 0; at < tone.length; at += 1_153)
    parts.push(...split.push(tone.subarray(at, at + 1_153)));
  expect(whole.length).toBe(24_000);
  expect(parts).toEqual(Array.from(whole));
});
