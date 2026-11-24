/// <reference types="vite-plus/client" />

import type { ConversationState, SpokenSendItem } from "@t3tools/client-runtime/voice-conversation";
import type { DesktopBridge, ThreadId } from "@t3tools/contracts";

import type { voiceTiming } from "./speech/useVoiceConversation";

interface ImportMetaEnv {
  readonly VITE_HTTP_URL: string;
  readonly VITE_WS_URL: string;
  readonly VITE_HOSTED_APP_URL: string;
  readonly VITE_HOSTED_APP_CHANNEL: string;
  readonly VITE_RELEASE_CHANNEL: string;
  readonly VITE_CLERK_PUBLISHABLE_KEY: string;
  readonly VITE_CLERK_JWT_TEMPLATE: string;
  readonly VITE_CLERK_CLI_OAUTH_CLIENT_ID: string;
  readonly VITE_RELAY_OTLP_TRACES_URL: string;
  readonly VITE_RELAY_OTLP_TRACES_DATASET: string;
  readonly VITE_RELAY_OTLP_TRACES_TOKEN: string;
  readonly T3CODE_DESKTOP_UPDATE_REPOSITORY: string;
  readonly APP_VERSION: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
    /** Dev builds only, from DevReplayHost. Agents call these from the browser console. */
    t3dev?: {
      readonly replayScenarios: () => ReadonlyArray<string>;
      readonly replay: (scenario?: string) => Promise<ThreadId>;
      /** The open thread's voice conversation; `start` outside a gesture may not prime speech. */
      readonly voice: {
        readonly start: () => void;
        readonly end: () => void;
        readonly headphones: (on: boolean) => void;
        readonly state: () => ConversationState | null;
        /** The open thread's spoken sends; an unknown one gates voice and queued edits. */
        readonly sends: () => ReadonlyArray<SpokenSendItem>;
        /** Releases an unknown or unsent send without sending anything. */
        readonly dismiss: (id: string) => void;
        readonly marks: typeof voiceTiming;
      };
    };
  }
}
