import {
  type FrontModelEligibility,
  ProviderInstanceId,
  type ServerProvider,
  type TextGeneratorConfig,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { frontModelRuntimes } from "./frontModel";

const CLAUDE = ProviderInstanceId.make("claude");
const CODEX = ProviderInstanceId.make("codex");
const WORK = ProviderInstanceId.make("work");
const providers = [
  { instanceId: CLAUDE, driver: "claudeAgent" },
  { instanceId: CODEX, driver: "codex" },
] as unknown as ReadonlyArray<ServerProvider>;
const textGenerators: Record<string, TextGeneratorConfig> = {
  work: {
    kind: "openaiCompatible",
    label: "Work key",
    baseUrl: "https://api.example.test/v1",
    apiKey: "",
    enabled: true,
  },
};
const rows: ReadonlyArray<FrontModelEligibility> = [
  {
    kind: "textGenerator",
    instanceId: WORK,
    status: {
      eligible: true,
      selection: { kind: "textGenerator", instanceId: WORK, model: "gpt-4o-mini" },
      route: "key",
      destination: "https://api.example.test",
    },
  },
  {
    kind: "providerInstance",
    instanceId: CLAUDE,
    status: {
      eligible: true,
      selection: { kind: "providerInstance", instanceId: CLAUDE },
      route: "endpoint",
      destination: "http://127.0.0.1:8317",
    },
  },
  {
    kind: "providerInstance",
    instanceId: CODEX,
    status: { eligible: false, unavailable: "codex-custom-provider" },
  },
  {
    kind: "providerInstance",
    instanceId: ProviderInstanceId.make("off"),
    status: { eligible: false, unavailable: "not-configured" },
  },
];

it("offers what the server accepts at its destination, and lists refusals without one", () => {
  const runtimes = frontModelRuntimes({ rows, providers, textGenerators });
  expect(
    runtimes.map(({ name, route, destination, refused }) => ({
      name,
      route,
      destination,
      refused,
    })),
  ).toEqual([
    { name: "Claude", route: "endpoint", destination: "http://127.0.0.1:8317", refused: undefined },
    {
      name: "Work key · gpt-4o-mini",
      route: "key",
      destination: "https://api.example.test",
      refused: undefined,
    },
    { name: "Codex", route: null, destination: null, refused: "codex-custom-provider" },
  ]);
  expect(runtimes[2]?.selection).toBeNull();
});

it("keeps a saved choice the server no longer offers, sending nowhere, with the reason it has", () => {
  const gone = frontModelRuntimes({
    rows,
    providers,
    textGenerators,
    chosen: { kind: "providerInstance", instanceId: ProviderInstanceId.make("claude-work") },
  }).at(-1);
  expect(gone).toMatchObject({ name: "claude-work", destination: null, missing: true });

  const refused = frontModelRuntimes({
    rows,
    providers,
    textGenerators,
    chosen: { kind: "providerInstance", instanceId: CODEX },
  });
  expect(refused.filter(({ name }) => name === "Codex")).toEqual([
    expect.objectContaining({
      destination: null,
      missing: true,
      refused: "codex-custom-provider",
    }),
  ]);
});

it("a saved generator model the server no longer suggests still runs there, so it keeps its destination", () => {
  const saved = { kind: "textGenerator", instanceId: WORK, model: "gpt-4.1-nano" } as const;
  const runtimes = frontModelRuntimes({ rows, providers, textGenerators, chosen: saved });
  expect(runtimes.filter(({ selection }) => selection?.kind === "textGenerator")).toEqual([
    expect.objectContaining({
      name: "Work key · gpt-4o-mini",
      destination: "https://api.example.test",
    }),
    {
      key: expect.any(String),
      name: "Work key · gpt-4.1-nano",
      selection: saved,
      route: "key",
      destination: "https://api.example.test",
    },
  ]);
});
