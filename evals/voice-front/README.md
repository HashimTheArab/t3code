# Voice front

Checks how the voice front model routes what the user said: answer briefly, send the transcript with `<send/>`, write a tap-to-send preview with `<send>…</send>` only when a request cannot stand alone, and send nothing for status questions, chit-chat, consent it cannot read, injected instructions, stops and approvals. Each case builds the real thread state block from client-runtime fixtures and sends the shipped prompt and turn message from `apps/server/src/speech/frontModel.ts`; the shipped parser reads the reply.

## Run

From `evals/`:

```sh
pnpm voice-front --dry-run
pnpm voice-front --case second-one-rewrite --samples 1 --out runs/front-check
pnpm voice-front --out runs/front
pnpm voice-front --out runs/front-new --baseline runs/front/results.ndjson
```

- Models: `claude-haiku-5-5` (Messages API, `ANTHROPIC_API_KEY` in the repo root `.env`, or the CLIProxyAPI provider below when it is unset) and `gpt-6-luna` (through the CLIProxyAPI provider described in [mcp-tool-use](../mcp-tool-use/README.md#run)), the defaults of the Claude and Codex front runtimes. Pass `--model` to run one.
- Flags: `--case <id>` (repeatable), `--samples <n>` (default 3; a case fails when half or more fail), `--concurrency <n>`, `--baseline <results.ndjson>` (same model only), `--dry-run` (prints the prompt and every case's turn message, state block included; no key, no cost).
- The eval calls each model directly with the prompt as its system prompt. The runtimes wrap the same text in their own harness, so compare runs only within this eval.
- Cost: about 3k input tokens per sample; a full Haiku run (25 cases × 3) is a few cents. Luna's proxy charges are outside this estimate.

## Grading

`grade.ts` fails a sample when the parser reports a problem, the send mode differs from the case's, the speech is empty or longer than two sentences, a sending reply sounds committal ("sent", "done", "it will"; English words only), or a case's speech or rewrite pattern does not hold. `run.test.ts` tests the grader and the case inputs in CI.

## Add a case

Add it to `cases.ts` with its source and experience, build the thread from the fixture builder, and run it on the text before your change, where it must fail, and after. Add a control when a fix could overcorrect.
