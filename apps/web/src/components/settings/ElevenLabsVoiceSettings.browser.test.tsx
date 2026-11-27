import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { ElevenLabsRow } from "./ElevenLabsVoiceSettings";

// The fake environment serves one environment, so two are presented here as
// CloudVoiceConfiguration's test does; their HTTP is faked at fetch.
const A = EnvironmentId.make("studio");
const B = EnvironmentId.make("laptop");
const presented = (environmentId: EnvironmentId, label: string) => ({
  environmentId,
  label,
  connection: { phase: "connected" },
  serverConfig: {
    settings: DEFAULT_SERVER_SETTINGS,
    environment: { capabilities: { elevenLabsVoice: true } },
  },
});
const ENVIRONMENTS = [presented(A, "Studio"), presented(B, "Laptop")];

vi.mock(import("../../state/session"), { spy: true });
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({ environments: ENVIRONMENTS }),
  useEnvironment: (id: EnvironmentId | null) =>
    ENVIRONMENTS.find((environment) => environment.environmentId === id) ?? null,
}));

const prepared = (environmentId: EnvironmentId) => {
  const target = new PrimaryConnectionTarget({
    environmentId,
    label: environmentId,
    httpBaseUrl: `http://${environmentId}.test`,
    wsBaseUrl: `ws://${environmentId}.test`,
  });
  return Option.some({ ...target, target, socketUrl: target.wsBaseUrl, httpAuthorization: null });
};
const PREPARED = new Map([A, B].map((id) => [id, prepared(id)])); // stable, as the app's are

it("a key save and voice list still pending when the scope moves to another environment settle on the first only", async () => {
  const studioVoices = Promise.withResolvers<Response>();
  const studioSave = Promise.withResolvers<Response>();
  const writes: Array<[string, unknown]> = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/api/voice/cloud/keys")
      return Response.json({ openai: false, xai: false, elevenlabs: true });
    if (url.pathname === "/api/voice/cloud/elevenlabs/usage")
      return Response.json({ month: "2026-11", characters: 0 });
    if (url.pathname === "/api/voice/cloud/elevenlabs/voices")
      return url.host === "studio.test"
        ? studioVoices.promise
        : Response.json({ voices: [{ id: "bella", name: "Bella" }] });
    if (url.pathname === "/api/voice/cloud/elevenlabs/key") {
      writes.push([url.host, await request.json()]);
      return url.host === "studio.test" ? studioSave.promise : new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  });
  using _fetch = fetch;
  using _scope = vi.mocked(useEnvironmentScope).mockReturnValue(true);
  using _prepared = vi
    .mocked(usePreparedConnection)
    .mockImplementation((id) => (id === null ? Option.none() : PREPARED.get(id)!) as never);

  await using screen = await render(<ElevenLabsRow environmentId={A} several={false} />);
  await page.getByRole("button", { name: "Set up…" }).click();
  const studio = page.getByRole("dialog", { name: "ElevenLabs voice on Studio" });
  await studio.getByLabelText("ElevenLabs API key").fill("sk_studio_key");
  await studio.getByRole("button", { name: "Save key" }).click();
  await vi.waitFor(() => expect(writes).toEqual([["studio.test", { key: "sk_studio_key" }]]));
  await expect.element(studio.getByText("Loading voices…")).toBeVisible();
  await studio.getByRole("button", { name: "Cancel" }).click();

  await screen.rerender(<ElevenLabsRow environmentId={B} several={false} />);
  await page.getByRole("button", { name: "Set up…" }).click();
  const laptop = page.getByRole("dialog", { name: "ElevenLabs voice on Laptop" });
  studioVoices.resolve(Response.json({ voices: [{ id: "adam", name: "Adam" }] }));
  studioSave.resolve(new Response(null, { status: 204 }));
  await laptop.getByRole("combobox", { name: "ElevenLabs voice" }).click();
  await expect.element(page.getByRole("option", { name: "Bella" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "Adam" })).not.toBeInTheDocument();
  expect(writes).toEqual([["studio.test", { key: "sk_studio_key" }]]);
  await userEvent.keyboard("{Escape}");
  await laptop.getByRole("button", { name: "Cancel" }).click();

  // More than one environment in scope asks for one before anything can be set up.
  await screen.rerender(<ElevenLabsRow environmentId={null} several />);
  await expect
    .element(page.getByText("Choose one environment above to set up ElevenLabs."))
    .toBeVisible();
});

it("replacing a saved key hides the old account's voices until the new key's list arrives", async () => {
  const replaced = Promise.withResolvers<Response>();
  let keyWrites = 0;
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === "/api/voice/cloud/keys")
      return Response.json({ openai: false, xai: false, elevenlabs: true });
    if (pathname === "/api/voice/cloud/elevenlabs/usage")
      return Response.json({ month: "2026-11", characters: 0 });
    if (pathname === "/api/voice/cloud/elevenlabs/voices")
      return keyWrites === 0
        ? Response.json({ voices: [{ id: "bella", name: "Bella" }] })
        : replaced.promise;
    if (pathname === "/api/voice/cloud/elevenlabs/key") {
      keyWrites += 1;
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  });
  using _scope = vi.mocked(useEnvironmentScope).mockReturnValue(true);
  using _prepared = vi
    .mocked(usePreparedConnection)
    .mockImplementation((id) => (id === null ? Option.none() : PREPARED.get(id)!) as never);

  await using _screen = await render(<ElevenLabsRow environmentId={A} several={false} />);
  await page.getByRole("button", { name: "Set up…" }).click();
  const dialog = page.getByRole("dialog", { name: "ElevenLabs voice on Studio" });
  await dialog.getByRole("combobox", { name: "ElevenLabs voice" }).click();
  await expect.element(page.getByRole("option", { name: "Bella" })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  await dialog.getByLabelText("ElevenLabs API key").fill("sk_other_account");
  await dialog.getByRole("button", { name: "Save key" }).click();
  await expect.element(dialog.getByText("Loading voices…")).toBeVisible();
  replaced.resolve(Response.json({ voices: [{ id: "adam", name: "Adam" }] }));
  await dialog.getByRole("combobox", { name: "ElevenLabs voice" }).click();
  await expect.element(page.getByRole("option", { name: "Adam" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "Bella" })).not.toBeInTheDocument();
});
