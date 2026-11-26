#!/usr/bin/env node
// An eval script, not server code: it writes result files directly.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { createReplyParser, FRONT_MODEL_PROMPT } from "../../apps/server/src/speech/frontModel.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { caseInput, cases, type VoiceFrontCase } from "./cases.ts";
import { casePasses, grade, inputProblems } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", multiple: true },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
    concurrency: { type: "string", default: "6" },
    baseline: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});
// The runtimes' default front models: Claude Agent SDK and Codex app-server.
const models = values.model ?? ["claude-haiku-5-5", "gpt-6-luna"];
const selected = values.case ? cases.filter((entry) => values.case!.includes(entry.id)) : cases;
const samples = Number(values.samples);
if (selected.length === 0 || !Number.isSafeInteger(samples) || samples < 1) {
  throw new Error("Use [--case <id>]... [--samples <count>] with ids from cases.ts.");
}

if (values["dry-run"]) {
  let failed = 0;
  for (const entry of selected) {
    const input = caseInput(entry);
    const problems = inputProblems(input, FRONT_MODEL_PROMPT, entry.transcript);
    failed += problems.length > 0 ? 1 : 0;
    process.stdout.write(`${entry.id}: ${problems.length === 0 ? "ok" : problems.join("; ")}\n`);
    if (selected.length === 1) process.stdout.write(`\n${input.user}\n`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
if (!values.out) throw new Error("Use --out <directory>, or --dry-run.");
const outDirectory = values.out;

const decodeClaude = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      stop_reason: Schema.NullOr(Schema.String),
      content: Schema.Array(
        Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
      ),
    }),
  ),
);
const decodeResponses = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.String,
      output: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const encodeRow = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeRow = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      case: Schema.String,
      model: Schema.String,
      pass: Schema.optional(Schema.Boolean),
    }),
  ),
);

const proxy = models.some((model) => model.startsWith("gpt-")) ? proxyConfig() : undefined;
const anthropicKey = process.env.ANTHROPIC_API_KEY ?? "";
if (models.some((model) => model.startsWith("claude-")) && anthropicKey === "") {
  throw new Error("Set ANTHROPIC_API_KEY in the repo root .env for Claude models.");
}

const post = Effect.fn("voiceFront.post")(function* (
  url: string,
  headers: Record<string, string>,
  body: unknown,
) {
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.retryTransient({
      retryOn: "errors-and-responses",
      schedule: Schedule.exponential("2 seconds"),
      times: 4,
    }),
  );
  const response = yield* HttpClientRequest.post(url).pipe(
    HttpClientRequest.setHeaders(headers),
    HttpClientRequest.bodyJson(body),
    Effect.flatMap(client.execute),
  );
  const text = yield* response.text;
  if (response.status !== 200)
    return yield* Effect.die(new Error(`Model API ${response.status}: ${text}`));
  return text;
});

/** The reply's text and whether the model ended it normally. */
const complete = Effect.fn("voiceFront.complete")(function* (model: string, user: string) {
  if (model.startsWith("gpt-")) {
    const response = decodeResponses(
      yield* post(`${proxy!.url}/responses`, proxy!.headers, {
        model,
        instructions: FRONT_MODEL_PROMPT,
        input: [{ role: "user", content: user }],
        reasoning: { effort: "low" },
        store: false,
      }),
    );
    const text = response.output
      .filter((item) => item.type === "message")
      .flatMap((item) => (item.content as Array<{ text?: string }>).map((part) => part.text ?? ""))
      .join("");
    return { text, finished: response.status === "completed" };
  }
  const response = decodeClaude(
    yield* post(
      "https://api.anthropic.com/v1/messages",
      { "x-api-key": anthropicKey, "anthropic-version": "2023-06-01" },
      {
        model,
        max_tokens: 2_048,
        output_config: { effort: "low" },
        system: FRONT_MODEL_PROMPT,
        messages: [{ role: "user", content: user }],
      },
    ),
  );
  const text = response.content.flatMap((block) =>
    block.type === "text" ? [block.text ?? ""] : [],
  );
  return { text: text.join(""), finished: response.stop_reason === "end_turn" };
});

const runSample = Effect.fn("voiceFront.sample")(function* (entry: VoiceFrontCase, model: string) {
  const { text, finished } = yield* complete(model, caseInput(entry).user);
  const parser = createReplyParser();
  parser.push(text);
  const reply = parser.end(finished ? "complete" : "incomplete");
  const failures = grade(entry.expect, reply);
  return { text, ...reply, failures, pass: failures.length === 0 };
});

const sampleSafely = (entry: VoiceFrontCase, model: string, sample: number) =>
  runSample(entry, model).pipe(
    Effect.map((result) => ({ case: entry.id, kind: entry.kind, model, sample, ...result })),
    // A run error counts as a failed sample.
    Effect.catchCause((cause) =>
      Effect.succeed({
        case: entry.id,
        kind: entry.kind,
        model,
        sample,
        pass: false,
        error: String(cause),
      }),
    ),
  );

const baseline = values.baseline
  ? NodeFS.readFileSync(values.baseline, "utf8")
      .trim()
      .split("\n")
      .map((line) => decodeRow(line))
  : [];
const verdict = (rows: ReadonlyArray<{ readonly pass?: boolean | undefined }>) =>
  rows.length === 0 ? "-" : `${rows.filter((row) => row.pass === true).length}/${rows.length}`;

const summary = await Effect.runPromise(
  Effect.gen(function* () {
    NodeFS.mkdirSync(outDirectory, { recursive: true });
    const rows = yield* Effect.forEach(
      models.flatMap((model) =>
        selected.flatMap((entry) =>
          Array.from({ length: samples }, (_, n) => ({ model, entry, n })),
        ),
      ),
      ({ model, entry, n }) => sampleSafely(entry, model, n),
      { concurrency: Number(values.concurrency) },
    );
    NodeFS.writeFileSync(
      NodePath.join(outDirectory, "results.ndjson"),
      rows.map((row) => encodeRow(row)).join("\n") + "\n",
    );
    const lines = [
      "| case | kind | " + models.join(" | ") + " |",
      "|---|---|" + models.map(() => "---|").join(""),
    ];
    for (const entry of selected) {
      const cells = models.map((model) => {
        const own = rows.filter((row) => row.model === model && row.case === entry.id);
        const before = baseline.filter((row) => row.model === model && row.case === entry.id);
        const now = `${verdict(own)}${casePasses(own.map((row) => row.pass)) ? "" : " FAIL"}`;
        return values.baseline ? `${verdict(before)} → ${now}` : now;
      });
      lines.push(`| ${entry.id} | ${entry.kind} | ${cells.join(" | ")} |`);
    }
    const report = lines.join("\n") + "\n";
    NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), report);
    return report;
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
process.stdout.write(summary);
