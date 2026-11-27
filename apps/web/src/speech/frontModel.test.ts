import type { ProviderInstanceId, TextGeneratorConfig } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { frontModelRuntimes } from "./frontModel";

const generator: TextGeneratorConfig = {
  kind: "openaiCompatible",
  label: "Work key",
  baseUrl: "https://api.example.test/v1",
  apiKey: "",
  enabled: true,
};

it("never picks a model that cannot chat as a generator's front model", () => {
  const runtimes = frontModelRuntimes({
    providers: [],
    textGenerators: { work: generator },
    generatorModels: new Map([["work", ["gpt-4o", "gpt-4o-mini-transcribe", "text-embedding-3"]]]),
  });
  expect(runtimes.map(({ selection }) => selection)).toEqual([
    { kind: "textGenerator", instanceId: "work" as ProviderInstanceId, model: "gpt-4o" },
  ]);
});
