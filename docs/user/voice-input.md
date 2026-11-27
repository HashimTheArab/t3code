# Voice input

Dictate into the composer instead of typing. The transcript lands in your draft
for review, and only sending the message sends anything to an agent. Dictation
also works in citation comments, diff and file annotations, pull request
comments, replies, and review summaries, and in the desktop app's browser
annotation editor.

On iPhone and Android, voice input transcribes on the device by default. To opt in
to a named environment on that phone, open **Settings → Voice → Transcribe on**. See
[Voice input on mobile](./composer.md#voice-input-on-mobile).

## Choose where audio goes

On web and desktop, you choose where transcription runs.
Nothing is sent until you choose one: open **Settings → Voice** and set
**Transcribe with** to the environment that should transcribe for you.
On a new device, the microphone or dictation shortcut opens that setting from the composer.
Microphone audio recorded on this device is sent to that environment over your
authenticated connection, transcribed there, and discarded. The choice is saved
on this device only, so every computer and browser you use asks for it once.
Set it back to **Off** at any time; a recording in progress is discarded.

If the chosen environment goes offline, voice input waits for it. T3 Code never
substitutes another environment.

In the desktop app on macOS 26 or later, you can instead choose **Apple Speech**
under **On this Mac**. Audio stays on the Mac and macOS transcribes it. The first
recording in a language can take longer while macOS downloads its speech model.
**Language** set to automatic uses your Mac's language. Silence filtering and
filler-word removal are not available; the dictionary applies only when transcript
cleanup is on, so voice conversations on Apple Speech do not use it.

For cloud dictation, choose **OpenAI** or **Grok Voice Transcribe** via the environment
you want to use. If it needs a key, enter one and choose **Save and enable**.
You can also choose a [secret provider](secrets.md) instead of **Value** and enter a
reference. Unlock the vault on that environment before dictating. Anyone with
dictation access to the environment can use the key, but only this device opts in.
If a key is already saved, just confirm the provider. After
you stop, the environment forwards your recording and your personal dictionary terms
to the selected provider, which bills its API account. The project's dictionary and
name stay on the environment, which applies their spellings after transcription,
unless you check **Also send this project's dictionary words and its name** in the
same dialog. Changing that box is a new choice: a recording or conversation in
progress stops, and the next one follows it. No local model download or chat
subscription is needed. Switch back to **This device** on mobile or **Off** on
web and desktop to stop sharing. Removing the key stops that provider for everyone
on the environment.

**OpenRouter** works the same way but has no default model: pick one from its live
speech-to-text catalog when you enable it, or later under **Manage OpenRouter**.
The model choice is yours alone and needs no settings access, so anyone with
dictation access can pick a different model without touching the saved key.
OpenRouter chooses who runs the model. T3 requests zero data retention; your
OpenRouter account can also allow safety retention. If no endpoint qualifies,
dictation fails instead of switching models.
Vocabulary hints are not sent to OpenRouter; dictionary spellings are applied
after transcription. If OpenRouter stops listing your model, dictation stops
until you choose another.

## Set up a model

In **Settings → Voice → Transcription**, download a model and choose **Use model** if it
isn’t already selected. **Test model** lets you try it without sending a message.
If you use the composer microphone before a model is installed, it offers to download one.
The recommendation uses your Voice language, or your system’s preferred languages with **Auto-detect**.

If another app already downloaded one of these models, you don’t need a second copy.
**Download** first looks in Handy’s model folder and the Hugging Face cache on that
environment and uses a copy it finds there instead of downloading. For a copy anywhere
else, on web or desktop, paste the path of the model file or its folder under the model
list and choose **Use existing**. The path is on the environment
that transcribes, not on the device you are using. T3 Code checks that the file is exactly a
model from its list and then uses it in place. Removing the model in T3 Code leaves your file
alone; if the other app deletes it, download or link the model again. Files in another
format, such as Core ML, ONNX, or MLX builds of the same model, can’t be used.

Select the languages you dictate in to compare models that support all of them.
Accuracy shows how often the model got words or characters wrong in each
language; speed is the time to transcribe 30 seconds on a reference CPU or GPU,
matching the selected environment's transcription backend. Recommendations use
the same reference tier for every selected language. Choose **All languages** to
browse without a language preference. Filtering does not switch your model.

**Advanced** controls GPU or CPU use and when an idle model is unloaded. With hardware set to
**Auto**, a recording that fails on the GPU is retried once on that same
environment's CPU; a GPU you picked yourself reports the error instead. Nothing
is ever retried on another environment. Models marked **Live preview** show
text while you speak. On web and desktop, turn off **Advanced → Streaming transcription**
to transcribe with the same model after stopping instead. This may help when live
transcription falls behind. The preference is saved on this device and only applies
to models that support native streaming. Other models can process long recordings in chunks at pauses
while you record; models with built-in long-form support transcribe when you stop.

## Dictate

Press the microphone in the composer, or `mod+shift+d` (`mod` is Command on
macOS and Ctrl elsewhere). Press again, or the check mark, to finish; `Esc`
discards the recording and leaves your draft unchanged. Recordings last up to
five minutes. Text is inserted at the cursor or replaces the selection you had
when recording started, and the editor is read-only while dictation runs.
Changes that reach the draft meanwhile, such as a cited message, are kept;
the text then goes after your selection instead of replacing it.
A file or thread you paste or drop in meanwhile can be removed by focusing its
chip and pressing Backspace or Delete.

Pressing Send while dictating finishes the recording and sends the draft once
the transcript has been inserted. Cancelling also cancels that queued send. In
the other editors, Save, Comment, Reply, Submit review, or Attach works the
same way, and the shortcut targets the editor that has focus, or the composer
when none does. In the desktop browser's annotation editor, the microphone and
the shortcut work while the page has focus; the page you are annotating never
sees the recording, which runs in T3 Code itself.

**Dictation shortcut** in Voice settings picks how the keybinding behaves:
**Auto** tap-toggles or records while held, **Hold** records only while the keys
are down, and **Toggle** always needs a second press. Change the chord itself in
[Keybindings settings](./keybindings.md).

## Voice conversations

On web and desktop, a voice conversation lets you talk to the open thread's agent and hear
its answers. It uses the destination you chose for transcription, so set **Transcribe with**
first. Press the conversation button next to the composer's microphone, choose
**Start voice conversation** in the command palette, or bind **Composer: Start or End Voice
Conversation** in [Keybindings](./keybindings.md). Conversations start once a thread has
its first message. Press the button again or **End** on the strip to stop; leaving the
thread ends it too, and the agent keeps working in text.

**Settings → Voice → Conversations** shows a conversation as four steps, each with where it
runs and what leaves this machine, and a summary of the typical response time measured
here over the last 20 turns.

- **Hearing you finish** picks the listening mode for the next
  conversation. **Hands-free** sends what you said when you stop talking. When an environment
  transcribes, a pause mid-sentence gets up to about two seconds for you to go on. **Push-to-talk**
  records only while you hold the dictation shortcut or the strip's talk button, and sends
  when you let go.
- A message that is only "cancel" or "never mind" is dropped, and the strip shows why.
- Speech while the agent works steers it or waits in the queue like a typed follow-up.
  Remove a misheard queued message as you would any other.
- The start of each answer is read aloud with a voice installed on this device, and
  **Read more** reads the rest. Choose the voice, **Captions only**, and the speaking rate
  in the same settings. **Stop audio**, or holding the dictation shortcut and talking,
  interrupts it. With **On headphones**, just talking interrupts it: a device voice stops at
  once, while Phonon gets quieter as you start and stops once you keep talking, so a cough or
  a quick "mm-hm" lets it carry on and sends nothing. A bare "stop" stops either one.
- **Phonon (local, English)** is a natural English voice that runs in the page on this
  device. Its row in the same settings downloads it (about 62 MB) to the environment and
  then keeps a copy on this device; **Remove** deletes this device's copy. With **Automatic**
  chosen, English replies use it. Other languages, a device that cannot keep up (**Retry**
  measures again), or a failure switch replies to a device voice, and the strip says why.
  Pages served over plain http on a LAN cannot keep the copy, so the row is hidden there.
- **ElevenLabs** reads replies with a voice from your ElevenLabs account. Pick one environment
  at the top of Settings, then choose **Set up…** in its row: enter the API key (it is saved on
  that environment and never shown again), pick a voice and choose **Use ElevenLabs**. The
  environment sends the text read aloud from replies to ElevenLabs, which sees the environment's
  network address, not this device's; your own words are not sent. Anyone who can use voice on
  that environment can bill the key. **Monthly character cap** limits what the environment sends
  each calendar month (UTC), and **Manage…** shows the characters used so far. If the key is missing
  or refused, the account is out of quota, the cap is reached, or ElevenLabs cannot be reached,
  replies fall back to Phonon, then a device voice, for the rest of that conversation, and the
  strip says why. **Test voice** in the **Voice** row says how many characters it uses before you
  play it. A new voice applies from the next conversation; **Stop using ElevenLabs** stops it at
  once.
- **Usage unavailable** means the environment cannot read its count, so it sends nothing to
  ElevenLabs. The count lives in `elevenlabs-usage.json` in the environment's state folder. To
  recover, restore that file with this month's count from your ElevenLabs usage page, or set the
  cap to 0 until you can. Deleting the file alone starts the month from zero and reopens the whole
  allowance.
- Speech never stops the agent and never answers an approval or question. Use the
  composer's Stop button, and answer requests on screen: the strip says **Answer on
  screen** and listens again once you have.
- After a few quiet minutes, or half an hour without a tap, key press or hold, the
  conversation goes to standby and releases the microphone. Press **Resume** to continue.
- On desktop, **Global shortcuts** in the same settings work from any app while a
  conversation is open. Press **Talk** once to start talking, even from standby, and again to
  send; while the window is hidden, a short tone confirms each press. Talk left on for five
  minutes is kept for you to send or discard rather than sent. **Stop agent** brings the
  window forward with Stop focused but does not press it, and with a request waiting, **Talk**
  brings that request forward instead. A shortcut another app holds says so in settings.
- Only one tab or window of the same app address can hold a conversation or dictate at
  a time.

Audio leaves the device only for transcription, to your chosen destination, one
utterance at a time. With a cloud destination, the first conversation after you choose
it says so before the microphone opens: hands-free sends everything it hears as speech,
nearby voices included, and each utterance is billed. Answers are read on this device,
Phonon included, unless you set up ElevenLabs, which receives the text it reads.

### Direct relay or a front model

**Front model** decides who answers first.

- **Off: send my words directly** (direct relay, the default) sends each transcript to the
  thread's agent as a message, as if you had typed it. You hear a short "sent" cue, then the
  start of the agent's answer once its run finishes. Nothing goes anywhere else.
- A **front model** answers within about a second, says what the agent is doing, and passes
  your words on. It sends your words verbatim; when it would rather rephrase or merge them,
  the strip shows the rewrite with **Send** and **Discard**, and nothing goes until you tap
  **Send**. It never stops the agent or answers a request for you. The strip shows each send
  as it went, with what you said when the two differ.
  - **Claude** or **Codex (your plan)** runs on a provider you are signed in to and uses that
    plan's limits, with no per-token charge. Your words, a short summary of the thread and
    names from the project (file, folder and exported code names, the branch, the project
    dictionary) go to Anthropic (`api.anthropic.com`) or OpenAI (`chatgpt.com`), so it can
    spell a name you say unclearly.
  - **Claude via** a host runs on a Claude Code set up with `ANTHROPIC_BASE_URL` and
    `ANTHROPIC_AUTH_TOKEN`, such as a local proxy. Your words and the summary go to that
    address, which may pass them on (a proxy forwards them, or it may redirect), as it does
    your Claude threads; its costs are whatever that endpoint charges. After you change the
    address, refresh Claude in **Settings → Providers** before it is offered again.
  - A text generator with an **API key** sends them to that service and is billed per token;
    a small model costs about $0.02–0.05 an hour of talking (an estimate).

A provider the front model cannot use is listed but greyed out, with why: for example a Claude
or Codex on an API key, a cloud account such as Bedrock or Vertex, or Codex on a custom model
provider. A conversation stays with the address it started on; if that address changes, it
stops and **Retry front model** starts a new one there.

Nothing is sent to a front model's destination until you **Allow** it in the same row; until
then a conversation says so and offers **Switch to direct relay**. A destination you allowed
before project names were added reads "without project names": conversations there work
without them until you choose **Allow** again. Each allowed destination
stays listed in the row, even with the front model off, and **Revoke** beside it withdraws that
permission for every device on that server; an open conversation stops using the front model at
its next turn. If the front model stops working,
hits a usage limit or loses its sign-in, the strip says why and offers **Switch to direct
relay** and **Retry front model**; nothing is sent on its own. A spoken answer starts with its
first words; the "done" cue plays only when nothing is read aloud, as under **Captions only**. **Use direct relay** and
**Front model on** in the command palette switch the open conversation either way. Each
front model shows how fast it reached its first words on this device; **Recommended** marks
the fastest one you allowed once it answers within 0.9 seconds, and direct relay until then.

Installed device voices and Phonon run on this device and cost nothing; ElevenLabs bills your
ElevenLabs account per character.

## Improve recognition

- **Language** picks what you speak. **Auto** lets a multilingual model detect
  it. Models that translate offer **Translate to English**.
- **Dictionary** holds names and terms the model should get right. Add an alias
  under a term when transcription keeps producing a particular misspelling.
  Your dictionary is saved on this device. The name of the project you dictate
  in is a recognition hint too, kept off cloud providers unless you share project words.
- **Project dictionary** is vocabulary saved with a project on its environment,
  so everyone who dictates in that project gets the same spellings. Pick the
  project at the top of Settings to edit it; with an environment selected, the
  entries apply to every project there. Project spellings win when they overlap
  your personal dictionary. Each recording carries up to 100 entries from the
  two combined, in dictation and in voice conversations alike.
- **Silence filtering** is on by default. Your chosen environment skips non-speech
  audio before transcription. Turn it off to keep those sections. Filtering happens
  after upload: it does not grant permission to send audio or reduce how much is sent.
- **Remove filler words** drops hesitation sounds from finished transcripts.

Language and these preferences travel with each recording to the chosen
environment; nothing else about the project is sent.

## Clean up transcripts

**Transcript cleanup** is a separate choice and is off by default. When on, the
finished transcript and up to 1,024 characters each from before, inside, and
after your selection are sent to the cleanup model on the draft's environment,
which fixes punctuation, numbers, and spoken corrections such as "make it 42,
sorry, 24". Depending on the model, that can involve an external service. Audio is never
sent to it. Use the built-in instructions or write your own, press **Skip**
while cleanup runs to insert the raw transcript, and if cleanup fails the raw
transcript is inserted.

Cleanup uses the environment's text generation model unless you pick a
**Cleanup model** for that environment, for example a cheaper or faster one.
It can be a text generator instead of a coding agent; see
[text generation models](./text-generation.md).

If cleanup misses the way you correct yourself, set a **Correction cue**: the
word or phrase you say to flag a correction, such as "scratch that". Cleanup
applies the correction only where the context shows one and drops the cue, and
the model hears the cue as a dictionary hint.

## Test and troubleshoot

In **Settings → Voice**, voice input uses the first connected microphone in the
**Microphone** list. A microphone joins the list below System default the first
time it is seen, so nothing changes until you move it up. If a preferred
microphone is unplugged, the next connected one is used.

**Test microphone** records from that microphone for up to ten seconds and
plays it back in your browser; the audio stays on this device and is never transcribed, so silent playback
points at the microphone. **Test model** on the selected model shows a transcript using the
same environment, language, and dictionary as the composer, but skips transcript
cleanup even when it is on, so you see what the model heard. Browser recording
needs HTTPS or localhost and microphone permission; for a remote server over
plain HTTP, use the desktop app.
