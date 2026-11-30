# Voice conversations: roadmap and status

Two-way voice for T3 Code: talk to the open thread's agent, hear it answer, and talk over it to interrupt. It works with every provider, not just Codex. Design discussion: pingdotgg/t3code#41439.

Status as of 2026-11-30: built and merged on this branch for **web and desktop**, synced with upstream `main`. The owner's hands-on desktop check is in progress. **Mobile is not supported yet.**

## Try it

```sh
git clone -b voice-mode https://github.com/HashimTheArab/t3code.git && cd t3code
curl -fsSL https://vite.plus | bash   # installs vp
vp i
vp run dev
```

1. **Settings → Voice:** choose where audio is transcribed, and download a local model (Parakeet). Then download **Phonon**, a local English voice of about 62 MB.
2. **Settings → Voice → Conversations:** pick a listening mode and a reply voice. Optionally turn on a front model and allow it.
3. Open any thread that has at least one message and press the conversation button next to the composer's microphone.

Headphones give the best results. Talking over a reply on laptop speakers is not enabled yet.

## How it works

A conversation runs in four steps. Each step shows where it runs and what leaves the machine.

| Step               | Default                                                                                                          | Options                                                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hearing you finish | On the environment: Silero voice activity detection, plus Smart Turn so a pause mid-thought doesn't end the turn | Push-to-talk                                                                                                                                                                            |
| Speech to text     | Local Parakeet on the environment                                                                                | Apple Speech (macOS 26 or later); OpenAI, Grok or OpenRouter with your own key                                                                                                          |
| Who answers first  | **Direct relay**: your words go straight to the thread's agent                                                   | A **front model** that answers in about a second and passes your words on verbatim: Claude or Codex on your plan, Claude Code on a custom endpoint, or a text generator with an API key |
| Voice              | Phonon, a local voice that runs in the page                                                                      | Device voices; ElevenLabs with your own key and a monthly character cap                                                                                                                 |

Safety rules:

- Speech never stops the agent and never answers approvals or questions; those stay taps.
- Every spoken message is sent exactly once, including across reconnects and server restarts.
- A front model sends nothing until you **Allow** its destination.
- A rewrite proposed by the front model waits for you to tap **Send**.

## Done

- **Capture:** onset gate with pre-roll, and a stream per utterance with exactly-once delivery.
- **End of turn:** Silero detection on the environment, Smart Turn detection of unfinished thoughts, and cloud transcription streams.
- **Conversation controller:** standby, mute and end; one voice session across tabs; a send ledger; and thread events that decide when an answer is complete.
- **Reading answers:** speakable-text extraction (the start of an answer, then **Read more**), a speech queue, cues, and talk-over that fades then stops a reply, on headphones.
- **Front-model engine:** a server-side voice session, a bounded thread-state summary, and project vocabulary so spoken names come out right. It runs on Claude or Codex subscriptions, on a Claude custom endpoint, or on streaming API keys.
- **Voices:** in-page PCM player, Phonon served by the environment and checked against its hash, and ElevenLabs relayed through the environment with a spend cap.
- **Web and desktop UI:** voice strip, composer control, settings, command palette entries and keybindings. On desktop: global shortcuts and confirmation tones.
- **Desktop packaging:** Smart Turn and Phonon run offline in the packaged app.
- **Docs:** `docs/user/voice-input.md#voice-conversations`.

## Verified

- **End-to-end on the same machine, simulated microphone:** direct relay, the front model through Claude, Phonon, talk-over on headphones, and exactly-once sending (8 of 8).
- **Speed:** with direct relay, the first word arrived about 1.6 s after speech ended; with a front model, 1.8–4 s.
- **ElevenLabs:** a live check with a real key passed.
- **Front-model behaviour:** evals ran on real subscriptions (Claude Haiku, Codex).
- **Remote:** a real microphone works over Tailscale. A bug where a slow link fell behind on uploads is fixed.

## In progress: owner desktop check

- [x] Real microphone over a remote connection: dictation and conversation
- [x] ElevenLabs live check
- [ ] Several back-and-forth turns, with measured latency
- [ ] Talk-over with headphones, on a real microphone
- [ ] Talk-over on laptop speakers. If echo cancellation holds, talking over a reply without headphones gets turned on.
- [ ] ElevenLabs in the app: picking a voice, Test voice and the monthly cap
- [ ] Packaged macOS app, offline: Phonon and Smart Turn

## Known issues and limits

- A very quiet microphone input can be treated as "no speech". One owner session saw this; the cause is not confirmed.
- Talking over a reply on speakers is off until the speaker check passes.
- Phonon is English only. Other languages fall back to a device voice.
- Packaging is unverified on Windows (sidecar Smart Turn probe), Linux (Electron probe) and macOS x64.

## Not built yet

- **Mobile (iOS and Android):** push-to-talk capture, speech output, the voice strip and settings. Hands-free listening on mobile comes after native audio-level tracing.
- **Optional realtime engines:** OpenAI GPT-Live and Gemini Live, which plug into the same engine interface.
- **Kokoro:** a neural voice on the server, which would also allow talking over replies on speakers.
- **Approvals and questions by voice:** deliberately excluded from the first release.

## Before an upstream PR

- Restore the translation catalogs' key order, so the diff only adds new keys.
- In `release-desktop.yml`, stage the pinned Smart Turn weights for Windows verification. Until then the Windows job downloads them and checks their hash.
- Write the PR description around the four steps above: defaults, cloud options, what leaves the machine, and measured latency.
