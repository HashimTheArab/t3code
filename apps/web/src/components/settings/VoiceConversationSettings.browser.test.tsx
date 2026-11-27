import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  DEFAULT_SERVER_SETTINGS,
  type FrontModelEligibility,
  ProviderInstanceId,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { chooseAudioDestination } from "~/speech/voiceConsent";
import { rereadTextGeneratorModels } from "~/textGenerators";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  answerRpc,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  dropSession,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const THREAD = threadWithHistory("settings", 1);

const CODEX_ROW: FrontModelEligibility = {
  kind: "providerInstance",
  instanceId: ProviderInstanceId.make(String(CODEX_PROVIDER.instanceId)),
  status: {
    eligible: true,
    selection: {
      kind: "providerInstance",
      instanceId: ProviderInstanceId.make(String(CODEX_PROVIDER.instanceId)),
    },
    route: "subscription",
    destination: "https://chatgpt.com",
  },
};

/**
 * Voice Settings against a server with a signed-in Codex, recording settings saves. `rows` is what
 * the server's eligibility answers.
 */
async function openVoiceSettings(
  settings: Record<string, unknown> = {},
  clientSettings: Partial<typeof DEFAULT_CLIENT_SETTINGS> = {},
  capabilities: Record<string, unknown> = {},
  rows: ReadonlyArray<FrontModelEligibility> = [CODEX_ROW],
  providers: ReadonlyArray<unknown> = [CODEX_PROVIDER],
) {
  const resources = new AsyncDisposableStack();
  resources.use(
    installFakeEnvironment([THREAD], {
      capabilities: {
        voiceTranscription: true,
        spokenMessages: true,
        voiceSessions: true,
        ...capabilities,
      },
      settings,
      providers,
    }),
  );
  resources.use(answerRpc(WS_METHODS.voiceFrontModels, () => Effect.succeed(rows)));
  // A host with no native speech: the catalog loads empty instead of failing.
  const served = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.pathname === "/api/voice/status") {
      return Response.json({ supported: false, reason: "No native speech on this host" });
    }
    if (url.pathname === "/api/voice/models") return Response.json({ models: [] });
    return served(input, init);
  };
  resources.defer(() => {
    globalThis.fetch = served;
  });
  const patches: unknown[] = [];
  resources.use(
    answerRpc(WS_METHODS.serverUpdateSettings, (input: { readonly patch: unknown }) =>
      Effect.sync(() => {
        patches.push(input.patch);
        return DEFAULT_SERVER_SETTINGS;
      }),
    ),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    ...clientSettings,
  });
  chooseAudioDestination({ kind: "environment", environmentId: ENVIRONMENT_ID });
  resources.defer(() => localStorage.removeItem("t3code:voice-audio-grant:v1"));
  resources.defer(() => localStorage.removeItem("t3code:voice-turns:v1"));
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/voice"] }));
  await router.load();
  const screen = await render(<AppRoot router={router} />, { router: false });
  resources.defer(() => screen[Symbol.asyncDispose]());
  return { patches, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}

const leaves = () => page.getByRole("list", { name: "What leaves this machine" });

it("shows the pipeline in four rows, where each runs, and what leaves as the front model changes", async () => {
  await using settings = await openVoiceSettings();
  for (const title of ["Hearing you finish", "Speech to text", "Front model", "Voice"]) {
    await expect.element(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  }
  // Its own server on this machine: hearing, transcription and the voice stay here.
  await expect.element(page.getByText("Runs on: this device").nth(2)).toBeVisible();
  // Off runs nowhere, so its row names no place at all.
  await expect.element(page.getByText(/Runs on: (nowhere|off)/)).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("combobox", { name: "Front model" }))
    .toHaveTextContent("Off: send my words directly");
  await expect
    .element(page.getByText("Not measured on this device yet. It fills in as you talk."))
    .toBeVisible();
  await expect.element(leaves().getByText(/chatgpt\.com/)).not.toBeInTheDocument();

  await page.getByRole("combobox", { name: "Front model" }).click();
  await expect
    .element(page.getByRole("option", { name: /Off: send my words directly.*Recommended/ }))
    .toBeVisible();
  await page.getByRole("option", { name: /Codex \(your plan\)/ }).click();
  await expect
    .element(
      leaves().getByText(
        "What you say, a short summary of this thread, and names from this project (file, folder and exported code names, the branch, the project dictionary) go to https://chatgpt.com.",
      ),
    )
    .toBeVisible();
  await expect
    .element(page.getByText("Nothing goes to https://chatgpt.com until you allow it here."))
    .toBeVisible();
  await page.getByRole("button", { name: "Allow" }).click();
  await vi.waitFor(() =>
    expect(settings.patches).toEqual([
      {
        voiceFrontModelConsent: { "https://chatgpt.com": true },
        voiceFrontModelProjectTerms: { "https://chatgpt.com": true },
      },
    ]),
  );

  // ElevenLabs is offered only by a server that relays it.
  await expect.element(page.getByRole("heading", { name: "ElevenLabs" })).not.toBeInTheDocument();

  // The engine offers Built-in and names GPT-Live as coming later.
  await page.getByRole("combobox", { name: "Voice engine" }).click();
  await expect
    .element(page.getByRole("option", { name: "GPT-Live (coming later)" }))
    .toHaveAttribute("aria-disabled", "true");
});

it("revokes a destination's consent by its full origin, whether or not a front model is chosen", async () => {
  await using settings = await openVoiceSettings({
    voiceFrontModelConsent: {
      "https://chatgpt.com": true,
      "https://api.example.test": true,
      "http://api.example.test": true,
    },
  });
  // Off: grants stay on the server, so each stays listed and revocable.
  await expect
    .element(page.getByRole("combobox", { name: "Front model" }))
    .toHaveTextContent("Off: send my words directly");
  // Two schemes on one host are two grants, each revoked alone.
  await page.getByRole("button", { name: "Revoke http://api.example.test", exact: true }).click();
  await vi.waitFor(() =>
    expect(settings.patches).toEqual([
      {
        voiceFrontModelConsent: { "http://api.example.test": false },
        voiceFrontModelProjectTerms: { "http://api.example.test": false },
      },
    ]),
  );
  settings.patches.length = 0;

  await page.getByRole("combobox", { name: "Front model" }).click();
  await page.getByRole("option", { name: /Codex \(your plan\)/ }).click();
  // Allowed before project names were disclosed: renewing it is one more Allow.
  await expect
    .element(page.getByText("You allowed https://chatgpt.com without project names."))
    .toBeVisible();
  await page.getByRole("button", { name: "Allow" }).click();
  await vi.waitFor(() =>
    expect(settings.patches).toEqual([
      {
        voiceFrontModelConsent: { "https://chatgpt.com": true },
        voiceFrontModelProjectTerms: { "https://chatgpt.com": true },
      },
    ]),
  );
  settings.patches.length = 0;
  await page.getByRole("button", { name: "Revoke https://chatgpt.com" }).click();
  await vi.waitFor(() =>
    expect(settings.patches).toEqual([
      {
        voiceFrontModelConsent: { "https://chatgpt.com": false },
        voiceFrontModelProjectTerms: { "https://chatgpt.com": false },
      },
    ]),
  );
});

it("keeps a saved front model that is no longer offered visible, and Off clears it", async () => {
  const gone = { kind: "providerInstance", instanceId: "claude-work" } as const;
  await using _settings = await openVoiceSettings(
    {},
    { voiceFrontModels: { [ENVIRONMENT_ID]: gone } as never },
  );
  const picker = page.getByRole("combobox", { name: "Front model" });
  await expect.element(picker).toHaveTextContent("claude-work (unavailable)");
  // It sends nowhere now, so nothing claims a destination and nothing asks to allow one.
  await expect
    .element(page.getByText("Not offered here now. Choose Off to stop using it."))
    .toBeVisible();
  await expect.element(leaves().getByText(/claude-work/)).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Allow" })).not.toBeInTheDocument();

  await picker.click();
  await page.getByRole("option", { name: /Off: send my words directly/ }).click();
  await expect.element(picker).toHaveTextContent("Off: send my words directly");
  expect(getClientSettings().voiceFrontModels).toEqual({});
});

it("offers no front model on a server that takes spoken messages but opens no voice sessions", async () => {
  await using _settings = await openVoiceSettings({}, {}, { voiceSessions: false });
  await page.getByRole("combobox", { name: "Front model" }).click();
  await expect
    .element(page.getByRole("option", { name: /Off: send my words directly/ }))
    .toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /Codex \(your plan\)/ }))
    .not.toBeInTheDocument();
});

it("offers Claude on a custom endpoint by its host, asks consent for that origin, and lists Codex as refused with why", async () => {
  const claude = ProviderInstanceId.make(String(CLAUDE_PROVIDER.instanceId));
  await using settings = await openVoiceSettings(
    {},
    {},
    {},
    [
      {
        kind: "providerInstance",
        instanceId: claude,
        status: {
          eligible: true,
          selection: { kind: "providerInstance", instanceId: claude },
          route: "endpoint",
          destination: "http://127.0.0.1:8317",
        },
      },
      {
        kind: "providerInstance",
        instanceId: CODEX_ROW.instanceId,
        status: { eligible: false, unavailable: "codex-custom-provider" },
      },
    ],
    [CODEX_PROVIDER, CLAUDE_PROVIDER],
  );
  await page.getByRole("combobox", { name: "Front model" }).click();
  const codex = page.getByRole("option", { name: /Codex/ });
  await expect.element(codex).toHaveAttribute("aria-disabled", "true");
  await expect
    .element(
      codex.getByText("Codex uses a custom model provider; voice replies need a ChatGPT sign-in."),
    )
    .toBeVisible();
  await page.getByRole("option", { name: /Claude via 127\.0\.0\.1:8317/ }).click();
  await expect
    .element(
      leaves().getByText(
        "What you say, a short summary of this thread, and names from this project (file, folder and exported code names, the branch, the project dictionary) go to http://127.0.0.1:8317.",
      ),
    )
    .toBeVisible();
  // A proxy is neither the user's plan nor billed per token here, so neither is claimed.
  await expect.element(page.getByText(/your plan's limits|per token/)).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Allow" }).click();
  await vi.waitFor(() =>
    expect(settings.patches).toEqual([
      {
        voiceFrontModelConsent: { "http://127.0.0.1:8317": true },
        voiceFrontModelProjectTerms: { "http://127.0.0.1:8317": true },
      },
    ]),
  );
});

it("asks the server again when a generator is refreshed, though its redacted settings look the same", async () => {
  const work = ProviderInstanceId.make("work");
  const rows: FrontModelEligibility[] = [
    {
      kind: "textGenerator",
      instanceId: work,
      status: { eligible: false, unavailable: "model-missing" },
    },
  ];
  await using _settings = await openVoiceSettings(
    {
      textGenerators: {
        work: {
          kind: "openaiCompatible",
          label: "Work key",
          baseUrl: "https://api.example.test/v1",
          apiKey: "",
          enabled: true,
        },
      },
    },
    {},
    {},
    rows,
  );
  const picker = page.getByRole("combobox", { name: "Front model" });
  await picker.click();
  await expect
    .element(page.getByRole("option", { name: /Work key/ }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");

  // A replaced key: the server now lists a model, but the client sees the same redaction marker.
  rows[0] = {
    kind: "textGenerator",
    instanceId: work,
    status: {
      eligible: true,
      selection: { kind: "textGenerator", instanceId: work, model: "gpt-4o-mini" },
      route: "key",
      destination: "https://api.example.test",
    },
  };
  rereadTextGeneratorModels(ENVIRONMENT_ID, work);
  await picker.click();
  await expect
    .element(page.getByRole("option", { name: /Work key · gpt-4o-mini \(API key\)/ }))
    .not.toHaveAttribute("aria-disabled", "true");
});

// The environment's ElevenLabs routes; the key it saves is never read back.
function elevenLabsRoutes() {
  const state = {
    saved: false,
    keyWrites: [] as unknown[],
    voicesFail: true,
    usageFails: true,
  };
  const refused = (reason: string) =>
    Response.json({ _tag: "ElevenLabsError", reason }, { status: 422 });
  const served = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === "/api/voice/cloud/keys") {
      return Response.json({
        openai: false,
        xai: false,
        openrouter: false,
        elevenlabs: state.saved,
      });
    }
    if (pathname === "/api/voice/cloud/elevenlabs/key") {
      const body = (await request.json()) as { readonly key: unknown };
      state.keyWrites.push(body);
      state.saved = body.key !== null;
      return new Response(null, { status: 204 });
    }
    if (pathname === "/api/voice/cloud/elevenlabs/voices") {
      if (state.voicesFail) return refused("rejected-key");
      return Response.json({
        voices: [
          { id: "voice1", name: "Rachel" },
          { id: "voice2", name: "Adam", language: "en" },
        ],
      });
    }
    if (pathname === "/api/voice/cloud/elevenlabs/usage") {
      if (state.usageFails) return refused("usage-unavailable");
      return Response.json({ month: "2026-11", characters: 1234 });
    }
    return served(input, init);
  };
  return Object.assign(state, {
    [Symbol.dispose]: () => {
      globalThis.fetch = served;
    },
  });
}

it("ElevenLabs: a key saved and removed without echo, a voice chosen apart from the reply voice, and the cap and usage", async () => {
  await using settings = await openVoiceSettings({}, {}, { elevenLabsVoice: true });
  using routes = elevenLabsRoutes();
  const row = () => page.getByRole("heading", { name: "ElevenLabs" });
  await expect.element(row()).toBeVisible();
  await page.getByRole("button", { name: "Set up…" }).click();
  const dialog = page.getByRole("dialog", { name: "ElevenLabs voice on Render scenarios" });
  await expect
    .element(dialog.getByText(/sends the text of replies read aloud to ElevenLabs/))
    .toBeVisible();
  // Usage that cannot be read is never shown as zero.
  await expect
    .element(
      dialog.getByText(
        "Usage unavailable: Render scenarios cannot read its ElevenLabs usage, so it sends nothing to ElevenLabs.",
      ),
    )
    .toBeVisible();
  routes.usageFails = false;
  await dialog.getByRole("button", { name: "Refresh" }).click();
  await expect
    .element(dialog.getByText("1,234 of 100,000 characters used this month"))
    .toBeVisible();

  const key = dialog.getByLabelText("ElevenLabs API key");
  await key.fill("sk_live_secret_value");
  await dialog.getByRole("button", { name: "Save key" }).click();
  await vi.waitFor(() => expect(routes.keyWrites).toEqual([{ key: "sk_live_secret_value" }]));
  await expect.element(key).toHaveValue("");
  await expect
    .element(key)
    .toHaveAttribute("placeholder", "Stored secret, enter a new value to replace");
  expect(document.body.innerHTML).not.toContain("sk_live_secret_value");

  await expect
    .element(dialog.getByText("ElevenLabs refused the API key on Render scenarios."))
    .toBeVisible();
  routes.voicesFail = false;
  await dialog.getByRole("button", { name: "Retry" }).click();
  await dialog.getByRole("combobox", { name: "ElevenLabs voice" }).click();
  await page.getByRole("option", { name: /Adam/ }).click();
  await dialog.getByRole("button", { name: "Use ElevenLabs" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(getClientSettings().voiceElevenLabs).toEqual({
    [ENVIRONMENT_ID]: { voiceId: "voice2", name: "Adam" },
  });
  expect(getClientSettings().voiceConversationVoice).toBe(
    DEFAULT_CLIENT_SETTINGS.voiceConversationVoice,
  );
  await expect.element(page.getByText("Adam on Render scenarios")).toBeVisible();
  // The Voice row's own Test voice speaks through ElevenLabs, and says what it costs first.
  await expect.element(page.getByText("Test voice uses 31 ElevenLabs characters.")).toBeVisible();
  await expect
    .element(
      leaves().getByText("The text read aloud from replies, from Render scenarios to ElevenLabs."),
    )
    .toBeVisible();

  await page.getByRole("button", { name: "Manage…" }).click();
  const cap = dialog.getByLabelText("Monthly character cap");
  await cap.fill("5000");
  await dialog.getByLabelText("ElevenLabs API key").click(); // blur commits the cap
  await vi.waitFor(() =>
    expect(settings.patches).toEqual([{ elevenLabsMonthlyCharacterCap: 5000 }]),
  );
  // An emptied field is not a cap of zero: it saves nothing and shows the environment's cap,
  // which this fake keeps at the default.
  await cap.clear();
  await dialog.getByLabelText("ElevenLabs API key").click();
  await expect.element(cap).toHaveValue(100_000);
  await cap.fill("6000");
  await dialog.getByLabelText("ElevenLabs API key").click();
  await vi.waitFor(() =>
    expect(settings.patches).toEqual([
      { elevenLabsMonthlyCharacterCap: 5000 },
      { elevenLabsMonthlyCharacterCap: 6000 },
    ]),
  );
  await dialog.getByRole("button", { name: "Remove key…" }).click();
  await page
    .getByRole("dialog", { name: "Remove the ElevenLabs key?" })
    .getByRole("button", { name: "Remove key" })
    .click();
  await vi.waitFor(() => expect(routes.keyWrites.at(-1)).toEqual({ key: null }));

  // While its environment is disconnected the dialog writes nothing and says why.
  await dropSession();
  await expect
    .element(
      dialog.getByText("Connect to Render scenarios with voice access to change ElevenLabs."),
    )
    .toBeVisible();
  await expect.element(dialog.getByLabelText("Monthly character cap")).not.toBeInTheDocument();
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  await expect.element(dialog.getByLabelText("Monthly character cap")).toBeVisible();
});

it("a saved ElevenLabs choice on a server that no longer relays it can still be stopped", async () => {
  await using _settings = await openVoiceSettings(
    {},
    {
      voiceElevenLabs: { [ENVIRONMENT_ID]: { voiceId: "voice1", name: "Rachel" } },
    },
  );
  await expect
    .element(
      page.getByText(
        "Render scenarios cannot relay ElevenLabs speech. Update it to use ElevenLabs.",
      ),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Set up…" })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Stop using ElevenLabs" }).click();
  await vi.waitFor(() => expect(getClientSettings().voiceElevenLabs).toEqual({}));
  await expect.element(page.getByRole("heading", { name: "ElevenLabs" })).not.toBeInTheDocument();
});
