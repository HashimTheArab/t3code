import {
  EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ChildThreadApproval } from "../state/threadRequests.ts";
import {
  createThreadEventReducer,
  requestAnnouncement,
  type ThreadEventReducer,
  type ThreadMoment,
  type VoiceThreadEvent,
} from "@t3tools/client-runtime/voice-conversation";
import { applyFixtureEvents, fixtureThread, VOICE_ANSWER_FIXTURES } from "./events.testFixtures.ts";

const SEND_TO_USER = "mcp__t3-code__send_to_user";
const SENT = JSON.stringify({ sentMessage: "Draft", message: "Shown to the user." });

let sequence = 0;
const moment = (projection: OrchestrationV2ThreadProjection, at = ++sequence): ThreadMoment => ({
  projection,
  sequence: at,
});

/** A reducer whose first live moment, after `events`, is its baseline. */
function baseline(events: ReadonlyArray<OrchestrationV2DomainEvent> = []) {
  const reducer = createThreadEventReducer();
  const first = moment(applyFixtureEvents(events).projection);
  const announced = reducer.update(null, first, []);
  let current = first;
  return {
    reducer,
    announced,
    get current() {
      return current;
    },
    /** Publishes `events` as one live update; returns what voice says. */
    step(events: ReadonlyArray<OrchestrationV2DomainEvent>, at?: number) {
      const next = moment(applyFixtureEvents(events, current.projection).projection, at);
      const said = reducer.update(current, next, []);
      current = next;
      return said;
    },
  };
}

const spoken = (events: ReadonlyArray<VoiceThreadEvent>) =>
  events.flatMap((event) => (event.kind === "answer" ? [event.text] : []));

describe("thread events for voice", () => {
  it("speaks a run seen running once it completes, once, with its body", () => {
    const t = fixtureThread();
    const live = baseline(t.run("run-1", "running"));
    expect(live.announced).toEqual([]);
    expect(
      live.step([
        ...t.reply("run-1", "final", "All tests pass.", { omitText: true }),
        ...t.run("run-1", "completed"),
      ]),
    ).toEqual([
      expect.objectContaining({ kind: "answer", runId: "run-1", text: "All tests pass." }),
    ]);
    // A later update that touches the finished run says nothing again.
    expect(live.step(t.run("run-1", "completed"))).toEqual([]);
  });

  it("speaks a run that starts and completes inside one update, and a queued one that runs", () => {
    const t = fixtureThread();
    const live = baseline(t.run("queued", "queued", "Then the docs"));
    expect(
      spoken(
        live.step([
          ...t.run("fresh", "running"),
          ...t.reply("fresh", "fresh-answer", "Fresh."),
          ...t.run("fresh", "completed"),
          ...t.run("queued", "running"),
          ...t.reply("queued", "queued-answer", "Docs updated."),
          ...t.run("queued", "completed"),
        ]),
      ),
    ).toEqual(["Docs updated.", "Fresh."]); // in run order
  });

  it("keeps a baseline silent: a run that ended before the first live moment is never read", () => {
    const t = fixtureThread();
    const live = baseline([
      ...t.run("old", "running"),
      ...t.reply("old", "old-answer", "Old answer."),
      ...t.run("old", "completed"),
    ]);
    expect(live.announced).toEqual([]);
    expect(live.step(t.run("old", "completed"))).toEqual([]);
  });

  it("reads nothing from a history page, which applies no events", () => {
    const t = fixtureThread();
    const live = baseline(t.run("run-1", "running"));
    const page = applyFixtureEvents(
      t.tool("run-1", "older", SEND_TO_USER, SENT),
      live.current.projection,
    ).projection;
    const paged = moment(page, live.current.sequence);
    expect(live.reducer.update(live.current, paged, [])).toEqual([]);
    // The same item arriving by a live event is cued.
    const pushed = moment(page);
    expect(live.reducer.update(live.current, pushed, [])).toEqual([
      { kind: "screen", itemId: "older" },
    ]);
  });

  it("reports failed runs, and interrupted and cancelled runs that left the queue, even inside one update", () => {
    const t = fixtureThread();
    const live = baseline([
      ...t.run("preparing", "preparing"),
      ...t.run("starting", "starting"),
      ...t.run("failed", "running"),
      ...t.run("stopped", "running"),
      ...t.run("cancelled", "running"),
      ...t.run("rolled-back", "running"),
      ...t.run("queued-removed", "queued"),
      ...t.run("queued-failed", "queued"),
      ...t.run("queued-stopped", "queued"),
      ...t.run("queued-start-failed", "queued"),
    ]);
    expect(
      live.step([
        ...t.run("preparing", "interrupted"),
        ...t.run("starting", "cancelled"),
        ...t.run("failed", "failed"),
        ...t.run("stopped", "interrupted"),
        ...t.run("cancelled", "cancelled"),
        ...t.run("rolled-back", "rolled_back"),
        ...t.run("queued-removed", "cancelled"),
        ...t.run("queued-failed", "failed"),
        ...t.run("queued-stopped", "running"),
        ...t.run("queued-stopped", "interrupted"),
        ...t.run("brief", "running"),
        ...t.run("brief", "interrupted"),
        // A start failure leaves startedAt null.
        ...t.run("queued-start-failed", "starting"),
        ...t.run("queued-start-failed", "failed"),
        ...t.run("fresh-failed", "preparing"),
        ...t.run("fresh-failed", "failed"),
      ]),
    ).toEqual([
      { kind: "run-ended", runId: "preparing", status: "interrupted" },
      { kind: "run-ended", runId: "starting", status: "cancelled" },
      { kind: "run-ended", runId: "failed", status: "failed" },
      { kind: "run-ended", runId: "stopped", status: "interrupted" },
      { kind: "run-ended", runId: "cancelled", status: "cancelled" },
      { kind: "run-ended", runId: "queued-failed", status: "failed" },
      { kind: "run-ended", runId: "queued-stopped", status: "interrupted" },
      { kind: "run-ended", runId: "queued-start-failed", status: "failed" },
      { kind: "run-ended", runId: "brief", status: "interrupted" },
      { kind: "run-ended", runId: "fresh-failed", status: "failed" },
    ]);
  });

  it.each(VOICE_ANSWER_FIXTURES)(
    "speaks each answer of '$name' once at its run's end, event by event",
    (fixture) => {
      const live = baseline();
      const said = fixture.events.flatMap((event) => live.step([event]));
      expect(
        said.flatMap((event) => (event.kind === "answer" ? [[event.runId, event.text]] : [])),
      ).toEqual(fixture.answers.flatMap(({ runId, texts }) => texts.map((text) => [runId, text])));
    },
  );

  it("holds both Claude answers until the steered run ends", () => {
    const fixture = VOICE_ANSWER_FIXTURES.find((entry) => entry.name.includes("steer"))!;
    const live = baseline();
    expect(spoken(live.step(fixture.events.slice(0, -1)))).toEqual([]);
    expect(spoken(live.step(fixture.events.slice(-1)))).toEqual([
      "The build is green.",
      "Lint is clean too.",
    ]);
  });

  it("speaks the last completed reply that was not sent apart from the answer", () => {
    const t = fixtureThread();
    const live = baseline(t.run("run-1", "running"));
    expect(
      spoken(
        live.step([
          ...t.reply("run-1", "answer", "Here is the answer."),
          ...t.reply("run-1", "aside", "Still watching the build.", { delivery: "async" }),
          ...t.run("run-1", "completed"),
        ]),
      ),
    ).toEqual(["Here is the answer."]);
  });

  it("cues a send_to_user call when it completes, each parallel call once", () => {
    const t = fixtureThread();
    const live = baseline([
      ...t.run("run-1", "running"),
      ...t.tool("run-1", "first", SEND_TO_USER, undefined, "running"),
      ...t.tool("run-1", "second", SEND_TO_USER, undefined, "running"),
    ]);
    expect(live.step(t.tool("run-1", "second", SEND_TO_USER, SENT))).toEqual([
      { kind: "screen", itemId: "second" },
    ]);
    // An earlier call finishing after a later one, and a replayed completion, then another tool.
    expect(
      live.step([
        ...t.tool("run-1", "first", SEND_TO_USER, SENT),
        ...t.tool("run-1", "second", SEND_TO_USER, SENT),
        ...t.tool("run-1", "other", "rg", SENT),
      ]),
    ).toEqual([{ kind: "screen", itemId: "first" }]);
  });

  it("does not cue a call the baseline already showed completed", () => {
    const t = fixtureThread();
    const live = baseline([
      ...t.run("run-1", "running"),
      ...t.tool("run-1", "sent", SEND_TO_USER, SENT),
    ]);
    expect(live.step(t.tool("run-1", "sent", SEND_TO_USER, SENT))).toEqual([]);
  });

  it("announces each pending request once and clears it when resolved", () => {
    const t = fixtureThread();
    const live = baseline(t.run("run-1", "running"));
    // The server opens an approval's request before its card, so the summary is read later.
    expect(
      live.step([
        ...t.approval("run-1", "approval", "pending"),
        ...t.question("run-1", "question", "pending"),
        ...t.secret("run-1", "secret", "pending"),
      ]),
    ).toEqual([
      { kind: "request", key: "request:approval" },
      { kind: "request", key: "request:question" },
      { kind: "request", key: "secret:secret" },
    ]);
    expect(live.reducer.requestSummary("request:approval")).toBe("Clean the build folder");
    expect(live.reducer.requestSummary("request:question")).toBe("Which scope?");
    expect(live.reducer.requestSummary("secret:secret")).toBe("GitHub token");
    expect(live.reducer.pendingRequest()).toBe(true);
    // Leaving live and coming back with the same requests says nothing new.
    expect(live.reducer.update(live.current, null, [])).toEqual([]);
    expect(live.reducer.update(null, live.current, [])).toEqual([]);

    expect(
      live.step([
        ...t.approval("run-1", "approval", "resolved"),
        ...t.question("run-1", "question", "resolved"),
        ...t.secret("run-1", "secret", "saved"),
      ]),
    ).toEqual([
      { kind: "request-cleared", key: "request:approval" },
      { kind: "request-cleared", key: "request:question" },
      { kind: "request-cleared", key: "secret:secret" },
    ]);
    expect(live.reducer.requestSummary("request:approval")).toBeUndefined();
    expect(live.reducer.pendingRequest()).toBe(false);
  });

  it("clears a secret resolved behind an unchanged item in a batch that also appends", () => {
    const t = fixtureThread();
    const live = baseline([
      ...t.run("run-1", "running"),
      ...t.secret("run-1", "secret", "pending"),
      ...t.tool("run-1", "later", "rg", undefined, "running"),
    ]);
    expect(
      live.step([...t.secret("run-1", "secret", "saved"), ...t.tool("run-1", "other", "rg", {})]),
    ).toEqual([{ kind: "request-cleared", key: "secret:secret" }]);
    expect(live.reducer.pendingRequest()).toBe(false);
  });

  it("announces requests already pending in the first live moment", () => {
    const t = fixtureThread();
    const live = baseline([
      ...t.run("run-1", "running"),
      ...t.secret("run-1", "secret", "pending"),
    ]);
    expect(live.announced).toEqual([{ kind: "request", key: "secret:secret" }]);
    expect(live.reducer.pendingRequestKinds()).toEqual({ onScreen: false, secret: true });
  });

  it("orders one update's cue, request and reply: screen, then the request, then the answer", () => {
    const t = fixtureThread();
    const live = baseline([...t.run("run-1", "running"), ...t.run("run-2", "running")]);
    expect(
      live.step([
        ...t.reply("run-1", "answer", "Done."),
        ...t.run("run-1", "completed"),
        ...t.approval("run-2", "approval", "pending"),
        ...t.tool("run-2", "sent", SEND_TO_USER, SENT),
      ]),
    ).toEqual([
      { kind: "screen", itemId: "sent" },
      { kind: "request", key: "request:approval" },
      expect.objectContaining({ kind: "answer", runId: "run-1", text: "Done." }),
    ]);
  });

  it("announces a child thread's approval once and clears it, live or not", () => {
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
    const children = [approval];
    expect(reducer.update(null, null, children)).toEqual([
      { kind: "request", key: "child:env\u0000child:child-request" },
    ]);
    expect(reducer.requestSummary("child:env\u0000child:child-request")).toBe("Fix the flaky test");
    // A parent moment without requests keeps the gate while the child's approval is open.
    const parent = moment(applyFixtureEvents([]).projection);
    expect(reducer.update(null, parent, children)).toEqual([]);
    expect(reducer.pendingRequest()).toBe(true);
    expect(reducer.update(parent, parent, [])).toEqual([
      { kind: "request-cleared", key: "child:env\u0000child:child-request" },
    ]);
  });

  it("does not read items an update left in place", () => {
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
    const previous = moment({ ...start, turnItems: [watched, ...start.turnItems.slice(1)] });
    const reducer: ThreadEventReducer = createThreadEventReducer();
    reducer.update(null, previous, []);
    const next = moment(
      applyFixtureEvents(t.tool("run-1", "later", "rg", {}), previous.projection).projection,
    );
    reads = 0;
    reducer.update(previous, next, []);
    expect(reads).toBe(0);
  });

  it("puts a short summary in the announcement", () => {
    expect(requestAnnouncement("Clean the build folder")).toBe(
      "The agent needs you on screen: Clean the build folder",
    );
    expect(requestAnnouncement(null)).toBe("The agent needs you on screen.");
  });
});
