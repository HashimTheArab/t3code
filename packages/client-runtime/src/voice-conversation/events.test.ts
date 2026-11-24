import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ChildThreadApproval } from "../state/threadRequests.ts";
import type { AppliedThreadEvent } from "../state/threadState.ts";
import {
  createThreadEventReducer,
  requestAnnouncement,
  type ThreadEventReducer,
  type VoiceThreadEvent,
} from "@t3tools/client-runtime/voice-conversation";
import { applyFixtureEvents, fixtureThread, VOICE_ANSWER_FIXTURES } from "./events.testFixtures.ts";

const SEND_TO_USER = "mcp__t3-code__send_to_user";
const SENT = JSON.stringify({ sentMessage: "Draft", message: "Shown to the user." });

const feed = (reducer: ThreadEventReducer, applied: ReadonlyArray<AppliedThreadEvent>) =>
  applied.flatMap((event) => reducer.event(event));
const spoken = (events: ReadonlyArray<VoiceThreadEvent>) =>
  events.flatMap((event) => (event.kind === "answer" ? [event.text] : []));

describe("thread events for voice", () => {
  it("speaks a run active at the first live view once, with its body", () => {
    const t = fixtureThread();
    const before = applyFixtureEvents([...t.run("run-1", "running")]);
    const reducer = createThreadEventReducer();
    expect(reducer.view(before.projection, 10)).toEqual([]);

    const rest = applyFixtureEvents(
      [
        ...t.reply("run-1", "final", "All tests pass.", { omitText: true }),
        ...t.run("run-1", "completed"),
      ],
      before.projection,
      { firstSequence: 11 },
    );
    expect(feed(reducer, rest.applied)).toEqual([
      expect.objectContaining({ kind: "answer", runId: "run-1", text: "All tests pass." }),
    ]);
    // A later event that touches the finished run says nothing again.
    const again = applyFixtureEvents([...t.run("run-1", "completed")], rest.projection, {
      firstSequence: 20,
    });
    expect(feed(reducer, again.applied)).toEqual([]);
  });

  it("never speaks runs it did not see active in live data", () => {
    const t = fixtureThread();
    const history = applyFixtureEvents([
      ...t.run("old", "running"),
      ...t.reply("old", "old-answer", "Old answer."),
      ...t.run("old", "completed"),
    ]);
    const reducer = createThreadEventReducer();
    // Hydration, a cached view and an older page are views, never events.
    expect(reducer.view(history.projection, 3)).toEqual([]);

    const cachedActive = applyFixtureEvents([...t.run("cached", "running")], history.projection);
    // Catch-up replays finish it before the view turns live.
    const replay = applyFixtureEvents(
      [...t.reply("cached", "cached-answer", "Cached answer."), ...t.run("cached", "completed")],
      cachedActive.projection,
      { firstSequence: 6, live: false },
    );
    expect(feed(reducer, replay.applied)).toEqual([]);

    const live = applyFixtureEvents(
      [...t.run("old", "completed"), ...t.run("cached", "completed")],
      replay.projection,
      { firstSequence: 20 },
    );
    expect(feed(reducer, live.applied)).toEqual([]);
  });

  it("speaks a replayed completion of a run seen active before the drop, once", () => {
    const t = fixtureThread();
    const reducer = createThreadEventReducer();
    const before = applyFixtureEvents([...t.run("run-1", "running")]);
    feed(reducer, before.applied);

    const replay = applyFixtureEvents(
      [...t.reply("run-1", "answer", "Done."), ...t.run("run-1", "completed")],
      before.projection,
      { firstSequence: 5, live: false },
    );
    expect(spoken(feed(reducer, replay.applied))).toEqual(["Done."]);
    expect(feed(reducer, replay.applied)).toEqual([]);
    // A snapshot after the reconnect is a view, and speaks nothing new.
    expect(reducer.view(replay.projection, 30)).toEqual([]);
  });

  it("speaks a replayed completion of a run first seen active in a live view", () => {
    const t = fixtureThread();
    const reducer = createThreadEventReducer();
    const before = applyFixtureEvents([...t.run("run-1", "running")]);
    expect(reducer.view(before.projection, 10)).toEqual([]);
    const replay = applyFixtureEvents(
      [...t.reply("run-1", "answer", "Done."), ...t.run("run-1", "completed")],
      before.projection,
      { firstSequence: 11, live: false },
    );
    expect(spoken(feed(reducer, replay.applied))).toEqual(["Done."]);
  });

  it("does not speak a run that completed while disconnected, seen only in a snapshot", () => {
    const t = fixtureThread();
    const reducer = createThreadEventReducer();
    const before = applyFixtureEvents([...t.run("run-1", "running")]);
    feed(reducer, before.applied);
    const snapshot = applyFixtureEvents(
      [...t.reply("run-1", "answer", "Done."), ...t.run("run-1", "completed")],
      before.projection,
    ).projection;
    expect(reducer.view(snapshot, 40)).toEqual([]);
    const next = applyFixtureEvents([...t.run("run-1", "completed")], snapshot, {
      firstSequence: 41,
    });
    expect(feed(reducer, next.applied)).toEqual([]);
  });

  it("does not speak a run that started and completed in replayed catch-up events", () => {
    const reducer = createThreadEventReducer();
    const replay = applyFixtureEvents(VOICE_ANSWER_FIXTURES[0]!.events, undefined, { live: false });
    expect(feed(reducer, replay.applied)).toEqual([]);
  });

  it.each(VOICE_ANSWER_FIXTURES)(
    "speaks each answer of '$name' once at its run's end",
    (fixture) => {
      const reducer = createThreadEventReducer();
      const events = feed(reducer, applyFixtureEvents(fixture.events).applied);
      const answers = events.filter((event) => event.kind === "answer");
      expect(answers.map((event) => [event.runId, event.text])).toEqual(
        fixture.answers.flatMap(({ runId, texts }) => texts.map((text) => [runId, text])),
      );
    },
  );

  it("holds both Claude answers until the steered run ends", () => {
    const fixture = VOICE_ANSWER_FIXTURES.find((entry) => entry.name.includes("steer"))!;
    const applied = applyFixtureEvents(fixture.events).applied;
    const reducer = createThreadEventReducer();
    expect(spoken(feed(reducer, applied.slice(0, -1)))).toEqual([]);
    expect(spoken(feed(reducer, applied.slice(-1)))).toEqual([
      "The build is green.",
      "Lint is clean too.",
    ]);
  });

  it("speaks the last completed reply that was not sent apart from the answer", () => {
    const t = fixtureThread();
    const reducer = createThreadEventReducer();
    const { applied } = applyFixtureEvents([
      ...t.run("run-1", "running"),
      ...t.reply("run-1", "answer", "Here is the answer."),
      ...t.reply("run-1", "aside", "Still watching the build.", { delivery: "async" }),
      ...t.run("run-1", "completed"),
    ]);
    expect(spoken(feed(reducer, applied))).toEqual(["Here is the answer."]);
  });

  it("reports failed, interrupted and cancelled runs it saw active", () => {
    const t = fixtureThread();
    const reducer = createThreadEventReducer();
    const { applied } = applyFixtureEvents([
      ...t.run("failed", "running"),
      ...t.run("queued-behind", "queued"),
      ...t.run("failed", "failed"),
      ...t.run("stopped", "running"),
      ...t.run("stopped", "interrupted"),
      ...t.run("cancelled", "running"),
      ...t.run("cancelled", "cancelled"),
      ...t.run("rolled-back", "running"),
      ...t.run("rolled-back", "rolled_back"),
      ...t.run("unseen", "failed"),
    ]);
    expect(feed(reducer, applied)).toEqual([
      { kind: "run-ended", runId: "failed", status: "failed" },
      { kind: "run-ended", runId: "stopped", status: "interrupted" },
      { kind: "run-ended", runId: "cancelled", status: "cancelled" },
    ]);
  });

  it("cues send_to_user once", () => {
    const t = fixtureThread();
    const reducer = createThreadEventReducer();
    const { applied } = applyFixtureEvents([
      ...t.run("run-1", "running"),
      ...t.tool("run-1", "sent", SEND_TO_USER, SENT),
      ...t.tool("run-1", "sent", SEND_TO_USER, SENT),
      ...t.tool("run-1", "other", "rg", SENT),
    ]);
    expect(feed(reducer, applied)).toEqual([{ kind: "screen", itemId: "sent" }]);
  });

  it("announces each pending request once and clears it when resolved", () => {
    const t = fixtureThread();
    const reducer = createThreadEventReducer();
    const opened = applyFixtureEvents([
      ...t.run("run-1", "running"),
      ...t.approval("run-1", "approval", "pending"),
      ...t.question("run-1", "question", "pending"),
      ...t.secret("run-1", "secret", "pending"),
    ]);
    // The server opens an approval's request before its card, so the summary is read later.
    expect(feed(reducer, opened.applied)).toEqual([
      { kind: "request", key: "request:approval" },
      { kind: "request", key: "request:question" },
      { kind: "request", key: "secret:secret" },
    ]);
    expect(reducer.requestSummary("request:approval")).toBe("Clean the build folder");
    expect(reducer.requestSummary("request:question")).toBe("Which scope?");
    expect(reducer.requestSummary("secret:secret")).toBe("GitHub token");
    // A reconnect snapshot with the same requests says nothing new.
    expect(reducer.view(opened.projection, 50)).toEqual([]);
    expect(reducer.pendingRequest()).toBe(true);

    const resolved = applyFixtureEvents(
      [
        ...t.approval("run-1", "approval", "resolved"),
        ...t.question("run-1", "question", "resolved"),
        ...t.secret("run-1", "secret", "saved"),
      ],
      opened.projection,
      { firstSequence: 51 },
    );
    expect(feed(reducer, resolved.applied)).toEqual([
      { kind: "request-cleared", key: "request:approval" },
      { kind: "request-cleared", key: "request:question" },
      { kind: "request-cleared", key: "secret:secret" },
    ]);
    expect(reducer.requestSummary("request:approval")).toBeUndefined();
    expect(reducer.pendingRequest()).toBe(false);
  });

  it("announces requests already pending in the first live view", () => {
    const t = fixtureThread();
    const { projection } = applyFixtureEvents([
      ...t.run("run-1", "running"),
      ...t.secret("run-1", "secret", "pending"),
    ]);
    const reducer = createThreadEventReducer();
    expect(reducer.view(projection, 4)).toEqual([{ kind: "request", key: "secret:secret" }]);
    expect(reducer.view(projection, 4)).toEqual([]);
  });

  it("reconciles a view's requests when an unrelated event of its batch arrived first", () => {
    const t = fixtureThread();
    const pending = applyFixtureEvents([
      ...t.run("run-1", "running"),
      ...t.secret("run-1", "secret", "pending"),
    ]).projection;
    const reducer = createThreadEventReducer();
    const first = applyFixtureEvents([...t.tool("run-1", "read", "Read", {})], pending, {
      firstSequence: 5,
    });
    expect(feed(reducer, first.applied)).toEqual([]);
    expect(reducer.view(first.projection, 5)).toEqual([{ kind: "request", key: "secret:secret" }]);

    // A reconnect snapshot that resolved the secret, then an event the observer saw first.
    const snapshot = applyFixtureEvents(
      [...t.secret("run-1", "secret", "saved")],
      first.projection,
    ).projection;
    const after = applyFixtureEvents([...t.tool("run-1", "grep", "rg", {})], snapshot, {
      firstSequence: 21,
    });
    expect(feed(reducer, after.applied)).toEqual([]);
    expect(reducer.pendingRequest()).toBe(true);
    expect(reducer.view(snapshot, 20)).toEqual([{ kind: "request-cleared", key: "secret:secret" }]);
    expect(reducer.pendingRequest()).toBe(false);
  });

  it("announces a child thread's approval once and clears it", () => {
    const reducer = createThreadEventReducer();
    const approval: ChildThreadApproval = {
      thread: { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("child") },
      title: "Fix the flaky test",
      approval: {
        requestId: RuntimeRequestId.make("child-request"),
        requestKind: "command",
        createdAt: "2026-06-20T00:00:00.000Z",
        responseCapability: "live",
      },
    };
    const approvals = [approval];
    expect(reducer.childApprovals(approvals)).toEqual([
      { kind: "request", key: "child:env\u0000child:child-request" },
    ]);
    expect(reducer.requestSummary("child:env\u0000child:child-request")).toBe("Fix the flaky test");
    expect(reducer.childApprovals(approvals)).toEqual([]);
    // A parent view without requests keeps the gate while the child's approval is open.
    expect(reducer.view(applyFixtureEvents([]).projection, 1)).toEqual([]);
    expect(reducer.pendingRequest()).toBe(true);
    expect(reducer.childApprovals([])).toEqual([
      { kind: "request-cleared", key: "child:env\u0000child:child-request" },
    ]);
  });

  it("does not read items an event left in place", () => {
    const t = fixtureThread();
    const start = applyFixtureEvents([
      ...t.run("run-1", "running"),
      ...t.tool("run-1", "sent", SEND_TO_USER, SENT),
    ]).projection;
    let reads = 0;
    const watched = new Proxy(start.turnItems[0]!, {
      get(target, key, receiver) {
        reads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    const previous = { ...start, turnItems: [watched, ...start.turnItems.slice(1)] };
    const next = applyFixtureEvents([...t.tool("run-1", "later", "rg", {})], previous);
    reads = 0;
    feed(createThreadEventReducer(), next.applied);
    expect(reads).toBe(0);
  });

  it("puts a short summary in the announcement", () => {
    expect(requestAnnouncement("Clean the build folder")).toBe(
      "The agent needs you on screen: Clean the build folder",
    );
    expect(requestAnnouncement(null)).toBe("The agent needs you on screen.");
  });
});
