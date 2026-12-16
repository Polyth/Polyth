import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionAssist, SessionEvent, SessionProjection } from "@polyth/contracts";
import {
  buildRecapPrompt,
  capWords,
  createRecapService,
  createRecapSettings,
  isFresh,
  parseRecapReply,
  RECAP_MAX_WORDS,
} from "../src/recap.ts";
import { recapRoutes } from "../src/serverEntry.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "polyth-recap-"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("recap settings keep legacy quiet time while package lifecycle owns enablement", () => {
  const file = join(tmp(), "assist.json");
  writeFileSync(file, JSON.stringify({ enabled: false, idleSeconds: 45 }));
  const settings = createRecapSettings({ file });
  assert.deepEqual(settings.get(), { idleSeconds: 45, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: false, showRecap: true, recapLength: "medium" }, "next-prompt suggestions default on, after a harness hint");

  assert.deepEqual(settings.put({ enabled: true, idleSeconds: 3 }), { idleSeconds: 10, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: false, showRecap: true, recapLength: "medium" });
  assert.doesNotMatch(readFileSync(file, "utf8"), /"enabled"/);
  assert.equal(settings.put({ idleSeconds: 99_999 }).idleSeconds, 3600);
  assert.throws(() => settings.put({ idleSeconds: "soon" }), /number/);
  assert.equal(settings.put({ suggestNextPrompt: false }).suggestNextPrompt, false);
  assert.equal(createRecapSettings({ file }).get().suggestNextPrompt, false, "the switch persists");
  assert.throws(() => settings.put({ suggestNextPrompt: "yes" }), /boolean/);
  assert.equal(settings.put({ suggestionPriority: "assist" }).suggestionPriority, "assist");
  assert.equal(createRecapSettings({ file }).get().suggestionPriority, "assist", "the priority persists");
  assert.throws(() => settings.put({ suggestionPriority: "model" }), /suggestionPriority/);
  assert.equal(settings.get().suggestionPriority, "assist", "a rejected value changes nothing");
  assert.equal(settings.get().showCallouts, false, "callouts default off");
  assert.equal(settings.put({ showCallouts: true }).showCallouts, true);
  assert.equal(createRecapSettings({ file }).get().showCallouts, true, "the callout switch persists");
  assert.throws(() => settings.put({ showCallouts: "yes" }), /boolean/);
});

test("recap settings leave corrupt legacy state untouched until a deliberate write", () => {
  const file = join(tmp(), "assist.json");
  writeFileSync(file, "{{{");
  const before = readFileSync(file, "utf8");
  const settings = createRecapSettings({ file });
  assert.deepEqual(settings.get(), { idleSeconds: 120, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: false, showRecap: true, recapLength: "medium" });
  assert.equal(readFileSync(file, "utf8"), before);
});

test("recap helpers cap text, parse optional suggestions, and check freshness", () => {
  assert.equal(capWords("one two three", 5), "one two three");
  assert.equal(capWords("a b c d", 2), "a b…");
  assert.equal(isFresh(undefined, 5), false);
  assert.equal(isFresh({ atSeq: 5 }, 5), true);
  assert.equal(isFresh({ atSeq: 5 }, 6), false);

  assert.deepEqual(
    parseRecapReply("Recap: fixed the queue.\nSuggestion: Add a regression test."),
    { recap: "fixed the queue.", suggestion: "Add a regression test." },
  );
  assert.deepEqual(parseRecapReply("Recap: shipped the fix.\nSuggestion: none"), {
    recap: "shipped the fix.",
  });
  assert.equal(parseRecapReply("one unlabeled line"), null);
  const long = parseRecapReply(`Recap: ${"word ".repeat(40)}\nSuggestion: do x`);
  assert.equal(long!.recap.split(/\s+/).length, RECAP_MAX_WORDS);
  assert.match(buildRecapPrompt("T"), /Suggestion: none/);
  assert.match(buildRecapPrompt("T"), /<conversation>\nT\n<\/conversation>/);
});

function serviceHarness(opts: {
  idleSeconds?: number;
  completeDelayMs?: number;
  reply?: string;
  settings?: { showRecap?: boolean; recapLength?: "short" | "medium" | "detailed"; showCallouts?: boolean };
}) {
  let seq = 10;
  const events: SessionEvent[] = [];
  const saves: Array<{ sessionId: string; assist: SessionAssist }> = [];
  const completes: string[] = [];
  const errors: unknown[] = [];
  const bumpSeq = (type = "user/message", ignorable = false) => {
    seq += 1;
    events.push({
      id: `e${seq}`,
      sessionId: "s1",
      seq,
      time: Date.now(),
      type,
      data: {},
      v: 1,
      ...(ignorable ? { ignorable: true } : {}),
    } as SessionEvent);
  };
  const service = createRecapService({
    settings: () => ({ idleSeconds: opts.idleSeconds ?? 0.01, ...opts.settings }),
    latestSeq: async () => seq,
    eventsAfter: async (_sessionId, afterSeq) => events.filter((event) => event.seq > afterSeq),
    transcript: async () => "User: fix the bug\n\nAssistant: fixed it",
    complete: async (_sessionId, prompt) => {
      completes.push(prompt);
      if (opts.completeDelayMs) await sleep(opts.completeDelayMs);
      return opts.reply ?? "Recap: fixed the bug\nSuggestion: Add a regression test.";
    },
    save: async (sessionId, assist) => { saves.push({ sessionId, assist }); },
    onError: (_sessionId, error) => { errors.push(error); },
  });
  return { service, saves, completes, errors, bumpSeq };
}

test("recap service saves quiet results and absorbs passive bookkeeping", async () => {
  const h = serviceHarness({ idleSeconds: 0.04 });
  h.service.onTurnCompleted("s1", "usr_test");
  await sleep(10);
  h.bumpSeq("usage/recorded", true);
  h.bumpSeq("session/metadata-changed", true);
  await sleep(100);
  assert.equal(h.completes.length, 1);
  assert.equal(h.saves.length, 1);
  assert.equal(h.saves[0]!.assist.atSeq, 12);
  assert.equal(h.saves[0]!.assist.recap, "fixed the bug");
  assert.equal(h.errors.length, 0);
  h.service.stop();
});

test("recap service drops conversation-stale and disabled-in-flight work", async () => {
  const stale = serviceHarness({ idleSeconds: 0.02, completeDelayMs: 80 });
  stale.service.onTurnCompleted("s1");
  await sleep(40);
  stale.bumpSeq();
  await sleep(100);
  assert.equal(stale.completes.length, 1);
  assert.equal(stale.saves.length, 0);
  stale.service.stop();

  const disabled = serviceHarness({ idleSeconds: 0.02, completeDelayMs: 80 });
  disabled.service.onTurnCompleted("s1");
  await sleep(40);
  disabled.service.stop();
  await sleep(100);
  assert.equal(disabled.completes.length, 1);
  assert.equal(disabled.saves.length, 0);
});

const projection = (id: string, assist?: SessionAssist): SessionProjection => ({
  id,
  projectId: "p1",
  title: "t",
  status: "idle",
  createdAt: 1,
  updatedAt: 1,
  ...(assist ? { assist } : {}),
});

function routeHarness(opts: {
  projections?: Record<string, SessionProjection>;
  latestSeq?: number;
}) {
  const settings = createRecapSettings({ file: join(tmp(), "assist.json") });
  const routes = recapRoutes({
    settings,
    projection: async (id) => opts.projections?.[id],
    latestConversationSeq: async () => opts.latestSeq ?? 0,
  });
  const call = async (method: string, path: string, body: Record<string, unknown> = {}) => {
    let status = 0;
    let payload: unknown;
    const handled = await routes({
      req: {},
      res: {},
      space: { spaceId: "space-1", userId: "usr_test", membership: { role: "owner" } },
      url: new URL(`http://x${path}`),
      path,
      method,
      body: async () => body,
      json: (code: number, value: unknown) => { status = code; payload = value; },
    } as never);
    return { handled, status, payload };
  };
  return { call };
}

test("settings writes advance a persisted revision and refuse a stale one", async () => {
  const file = join(tmp(), "assist.json");
  writeFileSync(file, JSON.stringify({ idleSeconds: 45 }));
  const store = createRecapSettings({ file });
  const handle = recapRoutes({ settings: store, projection: async () => undefined, latestConversationSeq: async () => 0 });
  const call = async (method: string, body: Record<string, unknown> = {}) => {
    let payload: Record<string, unknown> = {};
    await handle({ path: "/api/settings/assist", method, body: async () => body, json: (_code: number, value: Record<string, unknown>) => { payload = value; } } as never);
    return payload;
  };
  assert.equal((await call("GET")).revision, 0, "a file without a revision reads as 0");
  const saved = await call("PUT", { idleSeconds: 60, expectedRevision: 0 });
  assert.deepEqual([saved.idleSeconds, saved.revision], [60, 1]);
  const before = readFileSync(file, "utf8");
  await assert.rejects(() => call("PUT", { idleSeconds: 90, expectedRevision: 0 }), { code: "conflict" });
  assert.equal(readFileSync(file, "utf8"), before, "a stale write changes nothing");
  assert.equal(store.get().idleSeconds, 60);
  for (const expectedRevision of [-1, 1.5, "1", null]) {
    await assert.rejects(() => call("PUT", { idleSeconds: 90, expectedRevision }), { code: "invalid-input" });
  }
  await assert.rejects(() => call("PUT", { showRecap: "no", expectedRevision: 1 }), { code: "invalid-input" });
  assert.equal(store.revision(), 1, "a refused value keeps the revision");
  assert.equal((await call("PUT", { showRecap: false })).revision, 2, "a write without a revision still works");
  const reopened = createRecapSettings({ file });
  assert.deepEqual([reopened.revision(), reopened.get().idleSeconds, reopened.get().showRecap], [2, 60, false]);
});

test("recap package owns quiet-time settings and freshness-checked reads", async () => {
  const settings = routeHarness({});
  assert.deepEqual((await settings.call("GET", "/api/settings/assist")).payload, { idleSeconds: 120, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: false, showRecap: true, recapLength: "medium", revision: 0 });
  assert.deepEqual(
    (await settings.call("PUT", "/api/settings/assist", { idleSeconds: 60, enabled: true })).payload,
    { idleSeconds: 60, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: false, showRecap: true, recapLength: "medium", revision: 1 },
  );
  assert.deepEqual(
    (await settings.call("PUT", "/api/settings/assist", { suggestNextPrompt: false })).payload,
    { idleSeconds: 60, suggestNextPrompt: false, suggestionPriority: "harness", showCallouts: false, showRecap: true, recapLength: "medium", revision: 2 },
  );
  assert.deepEqual(
    (await settings.call("PUT", "/api/settings/assist", { suggestionPriority: "assist" })).payload,
    { idleSeconds: 60, suggestNextPrompt: false, suggestionPriority: "assist", showCallouts: false, showRecap: true, recapLength: "medium", revision: 3 },
  );

  const fresh: SessionAssist = { recap: "r", suggestion: "s", atSeq: 7, generatedAt: 1 };
  assert.equal((await routeHarness({}).call("GET", "/api/sessions/nope/assist")).status, 404);
  assert.equal(
    (await routeHarness({ projections: { s1: projection("s1") }, latestSeq: 7 })
      .call("GET", "/api/sessions/s1/assist")).status,
    404,
  );
  assert.equal(
    (await routeHarness({ projections: { s1: projection("s1", fresh) }, latestSeq: 9 })
      .call("GET", "/api/sessions/s1/assist")).status,
    404,
  );
  assert.deepEqual(
    (await routeHarness({ projections: { s1: projection("s1", fresh) }, latestSeq: 7 })
      .call("GET", "/api/sessions/s1/assist")).payload,
    fresh,
  );
});

test("recap settings: an on/off switch and a length, both validated and persisted", () => {
  const file = join(tmp(), "assist.json");
  const settings = createRecapSettings({ file });
  assert.equal(settings.get().showRecap, true, "recaps default on while the package is enabled");
  assert.equal(settings.get().recapLength, "medium");
  assert.equal(settings.put({ showRecap: false }).showRecap, false);
  assert.equal(settings.put({ recapLength: "short" }).recapLength, "short");
  const reread = createRecapSettings({ file }).get();
  assert.equal(reread.showRecap, false, "the switch persists");
  assert.equal(reread.recapLength, "short", "the length persists");
  assert.throws(() => settings.put({ showRecap: "no" }), /boolean/);
  assert.throws(() => settings.put({ recapLength: "huge" }), /recapLength/);
  assert.throws(() => settings.put({ recapLength: "toString" }), /recapLength/, "no prototype keys");
  assert.equal(settings.get().recapLength, "short", "a rejected value changes nothing");
});

test("recap prompt follows the chosen length and the conversation's language", () => {
  assert.match(buildRecapPrompt("T", 12), /at most 12 words/);
  assert.match(buildRecapPrompt("T"), new RegExp(`at most ${RECAP_MAX_WORDS} words`));
  assert.match(buildRecapPrompt("T"), /language the user writes in/);
  const parsed = parseRecapReply(`Recap: ${"слово ".repeat(30)}`, 12);
  assert.equal(parsed!.recap.split(/\s+/).length, 12);
});

// The prompt as it was before the callouts-aware sentence; a byte comparison
// keeps the callouts-off path from drifting with the callouts-on one.
const PROMPT_WITHOUT_CALLOUTS = `You are reviewing a coding-assistant conversation that just went idle.
Output EXACTLY two lines and nothing else:
Recap: <what happened, at most 20 words>
Suggestion: <ONE concrete next prompt the user could send, imperative, one sentence — or the single word none>

Write \`Suggestion: none\` when the task is finished, the user closed the
conversation, or nothing in the conversation grounds a next step. A recap
with no suggestion is a complete and correct answer. Never invent work to
fill the line: no "add tests" when the tests already passed, no
"implement it" after it was implemented, no new requirements, no
speculative cleanup, and no choice the user already made.
Write the recap and the suggestion in the language the user writes in;
keep the labels \`Recap:\` and \`Suggestion:\` in English.
Do not use tools. Do not wrap the answer in code fences.

<conversation>
T
</conversation>`;

test("recap prompt leaves open items to the callouts list only while callouts are on", () => {
  assert.equal(buildRecapPrompt("T"), PROMPT_WITHOUT_CALLOUTS, "callouts off keeps today's prompt byte for byte");
  assert.equal(buildRecapPrompt("T", RECAP_MAX_WORDS, { calloutsListOpenItems: false }), PROMPT_WITHOUT_CALLOUTS);
  const withCallouts = buildRecapPrompt("T", RECAP_MAX_WORDS, { calloutsListOpenItems: true });
  assert.match(withCallouts, /say only what was done or decided and the state/);
  assert.match(withCallouts, /Do not enumerate what is still left to do, open questions,/);
  assert.match(withCallouts, /failures or risks: the callouts list shown below the recap already/);
  assert.equal(
    withCallouts.replace(/In the recap line,[\s\S]*?lists those open items.\n/, ""),
    PROMPT_WITHOUT_CALLOUTS,
    "turning callouts on adds only that instruction",
  );
});

test("recap service honours the length and skips the model call while recaps are off", async () => {
  const short = serviceHarness({ settings: { recapLength: "short" }, reply: `Recap: ${"word ".repeat(30)}` });
  short.service.onTurnCompleted("s1");
  await sleep(80);
  assert.match(short.completes[0]!, /at most 12 words/);
  assert.equal(short.saves[0]!.assist.recap.split(/\s+/).length, 12);
  short.service.stop();

  const off = serviceHarness({ settings: { showRecap: false } });
  off.service.onTurnCompleted("s1");
  await sleep(80);
  assert.equal(off.completes.length, 0, "no small-model call");
  assert.equal(off.saves.length, 0);
  off.service.stop();
});

test("recap generation passes showCallouts from the same settings read as showRecap and length", async () => {
  const on = serviceHarness({ settings: { showCallouts: true } });
  on.service.onTurnCompleted("s1");
  await sleep(80);
  assert.equal(on.completes.length, 1);
  assert.equal(on.completes[0], buildRecapPrompt("User: fix the bug\n\nAssistant: fixed it", RECAP_MAX_WORDS, { calloutsListOpenItems: true }));
  assert.match(on.completes[0]!, /Do not enumerate what is still left to do/);
  assert.equal(on.saves.length, 1, "the recap is still saved");
  on.service.stop();

  const off = serviceHarness({ settings: { showCallouts: false } });
  off.service.onTurnCompleted("s1");
  await sleep(80);
  assert.equal(off.completes[0], buildRecapPrompt("User: fix the bug\n\nAssistant: fixed it"), "callouts off asks today's question");
  assert.doesNotMatch(off.completes[0]!, /Do not enumerate/);
  off.service.stop();
});

test("a recap pinned past the session's own log (a copied projection) is never fresh", () => {
  assert.equal(isFresh({ atSeq: 1845 }, 35, 199), false, "a forked chat's inherited recap");
  assert.equal(isFresh({ atSeq: 199 }, 190, 205), true, "bookkeeping after the recap keeps it fresh");
  assert.equal(isFresh({ atSeq: 199 }, 200, 205), false);
});
