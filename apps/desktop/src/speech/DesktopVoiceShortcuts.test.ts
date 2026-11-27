import { it } from "@effect/vitest";
import type { DesktopVoiceShortcutsRequest, SnapShotKeyChord } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

// Electron's globalShortcut and command line are the only fakes.
const native = vi.hoisted(() => ({
  registered: new Map<string, () => void>(),
  taken: new Set<string>(), // held by another app
  switches: new Map<string, string>(),
}));
vi.mock("electron", () => ({
  globalShortcut: {
    register: (accelerator: string, callback: () => void) => {
      if (native.taken.has(accelerator) || native.registered.has(accelerator)) return false;
      native.registered.set(accelerator, callback);
      return true;
    },
    unregister: (accelerator: string) => native.registered.delete(accelerator),
  },
  app: { commandLine: { getSwitchValue: (name: string) => native.switches.get(name) ?? "" } },
}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { installVoiceShortcuts } from "../ipc/methods/snapShot.ts";
import { nativeWayland } from "./DesktopVoiceShortcuts.ts";

const chord = (key: string): SnapShotKeyChord => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: true,
  altKey: true,
  modKey: false,
});
const TALK = chord("t");
const STOP = chord("s");
const AGENT = chord("a");

function fakeContents() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    id: 7,
    sent: [] as unknown[],
    send(channel: string, payload: unknown) {
      this.sent.push([channel, payload]);
    },
    isDestroyed: () => false,
    on(event: string, listener: () => void) {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
    },
    removeListener(event: string, listener: () => void) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string) {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    listening: () => [...listeners.values()].reduce((count, set) => count + set.size, 0),
  };
}

beforeEach(() => {
  native.registered.clear();
  native.taken.clear();
  native.switches.clear();
  vi.unstubAllEnvs();
});

// Installs the IPC handler in a scope that closes like quit; `set` invokes it as the main window.
const withShortcuts = (
  run: (input: {
    readonly set: (request: DesktopVoiceShortcutsRequest, sender?: number) => Promise<unknown>;
    readonly contents: ReturnType<typeof fakeContents>;
  }) => Promise<void>,
  platform: NodeJS.Platform = "darwin",
) => {
  const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
  const contents = fakeContents();
  return Effect.scoped(
    Effect.gen(function* () {
      yield* installVoiceShortcuts();
      const handler = handlers.get("desktop:set-voice-shortcuts")!;
      yield* Effect.promise(() =>
        run({
          set: async (request, sender = 7) => handler({ sender: { id: sender } }, request),
          contents,
        }),
      );
    }),
  ).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome({ webContents: contents }),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        DesktopIpc.layerTest({
          handle: (channel, handler) => {
            handlers.set(channel, handler);
          },
          removeHandler: (channel) => {
            handlers.delete(channel);
          },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        }),
      ),
    ),
  );
};

describe("desktop voice shortcuts", () => {
  it.effect(
    "register only the chosen chords, deliver presses to their owner, and release at its clear and on quit",
    () =>
      Effect.gen(function* () {
        yield* withShortcuts(async ({ set, contents }) => {
          const none = { talk: null, stopAudio: null, stopAgent: null };
          expect(await set({ owner: "a", shortcuts: none })).toEqual(none);
          expect(native.registered.size).toBe(0);

          const chosen = { talk: TALK, stopAudio: STOP, stopAgent: null };
          expect(await set({ owner: "a", shortcuts: chosen })).toEqual({
            talk: "registered",
            stopAudio: "registered",
            stopAgent: null,
          });
          expect([...native.registered.keys()]).toEqual(["Alt+Shift+T", "Alt+Shift+S"]);
          native.registered.get("Alt+Shift+T")!();
          expect(contents.sent).toEqual([
            ["desktop:voice-shortcut", { owner: "a", action: "talk" }],
          ]);

          await set({ owner: "stale", shortcuts: null });
          expect(native.registered.size).toBe(2);
          await set({ owner: "a", shortcuts: null });
          expect(native.registered.size).toBe(0);
          expect(contents.listening()).toBe(0);

          await set({ owner: "b", shortcuts: chosen });
          expect(native.registered.size).toBe(2);
        });
        expect(native.registered.size).toBe(0); // quit closed the scope
      }),
  );

  it.effect("a taken chord reports taken while the others register", () =>
    withShortcuts(async ({ set }) => {
      native.taken.add("Alt+Shift+S");
      expect(
        await set({ owner: "a", shortcuts: { talk: TALK, stopAudio: STOP, stopAgent: AGENT } }),
      ).toEqual({ talk: "registered", stopAudio: "taken", stopAgent: "registered" });
      expect([...native.registered.keys()]).toEqual(["Alt+Shift+T", "Alt+Shift+A"]);
    }),
  );

  it.effect("a reload or crash of the page releases its chords", () =>
    withShortcuts(async ({ set, contents }) => {
      for (const event of ["did-navigate", "render-process-gone"]) {
        await set({ owner: event, shortcuts: { talk: TALK, stopAudio: null, stopAgent: null } });
        expect(native.registered.size).toBe(1);
        contents.emit(event);
        expect(native.registered.size).toBe(0);
      }
    }),
  );

  it.effect("refuses a sender that is not the main window", () =>
    withShortcuts(async ({ set }) => {
      const shortcuts = { talk: TALK, stopAudio: null, stopAgent: null };
      await expect(set({ owner: "a", shortcuts }, 8)).rejects.toBeDefined();
      expect(native.registered.size).toBe(0);
    }),
  );

  it.effect(
    "a clear sent while the first set still loads its implementation applies after it",
    () =>
      withShortcuts(async ({ set }) => {
        const shortcuts = { talk: TALK, stopAudio: null, stopAgent: null };
        await Promise.all([set({ owner: "a", shortcuts }), set({ owner: "a", shortcuts: null })]);
        expect(native.registered.size).toBe(0);
      }),
  );

  it.effect(
    "native Wayland reports unsupported, even under a stale x11 hint; --ozone-platform=x11 registers",
    () =>
      Effect.gen(function* () {
        const shortcuts = { talk: TALK, stopAudio: null, stopAgent: null };
        vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
        vi.stubEnv("ELECTRON_OZONE_PLATFORM_HINT", "x11"); // removed in Electron 38
        yield* withShortcuts(async ({ set }) => {
          expect(await set({ owner: "a", shortcuts })).toMatchObject({ talk: "unsupported" });
          expect(native.registered.size).toBe(0);
        }, "linux");
        native.switches.set("ozone-platform", "x11");
        yield* withShortcuts(async ({ set }) => {
          expect(await set({ owner: "a", shortcuts })).toMatchObject({ talk: "registered" });
        }, "linux");
      }),
  );

  it.each([
    ["an X11 session", { waylandSession: false }, false],
    ["a Wayland session on auto", { waylandSession: true, ozonePlatformHint: "auto" }, true],
    ["a Wayland session hinted to x11", { waylandSession: true, ozonePlatformHint: "x11" }, false],
    ["X11 forced to wayland", { waylandSession: false, ozonePlatform: "wayland" }, true],
    ["macOS", { platform: "darwin" as const, waylandSession: true }, false],
  ])("classifies %s", (_label, input, wayland) => {
    expect(
      nativeWayland({ platform: "linux", ozonePlatform: "", ozonePlatformHint: "", ...input }),
    ).toBe(wayland);
  });
});
