import { expect, it } from "vite-plus/test";
import reference from "./testFixtures/whisper-features.json" with { type: "json" };
import { whisperFeatures } from "./smartTurn.ts";

it("matches upstream Whisper features for 3 s of audio padded in front to 8 s", () => {
  // The fixture's generator computes the same tones in float64 and rounds them to float32.
  const features = whisperFeatures(
    Float32Array.from(
      { length: 48_000 },
      (_, n) =>
        0.4 * Math.sin((2 * Math.PI * 220 * n) / 16_000) * (n / 48_000) +
        0.2 * Math.sin((2 * Math.PI * 1375 * n) / 16_000 + 0.5) +
        0.05 * Math.sin((2 * Math.PI * 5100 * n) / 16_000),
    ),
  );
  expect(features).toHaveLength(80 * 800);
  let worst = 0;
  for (const [frame, bins] of Object.entries(reference.frames))
    for (const [mel, value] of bins.entries())
      worst = Math.max(worst, Math.abs(features[mel * 800 + Number(frame)]! - value));
  expect(worst).toBeLessThan(1e-4);
});
