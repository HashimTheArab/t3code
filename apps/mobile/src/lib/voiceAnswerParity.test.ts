import { runAnswerItems } from "@t3tools/client-runtime/voice-conversation";
import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyFixtureEvents,
  VOICE_ANSWER_FIXTURES,
} from "@t3tools/client-runtime/voice-conversation/test-fixtures";
import { buildThreadFeed, deriveThreadFeedPresentation } from "./threadActivity";

type Projection = ReturnType<typeof applyFixtureEvents>["projection"];

// The replies a settled, folded feed leaves visible for the run.
function feedAnswers(projection: Projection, runId: string) {
  const feed = buildThreadFeed(projection.visibleTurnItems, {
    attempts: projection.attempts,
    nodes: projection.nodes,
  });
  return deriveThreadFeedPresentation(feed, null, new Set()).flatMap((entry) =>
    entry.type === "message" && entry.message.role === "assistant" && entry.message.runId === runId
      ? [entry.message.text]
      : [],
  );
}

describe("voice and the mobile feed pick the same answers", () => {
  it.each(VOICE_ANSWER_FIXTURES)("$name", ({ events, answers }) => {
    const { projection } = applyFixtureEvents(events);
    for (const { runId, texts } of answers) {
      expect(feedAnswers(projection, runId)).toEqual(texts);
      expect(runAnswerItems(projection, RunId.make(runId)).map((item) => item.text)).toEqual(texts);
    }
  });
});
