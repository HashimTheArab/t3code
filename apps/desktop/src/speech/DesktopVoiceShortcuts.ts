import type {
  DesktopVoiceShortcutPress,
  DesktopVoiceShortcutsResult,
  VoiceConversationShortcuts,
  VoiceShortcutAction,
} from "@t3tools/contracts";
import * as Electron from "electron";

import { VOICE_SHORTCUT_CHANNEL } from "../ipc/channels.ts";
import { isWaylandSession, toElectronAccelerator } from "../snapShot/snapShot.ts";

const ACTIONS = [
  "talk",
  "stopAudio",
  "stopAgent",
] as const satisfies ReadonlyArray<VoiceShortcutAction>;
// Each ends the page that registered, so its conversation, without an End.
const PAGE_GONE = ["did-navigate", "render-process-gone", "destroyed"] as const;

type Contents = Pick<Electron.WebContents, "send" | "isDestroyed" | "on" | "removeListener">;

/**
 * Whether Electron runs on native Wayland, where it cannot register global accelerators. Electron
 * 38 dropped `ELECTRON_OZONE_PLATFORM_HINT`; a switch decides, else auto follows the session.
 */
export function nativeWayland(input: {
  readonly platform: NodeJS.Platform;
  readonly ozonePlatform: string;
  readonly ozonePlatformHint: string;
  readonly waylandSession: boolean;
}): boolean {
  if (input.platform !== "linux") return false;
  const chosen = input.ozonePlatform || input.ozonePlatformHint;
  if (chosen === "x11") return false;
  return chosen === "wayland" || input.waylandSession;
}

/** One conversation's accelerators at a time; a press goes only to the page that registered it. */
export function makeVoiceShortcuts(wayland: boolean) {
  let current: { readonly owner: string; readonly registered: string[]; detach(): void } | null =
    null;

  const release = () => {
    if (current === null) return;
    for (const accelerator of current.registered) Electron.globalShortcut.unregister(accelerator);
    current.detach();
    current = null;
  };

  return {
    set(
      owner: string,
      shortcuts: VoiceConversationShortcuts,
      contents: Contents,
    ): DesktopVoiceShortcutsResult {
      release();
      const registered: string[] = [];
      const result: Record<VoiceShortcutAction, DesktopVoiceShortcutsResult[VoiceShortcutAction]> =
        {
          talk: null,
          stopAudio: null,
          stopAgent: null,
        };
      for (const action of ACTIONS) {
        const chord = shortcuts[action];
        if (chord === null) continue;
        if (wayland) {
          result[action] = "unsupported";
          continue;
        }
        const accelerator = toElectronAccelerator(chord);
        const press: DesktopVoiceShortcutPress = { owner, action };
        let ok = false;
        try {
          ok = Electron.globalShortcut.register(accelerator, () => {
            if (!contents.isDestroyed()) contents.send(VOICE_SHORTCUT_CHANNEL, press);
          });
        } catch {
          // An accelerator Electron cannot parse is as unusable as a taken one.
        }
        if (ok) registered.push(accelerator);
        result[action] = ok ? "registered" : "taken";
      }
      const gone = () => {
        if (current?.owner === owner) release();
      };
      for (const event of PAGE_GONE) contents.on(event as "destroyed", gone);
      current = {
        owner,
        registered,
        detach: () => {
          for (const event of PAGE_GONE) contents.removeListener(event as "destroyed", gone);
        },
      };
      return result;
    },
    /** A late clear from an ended conversation leaves a newer one's accelerators. */
    clear(owner: string) {
      if (current?.owner === owner) release();
    },
    release,
  };
}

export type VoiceShortcuts = ReturnType<typeof makeVoiceShortcuts>;

/** Reads the backend once Electron is ready. */
export function createVoiceShortcuts(platform: NodeJS.Platform): VoiceShortcuts {
  const { commandLine } = Electron.app;
  return makeVoiceShortcuts(
    nativeWayland({
      platform,
      ozonePlatform: commandLine.getSwitchValue("ozone-platform"),
      ozonePlatformHint: commandLine.getSwitchValue("ozone-platform-hint"),
      waylandSession: isWaylandSession(platform, process.env),
    }),
  );
}
