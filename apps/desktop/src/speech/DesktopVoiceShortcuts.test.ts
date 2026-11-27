import { it } from "@effect/vitest";
import type { SnapShotKeyChord, VoiceConversationShortcuts } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

// Electron's globalShortcut is the only fake.
const native = vi.hoisted(() => ({
  registered: new Map<string, () => void>(),
  taken: new Set<string>(), // held by another app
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
}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { installVoiceShortcuts } from "../ipc/methods/snapShot.ts";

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
});

// Installs the IPC handler in a scope that closes like quit; `set` invokes it as the main window.
const withShortcuts = (
  run: (input: {
    readonly set: (
      shortcuts: VoiceConversationShortcuts | null,
      sender?: number,
    ) => Promise<unknown>;
    readonly check: (chord: SnapShotKeyChord) => Promise<unknown>;
    readonly contents: ReturnType<typeof fakeContents>;
  }) => Promise<void>,
) => {
  const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
  const contents = fakeContents();
  return Effect.scoped(
    Effect.gen(function* () {
      yield* installVoiceShortcuts();
      const handler = handlers.get("desktop:set-voice-shortcuts")!;
      const checker = handlers.get("desktop:check-voice-shortcut")!;
      yield* Effect.promise(() =>
        run({
          set: async (shortcuts, sender = 7) => handler({ sender: { id: sender } }, shortcuts),
          check: async (chord) => checker({ sender: { id: 7 } }, chord),
          contents,
        }),
      );
    }),
  ).pipe(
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
    "register only the chosen chords, deliver presses to the page, and release at a clear and on quit",
    () =>
      Effect.gen(function* () {
        yield* withShortcuts(async ({ set, contents }) => {
          await set({ talk: null, stopAudio: null, stopAgent: null });
          expect(native.registered.size).toBe(0);
          expect(contents.listening()).toBe(0);

          const chosen = { talk: TALK, stopAudio: STOP, stopAgent: null };
          await set(chosen);
          expect([...native.registered.keys()]).toEqual(["Alt+Shift+T", "Alt+Shift+S"]);
          native.registered.get("Alt+Shift+T")!();
          expect(contents.sent).toEqual([["desktop:voice-shortcut", "talk"]]);

          await set(null);
          expect(native.registered.size).toBe(0);
          expect(contents.listening()).toBe(0);

          await set(chosen);
          expect(native.registered.size).toBe(2);
        });
        expect(native.registered.size).toBe(0); // quit closed the scope
      }),
  );

  it.effect(
    "a chord refused at registration is reported while the others register; the check reports a taken chord, and one held for voice as free",
    () =>
      withShortcuts(async ({ set, check }) => {
        native.taken.add("Alt+Shift+S");
        expect(await check(STOP)).toBe(false);
        expect(await check(TALK)).toBe(true);
        expect(native.registered.size).toBe(0); // the check holds nothing
        native.taken.add("Alt+Shift+A"); // claimed after the check saw it free
        expect(await set({ talk: TALK, stopAudio: STOP, stopAgent: AGENT })).toEqual([
          "stopAudio",
          "stopAgent",
        ]);
        expect([...native.registered.keys()]).toEqual(["Alt+Shift+T"]);
        native.taken.delete("Alt+Shift+A");
        expect(await set({ talk: TALK, stopAudio: STOP, stopAgent: AGENT })).toEqual(["stopAudio"]);
        expect([...native.registered.keys()]).toEqual(["Alt+Shift+T", "Alt+Shift+A"]);
        expect(await check(TALK)).toBe(true);
        expect([...native.registered.keys()]).toEqual(["Alt+Shift+T", "Alt+Shift+A"]);
      }),
  );

  it.effect("a reload or crash of the page releases its chords", () =>
    withShortcuts(async ({ set, contents }) => {
      for (const event of ["did-navigate", "render-process-gone"]) {
        await set({ talk: TALK, stopAudio: null, stopAgent: null });
        expect(native.registered.size).toBe(1);
        contents.emit(event);
        expect(native.registered.size).toBe(0);
      }
    }),
  );

  it.effect("refuses a sender that is not the main window", () =>
    withShortcuts(async ({ set }) => {
      await expect(set({ talk: TALK, stopAudio: null, stopAgent: null }, 8)).rejects.toBeDefined();
      expect(native.registered.size).toBe(0);
    }),
  );
});
