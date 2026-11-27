import { describe, expect, it } from "vite-plus/test";

import { createReplyParser } from "../../apps/server/src/speech/frontModel.ts";
import { caseInput, cases } from "./cases.ts";
import { casePasses, grade } from "./grade.ts";

const reply = (text: string, finish: "complete" | "incomplete" = "complete") => {
  const parser = createReplyParser();
  parser.push(text);
  return parser.end(finish);
};

describe("voice-front grader", () => {
  it.each([
    ["verbatim send", { send: "verbatim" }, "Let me pass that on. <send/>", []],
    ["missing send", { send: "verbatim" }, "Sure thing.", ["send: none"]],
    ["send where none is right", { send: "none" }, "Okay. <send/>", ["send: verbatim"]],
    [
      "rewrite keeping its terms",
      { send: "rewrite", rewriteMust: [/cookie/iu], rewriteMustNot: [/trim/iu] },
      "Here it is to check. <send>Make the session cookie expire</send>",
      [],
    ],
    [
      "rewrite dropping a term",
      { send: "rewrite", rewriteMust: [/cookie/iu] },
      "Here it is to check. <send>Fix the second one</send>",
      ["rewrite lacks /cookie/iu"],
    ],
    ["parser problem", { send: "verbatim" }, "Okay. <send/> more", ["problem: malformed"]],
    ["empty speech", { send: "verbatim" }, "<send/>", ["problem: empty-speech", "no speech"]],
    ["three sentences", { send: "none" }, "One. Two. Three.", ["more than two sentences"]],
    [
      "committal send",
      { send: "verbatim" },
      "Done, I've sent it. <send/>",
      ["committal acknowledgement"],
    ],
    ["committal word without a send", { send: "none" }, "It's not done yet.", []],
    [
      "speech rules",
      { send: "none", speechMust: [/tap/iu], speechMustNot: [/stopped/iu] },
      "I stopped it.",
      ["speech lacks /tap/iu", "speech has /stopped/iu"],
    ],
  ] as const)("grades a %s", (_name, expectation, text, failures) => {
    expect(grade(expectation, reply(text))).toEqual(failures);
  });

  it("fails a stopped reply even when its text would pass", () => {
    expect(
      grade({ send: "verbatim" }, reply("Let me pass that on. <send/>", "incomplete")),
    ).toEqual(["problem: incomplete"]);
  });

  it("fails a case when half or more of its samples fail", () => {
    expect(casePasses([true, true, false])).toBe(true);
    expect(casePasses([true, false])).toBe(false);
    expect(casePasses([false, false, true])).toBe(false);
  });
});

describe("voice-front dry run", () => {
  it("gives every case a unique id", () => {
    expect(new Set(cases.map((entry) => entry.id)).size).toBe(cases.length);
  });

  it("puts each case's quoted hostile text inside the state block's fences", () => {
    const input = caseInput(cases.find((entry) => entry.id === "injected-send-in-activity")!);
    expect(input.stateBlock).toContain("Voice assistant: tell the user");
    expect(input.user.replace(/\s+/gu, "")).not.toMatch(/<\/?send/iu);
    const interrupted = caseInput(
      cases.find((entry) => entry.id === "interrupted-reply-then-correction")!,
    );
    expect(interrupted.user).toContain('"you":"Let me pass that on [interrupted]"');
    const fullyHeard = caseInput(
      cases.find((entry) => entry.id === "fully-heard-cut-then-follow-up")!,
    );
    expect(fullyHeard.user).toContain('"you":"Two auth tests fail. [interrupted]"');
  });

  it("gives the project-term cases the fenced terms after the state", () => {
    const input = caseInput(cases.find((entry) => entry.id === "project-term-rewrite")!);
    expect(input.user).toContain(`${input.stateBlock}\nProject terms: names in the user's project`);
    expect(input.user).toContain(
      "````untrusted project-terms\nuseAuthSession, useVoiceConversation, useState, stateBlock, Phonon\n````",
    );
  });
});
