// The mounted CalloutStrip: nothing without callouts (or for an expected
// failure), quoted items most urgent first, one row shape (a leading ring for a
// step the person can do, a decorative marker for every other kind, the sentence,
// a kind tag) with a next step per kind (reply draft, fix request), ticks and
// dismissal that survive a reload, one fold for every strip, and every
// model-check outcome shown in place.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { SessionEvent } from "@polyth/contracts";
import type { WebPackageHost } from "@polyth/web-sdk";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

type Reply = { status: number; body: unknown };
const calls: Array<{ path: string; body: string; resolve(reply: Reply): void }> = [];
// The package transport binds fetch when the module loads.
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve) => {
  calls.push({
    path: String(input),
    body: typeof init?.body === "string" ? init.body : "",
    resolve: (reply) => resolve(new Response(JSON.stringify(reply.body), { status: reply.status })),
  });
})) as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: CalloutStrip } = await import("../widgets/CalloutStrip.tsx");
const { resetDismissedCacheForTests, setCalloutDone } = await import("../widgets/calloutDismissals.ts");
const { rememberAssistSettings } = await import("../widgets/assistSettings.ts");
const { publishComposerDraft, resetComposerDraftForTests } = await import("../widgets/composerDraft.ts");

// Enable callouts for tests; the production default is off.
rememberAssistSettings({ idleSeconds: 120, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: true });

const turn = (text: string): SessionEvent[] => [
  { seq: 1, type: "user/message", data: { text: "go" } },
  { seq: 2, type: "assistant/message", data: { text } },
  { seq: 3, type: "turn/stopped", data: { reason: "completed" } },
] as unknown as SessionEvent[];

const MANY = [
  "You need to set the `STRIPE_API_KEY` secret before the webhook works.",
  "The typecheck failed in `packages/harness-runtime` with 3 errors.",
  "Warning: the migration cannot be undone.",
  "Should I also delete the old route?",
  "Please restart the server after pulling.",
].join("\n\n");

function hostFor(events: SessionEvent[], revealed: number[] = [], inserted: string[] = []) {
  return {
    sessions: { events: () => events, subscribe: () => () => {} },
    ui: { locale: { translate: (key: string) => key } },
    conversation: {
      revealEvent: async (_: string, seq: number) => { revealed.push(seq); return true; },
      insert: (text: string) => { inserted.push(text); },
    },
    errors: { friendly: (action: string, cause: unknown) => `${action}: ${(cause as Error).message}` },
  } as unknown as WebPackageHost;
}

async function mount(host: WebPackageHost, sessionId: string) {
  const container = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(container as never);
  const root = createRoot(container);
  await act(async () => root.render(createElement(CalloutStrip, { host, sessionId })));
  return {
    container,
    unmount: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}
const click = async (element: Element | null | undefined) => {
  assert.ok(element, "missing control");
  await act(async () => { (element as unknown as { click(): void }).click(); });
};
const settle = async (reply: Reply) => {
  await act(async () => { calls.at(-1)!.resolve(reply); });
  for (let i = 0; i < 3; i++) await act(async () => { await Promise.resolve(); });
};
const kinds = (container: Element) => [...container.querySelectorAll(".callout-kind")].map((node) => node.textContent);
const row = (container: Element, kind: string) => container.querySelector(`.callout-${kind}`);

test("renders nothing when the turn has no callout, only an expected failure, or is unfinished", async () => {
  const plain = await mount(hostFor(turn("Renamed the helper and updated both call sites.")), "empty");
  assert.equal(plain.container.innerHTML, "");
  await plain.unmount();
  const mutation = await mount(hostFor(turn(
    "Quick mutation check: with the recap fallback removed, the new assertion should fail. It does, and the suite passes again with it restored.",
  )), "mutation");
  assert.equal(mutation.container.innerHTML, "", "an expected failure is not a failed check");
  await mutation.unmount();
  const running = await mount(hostFor(turn(MANY).slice(0, 2)), "running");
  assert.equal(running.container.innerHTML, "");
  await running.unmount();
});

test("renders nothing when showCallouts is false, even with real callouts", async () => {
  rememberAssistSettings({ idleSeconds: 120, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: false });
  try {
    const view = await mount(hostFor(turn(MANY)), "off");
    assert.equal(view.container.innerHTML, "", "callouts are hidden when the setting is off");
    await view.unmount();
  } finally {
    // Restore for remaining tests.
    rememberAssistSettings({ idleSeconds: 120, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: true });
  }
});

test("hides live when the setting turns off, without a reload", async () => {
  const view = await mount(hostFor(turn(MANY)), "live");
  try {
    assert.ok(view.container.querySelector(".callout-strip"), "the strip starts visible");
    await act(async () => {
      rememberAssistSettings({ idleSeconds: 120, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: false });
    });
    assert.equal(view.container.innerHTML, "", "the open strip disappears when the switch turns off");
  } finally {
    await view.unmount();
    rememberAssistSettings({ idleSeconds: 120, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: true });
  }
});

test("lists quoted items most urgent first, each with its next step", async () => {
  const revealed: number[] = [];
  const inserted: string[] = [];
  const view = await mount(hostFor(turn(MANY), revealed, inserted), "items");
  try {
    const strip = view.container.querySelector("section.callout-strip");
    assert.equal(strip?.getAttribute("aria-label"), "Key callouts from the last turn");
    assert.equal(strip?.querySelector(".callout-title")?.textContent, "Before you continue");
    assert.deepEqual(kinds(view.container), ["Decision", "Check failed", "Manual step", "To do", "Risk"]);

    const credential = row(view.container, "credential");
    assert.equal(credential?.querySelector(".callout-quote code")?.textContent, "STRIPE_API_KEY");
    assert.match(credential?.querySelector(".callout-quote")?.textContent ?? "", /^You need to set the STRIPE_API_KEY secret/);
    // The whole sentence opens its message; the kind is a tag beside it.
    const open = credential?.querySelector("button.callout-open");
    assert.equal(open?.getAttribute("title"), "Show in message");
    assert.match(open?.textContent ?? "", /^You need to set/);
    assert.equal(credential?.querySelector(".callout-trail .callout-kind")?.textContent, "Manual step");
    assert.equal(credential?.querySelector(".callout-dismiss"), null, "the ring replaces a per-row dismiss");
    await click(open);
    assert.deepEqual(revealed, [2]);

    // A question gets a reply draft quoting it; a failure gets a fix request. Nothing is sent.
    await click(row(view.container, "decision")?.querySelector(".callout-act"));
    await click(row(view.container, "failed-check")?.querySelector(".callout-act"));
    assert.deepEqual(inserted, [
      "> Should I also delete the old route?\n\n",
      "> The typecheck failed in `packages/harness-runtime` with 3 errors.\n\nPlease investigate this failure and fix it.",
    ]);
    assert.deepEqual(
      [...view.container.querySelectorAll(".callout-act")].map((node) => node.textContent),
      ["Reply", "Ask to fix"],
      "steps for the person and risks offer no agent action",
    );
    // Every row keeps the same shape: a leading mark, the sentence, the tag.
    const check = row(view.container, "action")?.querySelector<HTMLInputElement>(".callout-check input");
    assert.equal(check?.type, "checkbox");
    assert.match(check?.closest("label")?.textContent ?? "", /^Mark as done: Please restart the server/);
    // Only a to-do and a manual step can be ticked; the other kinds carry a
    // decorative marker in the same column instead of a ring.
    assert.equal(view.container.querySelectorAll(".callout .callout-check input").length, 2);
    assert.equal(view.container.querySelectorAll(".callout .callout-mark").length, 3);
    // Only what waits on the person now carries a dot.
    assert.deepEqual(
      [...view.container.querySelectorAll(".callout[data-urgent]")].map((node) => node.querySelector(".callout-kind")?.textContent),
      ["Decision", "Check failed"],
    );
    assert.ok(view.container.querySelector(".callout-dismiss-all"));
  } finally {
    await view.unmount();
  }
});

test("only a to-do or a manual step has a ring; every other kind shows a marker", async () => {
  const view = await mount(hostFor(turn(MANY)), "rings");
  try {
    const ring = (kind: string) => row(view.container, kind)?.querySelector(".callout-check input");
    const mark = (kind: string) => row(view.container, kind)?.querySelector(".callout-mark");
    for (const kind of ["action", "credential"]) {
      assert.ok(ring(kind), `${kind} keeps its ring`);
      assert.equal(mark(kind), null, `${kind} has no marker`);
    }
    for (const kind of ["decision", "failed-check", "risk"]) {
      assert.equal(ring(kind), null, `${kind} has no ring to tick`);
      const marker = mark(kind);
      assert.ok(marker, `${kind} shows a marker in the ring's column`);
      assert.equal(marker?.getAttribute("aria-hidden"), "true", "the marker is decorative");
      assert.equal(marker?.querySelector("input, button, a"), null, "no hit target, no hover state");
    }
    // The urgent kinds keep data-urgent, which colours the marker.
    assert.ok(row(view.container, "decision")?.hasAttribute("data-urgent"));
    assert.ok(row(view.container, "failed-check")?.hasAttribute("data-urgent"));
    assert.equal(row(view.container, "risk")?.hasAttribute("data-urgent"), false);
  } finally {
    await view.unmount();
  }

  // "Not verified" is not a step either.
  const unverified = await mount(hostFor(turn("I could not run the e2e suite here.")), "rings-unverified");
  try {
    assert.equal(row(unverified.container, "unverified")?.querySelector(".callout-check"), null);
    assert.ok(row(unverified.container, "unverified")?.querySelector(".callout-mark"));
    assert.equal(unverified.container.querySelector(".callout-total")?.textContent, "1", "a non-tickable row counts as open");
  } finally {
    await unverified.unmount();
  }
});

test("a run of one kind names it once, and the header counts what is still open", async () => {
  const view = await mount(hostFor(turn([
    "Warning: the migration cannot be undone.",
    "Rebasing means a force-push of the shared branch.",
    "Please restart the server after pulling.",
  ].join("\n\n"))), "runs");
  try {
    const rows = [...view.container.querySelectorAll(".callout")];
    assert.deepEqual(rows.map((node) => node.hasAttribute("data-continues")), [false, false, true]);
    // The repeated tag stays in the row for assistive technology only.
    assert.deepEqual(kinds(view.container), ["To do", "Risk", "Risk"]);
    assert.equal(rows[1]?.querySelector(".callout-kind")?.classList.contains("sr-only"), false);
    assert.equal(rows[2]?.querySelector(".callout-kind")?.classList.contains("sr-only"), true);
    assert.ok(rows[2]?.querySelector(".callout-mark"), "a continuing row keeps its marker");

    const total = () => view.container.querySelector(".callout-total")?.textContent;
    assert.equal(total(), "3");
    await click(row(view.container, "action")?.querySelector(".callout-check input"));
    assert.equal(total(), "2", "a ticked step no longer counts");
    // A risk has nothing to finish: no ring, and a stored done id changes nothing.
    assert.equal(rows[1]?.querySelector(".callout-check"), null, "a risk has no ring");
    await act(async () => { setCalloutDone("runs", 2, "2:risk:0", true); });
    assert.equal(total(), "2", "a stale done id for a risk does not count it off");
    assert.equal(rows[1]?.hasAttribute("data-done"), false, "nor strike it through");
  } finally {
    await view.unmount();
  }
});

test("ticks and dismissal survive a reload, and a new turn brings its own", async () => {
  const view = await mount(hostFor(turn(MANY)), "dismiss");
  // A question was answered once, when every row ticked: that stale done id is
  // ignored now, so the question is neither struck through nor counted off.
  await act(async () => { setCalloutDone("dismiss", 2, "2:decision:3", true); });
  assert.equal(row(view.container, "decision")?.hasAttribute("data-done"), false);
  assert.equal(row(view.container, "decision")?.querySelector(".callout-check"), null);
  assert.equal(view.container.querySelector(".callout-total")?.textContent, "5");
  // A step the person can do still ticks off.
  await click(row(view.container, "action")?.querySelector(".callout-check input"));
  assert.equal(row(view.container, "action")?.hasAttribute("data-done"), true);
  await view.unmount();

  resetDismissedCacheForTests(); // a reload: only storage remains
  const reloaded = await mount(hostFor(turn(MANY)), "dismiss");
  assert.deepEqual(kinds(reloaded.container), ["Decision", "Check failed", "Manual step", "To do", "Risk"]);
  assert.equal(row(reloaded.container, "decision")?.hasAttribute("data-done"), false, "a stale id for a question stays ignored");
  assert.equal(row(reloaded.container, "action")?.querySelector<HTMLInputElement>(".callout-check input")?.checked, true);
  await click(row(reloaded.container, "action")?.querySelector(".callout-check input"));
  assert.equal(row(reloaded.container, "action")?.hasAttribute("data-done"), false, "and can be taken back");
  await click(reloaded.container.querySelector(".callout-dismiss-all"));
  assert.equal(reloaded.container.innerHTML, "", "dismissing everything removes the strip");
  await reloaded.unmount();

  resetDismissedCacheForTests();
  const dismissed = await mount(hostFor(turn(MANY)), "dismiss");
  assert.equal(dismissed.container.innerHTML, "", "and it stays dismissed after a reload");
  await dismissed.unmount();

  const next = turn(MANY).map((event) => ({ ...event, seq: event.seq + 10 }));
  const fresh = await mount(hostFor(next as SessionEvent[]), "dismiss");
  assert.equal(kinds(fresh.container).length, 5, "the next turn's callouts are not hidden");
  assert.equal(fresh.container.querySelector("[data-done]"), null, "nor ticked");
  await fresh.unmount();
});

test("folding keeps a per-kind tally, holds for every strip, and long lists show the rest on demand", async () => {
  const view = await mount(hostFor(turn(MANY)), "fold");
  const toggle = () => view.container.querySelector(".callout-toggle");
  assert.equal(toggle()?.getAttribute("aria-expanded"), "true");
  assert.equal(toggle()?.getAttribute("aria-controls"), view.container.querySelector(".callout-list")?.id);
  await click(toggle());
  assert.equal(toggle()?.getAttribute("aria-expanded"), "false");
  assert.equal(view.container.querySelector(".callout-list"), null);
  assert.deepEqual(
    [...view.container.querySelectorAll(".callout-count")].map((node) => node.textContent),
    ["Decision 1", "Check failed 1", "Manual step 1", "To do 1", "Risk 1"],
  );
  await view.unmount();

  resetDismissedCacheForTests();
  const other = await mount(hostFor(turn(MANY)), "fold-other");
  assert.equal(other.container.querySelector(".callout-toggle")?.getAttribute("aria-expanded"), "false", "the fold is one preference");
  await click(other.container.querySelector(".callout-toggle"));
  await other.unmount();

  const long = [MANY, "You must rotate the leaked token.", "Please review the generated SQL file.", "I could not run the e2e suite here."].join("\n\n");
  const folded = await mount(hostFor(turn(long)), "long");
  assert.equal(folded.container.querySelectorAll(".callout").length, 4);
  const more = folded.container.querySelector(".callout-more button");
  assert.equal(more?.textContent, "Show 4 more");
  assert.ok(folded.container.querySelector(".callout-find"), "Find more sits beside it on the same row");
  await click(more);
  assert.equal(folded.container.querySelectorAll(".callout").length, 8);
  assert.equal(folded.container.querySelector(".callout-more button")?.textContent, "Find more", "only Show more goes away");
  await folded.unmount();
});

test("the model check shows checking, a failure, nothing found, and added items in place", async () => {
  const view = await mount(hostFor(turn(MANY)), "model");
  try {
    const ask = () => view.container.querySelector<HTMLButtonElement>(".callout-find");
    const status = () => view.container.querySelector(".callout-status");

    assert.equal(ask()?.textContent, "Find more", "the moved control keeps its label");
    assert.equal(ask()?.getAttribute("aria-label"), null, "it is a quiet text control, not an icon button");
    assert.equal(ask()?.getAttribute("title"), "Ask a small model for anything else you shouldn't miss");
    assert.equal(ask()?.closest(".callout-head-actions"), null, "Find more no longer lives in the header");
    assert.ok(ask()?.closest(".callout-more"), "it sits on the sentences' edge, like Show more");
    await click(ask());
    assert.equal(calls.at(-1)!.path, "/api/sessions/model/assist/callouts");
    assert.equal(ask()?.getAttribute("aria-busy"), "true");
    assert.equal(ask()?.disabled, true);
    assert.equal(status()?.textContent, "Checking…");
    assert.equal(status()?.getAttribute("role"), "status");

    await settle({ status: 502, body: { error: "upstream", message: "timed out" } });
    assert.equal(ask()?.disabled, false);
    assert.equal(status()?.textContent, "Couldn't check with the model: timed out");
    assert.ok(status()?.classList.contains("callout-status-failed"));

    // A newer turn already replaced the callouts: the stale reply is dropped quietly.
    await click(ask());
    await settle({ status: 409, body: { error: "stale", message: "stale" } });
    assert.equal(status()?.textContent, "");

    await click(ask());
    await settle({ status: 200, body: { atSeq: 2, callouts: [] } });
    assert.equal(status()?.textContent, "The model found nothing more.");
    assert.equal(ask(), null, "a finished check is not offered again for the same turn");
  } finally {
    await view.unmount();
  }

  const added = await mount(hostFor(turn(MANY)), "model-added");
  try {
    await click(added.container.querySelector(".callout-find"));
    await settle({ status: 200, body: { atSeq: 2, callouts: [
      { id: "2:credential:m0", kind: "credential", quote: "Please restart the server after pulling.", seq: 2, source: "model" },
      { id: "2:risk:m1", kind: "risk", quote: "A new model-only warning.", seq: 2, source: "model" },
    ] } });
    assert.equal(added.container.querySelector(".callout-status")?.textContent, "The model found 1 more.");
    const found = added.container.querySelectorAll('.callout[data-source="model"]');
    assert.equal(found.length, 1, "overlapping quotes are not repeated");
    assert.equal(found[0]?.querySelector(".callout-from-model")?.getAttribute("title"), "Found by model");
  } finally {
    await added.unmount();
  }
});

/** The composer seam the headless bridge publishes (`composerDraft.ts`). */
function draftContext(sessionId: string, text: string, replaced: string[], carets: Array<string | undefined> = []) {
  let current = text;
  return {
    projectId: "p1", sessionId, text, revision: 1, latestSeq: 3, busy: false,
    read: () => ({ projectId: "p1", sessionId, text: current, revision: 1, latestSeq: 3 }),
    replace: (next: string, options?: { caret?: string }) => { current = next; replaced.push(next); carets.push(options?.caret); },
  } as unknown as Parameters<typeof publishComposerDraft>[0];
}

test("the header sparkle drafts one reply for every open item into the composer", async () => {
  const inserted: string[] = [];
  const replaced: string[] = [];
  const events = turn(MANY);
  const view = await mount(hostFor(events, [], inserted), "draft");
  const status = () => view.container.querySelector(".callout-status");
  const sparkle = () => view.container.querySelector<HTMLButtonElement>(".callout-head-actions .callout-ask");
  try {
    assert.equal(sparkle()?.getAttribute("aria-label"), "Draft a reply");
    assert.equal(sparkle()?.getAttribute("title"), "Write a reply to every open item with the small model's recommendations");
    assert.equal(sparkle()?.disabled, false);
    assert.ok(view.container.querySelector(".callout-list + .callout-more .callout-find"), "Find more follows the list");

    // A ticked step is no longer open and does not reach the model.
    await click(row(view.container, "action")?.querySelector(".callout-check input"));
    const carets: Array<string | undefined> = [];
    publishComposerDraft(draftContext("draft", "", replaced, carets));
    await click(sparkle());
    assert.equal(calls.at(-1)!.path, "/api/sessions/draft/assist/callouts/draft");
    assert.equal(sparkle()?.getAttribute("aria-busy"), "true");
    const sent = JSON.parse(calls.at(-1)!.body) as { atSeq: number; items: Array<{ kind: string; quote: string }> };
    assert.equal(sent.atSeq, 2);
    assert.deepEqual(sent.items.map((item) => item.kind), ["decision", "failed-check", "credential", "risk"]);
    assert.equal(sent.items.some((item) => /restart the server/.test(item.quote)), false, "the done step is left out");

    // An empty draft is replaced by the model's message; nothing is sent.
    await settle({ status: 200, body: { draft: "1. Yes, delete it.\n2. Please fix the typecheck.", atSeq: 2 } });
    assert.deepEqual(replaced, ["1. Yes, delete it.\n2. Please fix the typecheck."]);
    assert.deepEqual(carets, ["start"], "a long draft opens at its first line");
    assert.deepEqual(inserted, [], "the draft seam is used instead of a raw insert");
    assert.equal(status()?.textContent, "");

    // The person's own words stay; the draft follows after a blank line.
    publishComposerDraft(draftContext("draft", "Keep my words.  ", replaced));
    await click(sparkle());
    await settle({ status: 200, body: { draft: "Second draft.", atSeq: 2 } });
    assert.equal(replaced.at(-1), "Keep my words.\n\nSecond draft.");

    // A failure shows in the strip's own status line.
    await click(sparkle());
    await settle({ status: 502, body: { error: "upstream", message: "timed out" } });
    assert.equal(status()?.textContent, "Couldn't draft a reply: timed out");
    assert.ok(status()?.classList.contains("callout-status-failed"));

    // A stale reply is dropped quietly.
    await click(sparkle());
    await settle({ status: 409, body: { error: "stale", message: "stale" } });
    assert.equal(status()?.textContent, "");

    // The turn moved on while the model wrote: the late answer lands nowhere.
    const landed = replaced.length;
    await click(sparkle());
    events.push(...turn("A newer answer that failed the build.").map((event) => (
      { ...event, seq: event.seq + 10 } as SessionEvent
    )));
    await settle({ status: 200, body: { draft: "Late.", atSeq: 2 } });
    assert.equal(replaced.length, landed, "a draft for an older turn is dropped");
  } finally {
    await view.unmount();
    resetComposerDraftForTests();
  }

  // The composer switched chats while the model wrote.
  resetComposerDraftForTests();
  const switched = await mount(hostFor(turn(MANY)), "draft-switched");
  try {
    publishComposerDraft(draftContext("some-other-chat", "", replaced));
    await click(switched.container.querySelector(".callout-head-actions .callout-ask"));
    const before = replaced.length;
    await settle({ status: 200, body: { draft: "Wrong chat.", atSeq: 2 } });
    assert.equal(replaced.length, before, "a draft for another chat is dropped");
  } finally {
    await switched.unmount();
    resetComposerDraftForTests();
  }
});

test("the sparkle is disabled when no item is open, and a draft offer says so", async () => {
  const events = turn("Please restart the server after pulling.");
  const view = await mount(hostFor(events), "draft-disabled");
  const sparkle = () => view.container.querySelector<HTMLButtonElement>(".callout-head-actions .callout-ask");
  try {
    assert.equal(sparkle()?.disabled, false);
    await click(row(view.container, "action")?.querySelector(".callout-check input"));
    assert.equal(sparkle()?.disabled, true, "nothing open, nothing to ask the model");
  } finally {
    await view.unmount();
  }
});

test("without a composer draft seam the draft still reaches the composer as an insert", async () => {
  const inserted: string[] = [];
  resetComposerDraftForTests();
  const view = await mount(hostFor(turn(MANY), [], inserted), "draft-insert");
  try {
    await click(view.container.querySelector(".callout-head-actions .callout-ask"));
    await settle({ status: 200, body: { draft: "Please fix the typecheck.", atSeq: 2 } });
    assert.deepEqual(inserted, ["Please fix the typecheck."]);
  } finally {
    await view.unmount();
  }
});
