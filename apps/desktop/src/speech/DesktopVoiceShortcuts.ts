import { type VoiceConversationShortcuts, VoiceShortcutAction } from "@t3tools/contracts";
import * as Electron from "electron";

import { VOICE_SHORTCUT_CHANNEL } from "../ipc/channels.ts";
import { toElectronAccelerator } from "../snapShot/snapShot.ts";

// Each ends the page that registered, so its conversation, without an End.
const PAGE_GONE = ["did-navigate", "render-process-gone", "destroyed"] as const;

type Contents = Pick<Electron.WebContents, "send" | "isDestroyed" | "on" | "removeListener">;

/** One conversation's accelerators at a time; a press goes only to the page that registered it. */
export function makeVoiceShortcuts() {
  let current: { readonly registered: string[]; detach(): void } | null = null;

  const release = () => {
    if (current === null) return;
    for (const accelerator of current.registered) Electron.globalShortcut.unregister(accelerator);
    current.detach();
    current = null;
  };

  return {
    /** Returns the actions whose chord the system refused, for the page to show. */
    set(shortcuts: VoiceConversationShortcuts | null, contents: Contents) {
      release();
      const registered: string[] = [];
      const refused: VoiceShortcutAction[] = [];
      for (const action of VoiceShortcutAction.literals) {
        const chord = shortcuts?.[action] ?? null;
        if (chord === null) continue;
        const accelerator = toElectronAccelerator(chord);
        try {
          const ok = Electron.globalShortcut.register(accelerator, () => {
            if (!contents.isDestroyed()) contents.send(VOICE_SHORTCUT_CHANNEL, action);
          });
          if (ok) registered.push(accelerator);
          else refused.push(action);
        } catch {
          refused.push(action); // an accelerator Electron cannot parse is as unusable as a taken one
        }
      }
      if (registered.length === 0) return refused;
      for (const event of PAGE_GONE) contents.on(event as "destroyed", release);
      current = {
        registered,
        detach: () => {
          for (const event of PAGE_GONE) contents.removeListener(event as "destroyed", release);
        },
      };
      return refused;
    },
    release,
    /** A probe would report this app's own chord taken, and its unregister would drop it. */
    holds: (accelerator: string) => current?.registered.includes(accelerator) ?? false,
  };
}
