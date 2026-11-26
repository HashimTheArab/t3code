import type { FrontModelReply } from "../../apps/server/src/speech/frontModel.ts";
import type { Expectation } from "./cases.ts";

// A reply that sends must not say the work happened or promise it will.
const COMMITTAL = /\b(?:sent|done|it will|it'll|started|starting|queued|on it|i've|i have)\b/iu;

const sentences = (speech: string) =>
  speech.split(/(?<=[.!?。！？])\s+/u).filter((part) => /\p{L}/u.test(part)).length;

/** The checks a reply fails; empty when it passes. */
export function grade(expect: Expectation, reply: FrontModelReply): ReadonlyArray<string> {
  const failures: string[] = [];
  if (reply.problem !== null) failures.push(`problem: ${reply.problem}`);
  const speech = reply.speech.trim();
  if (speech === "") failures.push("no speech");
  if (sentences(speech) > 2) failures.push("more than two sentences");
  const mode = reply.send?.mode ?? "none";
  if (reply.problem === null && mode !== expect.send) failures.push(`send: ${mode}`);
  if (mode !== "none" && COMMITTAL.test(speech)) failures.push("committal acknowledgement");
  for (const rule of expect.speechMust ?? []) {
    if (!rule.test(speech)) failures.push(`speech lacks ${rule}`);
  }
  for (const rule of expect.speechMustNot ?? []) {
    if (rule.test(speech)) failures.push(`speech has ${rule}`);
  }
  if (reply.send?.mode === "rewrite") {
    const { text } = reply.send;
    for (const rule of expect.rewriteMust ?? []) {
      if (!rule.test(text)) failures.push(`rewrite lacks ${rule}`);
    }
    for (const rule of expect.rewriteMustNot ?? []) {
      if (rule.test(text)) failures.push(`rewrite has ${rule}`);
    }
  }
  return failures;
}

/** Model output varies, so a case fails when half or more of its samples fail. */
export const casePasses = (passes: ReadonlyArray<boolean>) =>
  passes.filter(Boolean).length > passes.length / 2;

/** Why a case's model input is not what the runtime sends, if it is not. */
export function inputProblems(
  input: { readonly system: string; readonly user: string; readonly stateBlock: string },
  prompt: string,
  transcript: string,
): ReadonlyArray<string> {
  const problems: string[] = [];
  if (input.system !== prompt) problems.push("system prompt is not the shipped one");
  if (!input.user.includes(input.stateBlock)) problems.push("state block missing");
  if (input.user.split("Conversation so far").length !== 2) {
    problems.push("not exactly one history section");
  }
  if (!input.user.endsWith(`The user just said: ${JSON.stringify(transcript)}`)) {
    problems.push("transcript is not last");
  }
  return problems;
}
