// The brief route: scope before history, a light per-conversation limit, a
// bounded paged read, no model and no writes, and a paired-phone rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchRemotePath, type EventPage, type SessionEvent, type SpaceContext } from "@polyth/contracts";
import { validateRemoteAccessPolicy } from "../../server/src/remotePolicy.ts";
import {
  BRIEF_MAX_PAGES,
  BRIEF_PAGE_EVENTS,
  BRIEF_PATH,
  BRIEF_SESSION_INTERVAL_MS,
  briefRoutes,
} from "../src/briefRoutes.ts";
import { VOICE_MODE_REMOTE_ACCESS } from "../src/serverEntry.ts";

const space = (spaceId: string, userId = "u1") => ({ spaceId, userId }) as unknown as SpaceContext;

const ev = (seq: number, type: string, data: Record<string, unknown>): SessionEvent =>
  ({ id: `e${seq}`, sessionId: "s1", seq, type, data, time: 900_000, v: 1 }) as unknown as SessionEvent;

const history: SessionEvent[] = [
  ev(1, "user/message", { text: "Fix the clock test" }),
  ev(2, "turn/started", { turnId: "t1" }),
  ev(3, "assistant/message", { partId: "p1", text: "Fixed." }),
  ev(4, "turn/stopped", { reason: "completed" }),
  ev(5, "user/message", { text: "A rewound request" }),
  ev(6, "turn/started", { turnId: "t2" }),
  ev(7, "session/rewound", { atSeq: 5 }),
];

function setup(events: SessionEvent[] = history) {
  let clock = 1_000_000;
  const touched: string[] = [];
  const pages: Array<EventPage | undefined> = [];
  const route = briefRoutes({
    forSpace: (context) => ({
      // Only reads exist here: a write or a model call would throw.
      sessions: {
        snapshot: async (sessionId: string) => {
          touched.push("snapshot");
          if ((context as unknown as { spaceId: string }).spaceId !== "space-a" || !/^s\d+$/.test(sessionId)) throw new Error("not found");
          return { id: sessionId, purpose: sessionId === "s9" ? "conversation" : "agent" } as never;
        },
        events: async (_sessionId: string, _afterSeq = 0, page?: EventPage) => {
          touched.push("events");
          pages.push(page);
          return events.filter((event) => event.seq < (page?.beforeSeq ?? Infinity)).slice(-(page?.limit ?? events.length));
        },
      },
    }),
    now: () => clock,
  });
  const post = async (body: unknown, context = space("space-a"), method = "POST", path = BRIEF_PATH) => {
    let status = 0;
    let payload: unknown;
    const handled = await route({
      path, method, space: context,
      body: async () => body,
      json(code: number, value: unknown) { status = code; payload = value; },
    } as never);
    return { handled, status, payload: payload as Record<string, any> };
  };
  const brief = (body: Record<string, unknown> = {}, context = space("space-a")) =>
    post({ sessionId: "s1", lang: "uk-UA", ...body }, context);
  return { route, post, brief, touched, pages, advance: (ms: number) => { clock += ms; } };
}

test("the route answers the brief and its sentences in the language asked for, without rewound history", async () => {
  const h = setup();
  const result = await h.brief();
  assert.equal(result.status, 200);
  assert.equal(result.payload.brief.state, "idle");
  assert.equal(result.payload.brief.message, "Fix the clock test");
  assert.deepEqual(result.payload.sentences, [
    "Зараз я не працюю.",
    "Останнє прохання: Fix the clock test.",
    "Моя остання відповідь починалася так: Fixed.",
  ]);
  h.advance(BRIEF_SESSION_INTERVAL_MS);
  assert.equal((await h.brief({ lang: "ja-JP" })).payload.sentences[0], "I'm not working right now.");
});

test("a foreign-Space session answers like a missing one, before history is read", async () => {
  const h = setup();
  const foreign = await h.brief({}, space("space-b"));
  const missing = await h.brief({ sessionId: "nope" });
  const room = await h.brief({ sessionId: "s9" });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.payload.error, "not-found");
  assert.deepEqual(foreign.payload, missing.payload);
  assert.deepEqual(foreign.payload, room.payload);
  assert.ok(!h.touched.includes("events"));
});

test("one brief a second per conversation, one at a time; bad input is refused", async () => {
  const h = setup();
  const [first, second] = await Promise.all([h.brief(), h.brief()]);
  assert.deepEqual([first.status, second.status].sort(), [200, 429]);
  assert.equal((await h.brief()).status, 429);
  assert.equal((await h.brief({ sessionId: "s2" })).status, 200);
  h.advance(BRIEF_SESSION_INTERVAL_MS);
  assert.equal((await h.brief()).status, 200);
  for (const body of [{ sessionId: "" }, { sessionId: "x".repeat(201) }, { lang: "../etc" }, { lang: 7 }]) {
    assert.equal((await h.brief(body)).status, 400);
  }
  assert.equal((await h.post(null)).status, 400);
  assert.equal((await h.post({}, space("space-a"), "GET")).handled, false);
  assert.equal((await h.post({}, space("space-a"), "POST", "/api/voice-mode/other")).handled, false);
});

test("history is read in a bounded number of pages", async () => {
  const long = [
    ev(1, "user/message", { text: "Start" }),
    ev(2, "turn/started", {}),
    ...Array.from({ length: BRIEF_PAGE_EVENTS * (BRIEF_MAX_PAGES + 1) }, (_, index) =>
      ev(index + 3, "assistant/reasoning-chunk", { partId: "r", text: "." })),
  ];
  const h = setup(long);
  const result = await h.brief();
  assert.equal(h.pages.length, BRIEF_MAX_PAGES);
  assert.equal(result.payload.brief.partial, true);
  assert.equal(result.payload.brief.message, undefined);

  const short = setup(long.slice(0, BRIEF_PAGE_EVENTS + 10));
  assert.equal((await short.brief()).payload.brief.message, "Start");
  assert.equal(short.pages.length, 2);
});

test("a paired phone reaches the brief with its voice grant and a small body", () => {
  validateRemoteAccessPolicy("voice-mode", VOICE_MODE_REMOTE_ACCESS);
  const rule = VOICE_MODE_REMOTE_ACCESS.http.find((entry) => matchRemotePath(entry.path, BRIEF_PATH));
  assert.deepEqual(rule && { ...rule, methods: [...rule.methods] }, {
    methods: ["POST"], path: BRIEF_PATH, capability: "dictation.use", mutation: true, maxBodyBytes: 512,
  });
});
