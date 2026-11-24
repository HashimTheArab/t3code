import { runAnswerItems } from "@t3tools/client-runtime/voice-conversation";
import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyFixtureEvents,
  fixtureThread,
  VOICE_ANSWER_FIXTURES,
} from "@t3tools/client-runtime/voice-conversation/test-fixtures";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";

type Projection = ReturnType<typeof applyFixtureEvents>["projection"];

// The replies a settled, folded timeline leaves visible for the run.
function timelineAnswers(projection: Projection, runId: string) {
  const rows = deriveMessagesTimelineRows({
    timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: projection.visibleTurnItems,
      optimisticMessages: [],
      attempts: projection.attempts,
      nodes: projection.nodes,
    }),
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });
  return rows.flatMap((row) =>
    row.kind === "message" && row.message.role === "assistant" && row.message.runId === runId
      ? [row.message.text]
      : [],
  );
}

const voiceAnswers = (projection: Projection, runId: string) =>
  runAnswerItems(projection, RunId.make(runId)).map((item) => item.text);

describe("voice and the web timeline pick the same answers", () => {
  it.each(VOICE_ANSWER_FIXTURES)("$name", ({ events, answers }) => {
    const { projection } = applyFixtureEvents(events);
    for (const { runId, texts } of answers) {
      expect(timelineAnswers(projection, runId)).toEqual(texts);
      expect(voiceAnswers(projection, runId)).toEqual(texts);
    }
  });

  it("keeps a superseded attempt's finished reply", () => {
    const t = fixtureThread();
    const first = t.attempt("run-1", "attempt-1", "running");
    const { projection } = applyFixtureEvents([
      ...t.run("run-1", "running"),
      ...first.events,
      ...t.reply("run-1", "early", "Early answer.", { nodeId: first.rootNodeId }),
      ...t.attempt("run-1", "attempt-1", "superseded").events,
      ...t.tool("run-1", "read", "Read", { ok: true }),
      ...t.reply("run-1", "late", "Final answer."),
      ...t.run("run-1", "completed"),
    ]);
    expect(timelineAnswers(projection, "run-1")).toEqual(["Early answer.", "Final answer."]);
    expect(voiceAnswers(projection, "run-1")).toEqual(["Early answer.", "Final answer."]);
  });
});
