// A press on the composer mic never ends in nothing: without a setup it asks
// first, and an engine that cannot hear is explained in plain words with the
// one thing that helps. The rules are pure; the mounted test drives the real
// mic widget, its popover and focus.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { act } from "react";
import { Window } from "happy-dom";
import type { SlotRegistration, WebPackageHost, WidgetPlugin } from "@polyth/web-sdk";
import type { VoiceGuideView } from "../src/browser.ts";
import {
  listenProblem, micBlocker, micSetupContent, readableGuide, voiceNotSetUp,
} from "../widgets/micSetup.ts";
import { en } from "../src/i18n/en.ts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const catalog = {
  schema: 1,
  revision: 3,
  updated: "2026-11-01",
  offers: [
    {
      id: "listen.local", role: "listen", label: "Nemotron", vendor: "NVIDIA", placement: "computer",
      needs: { downloadBytes: 100 }, apply: { kind: "listen", provider: "local-nemotron", localModel: "model-a" },
    },
    {
      id: "listen.cloud", role: "listen", label: "Scribe", vendor: "ElevenLabs", placement: "cloud",
      needs: { key: { slot: "elevenlabs", url: "https://example.invalid" } },
      apply: { kind: "listen", provider: "elevenlabs" },
    },
  ],
};

const guide = (patch: {
  listen?: string | null; ready?: boolean; keyed?: string[]; installed?: string[];
  runtime?: "ready" | "available" | "unsupported"; downloads?: VoiceGuideView["downloads"];
} = {}): VoiceGuideView => ({
  catalog: catalog as unknown as VoiceGuideView["catalog"],
  source: "bundled",
  checkedAt: null,
  environment: {
    runtime: patch.runtime ?? "ready", memoryMb: 16_000,
    keyed: patch.keyed ?? [], installedModels: patch.installed ?? [], installedVoices: [],
  },
  selection: {
    listen: patch.listen === undefined ? "listen.cloud" : patch.listen,
    listenLabel: patch.listen === "listen.local" ? "Nemotron" : "Scribe",
    listenReady: patch.ready ?? false,
    listenLive: true, speakServer: null,
  },
  downloads: patch.downloads ?? [],
});

const dead = { engineAvailable: false, deviceFallback: false };
const t = (key: string, values: Record<string, string | number> = {}) =>
  (en as Record<string, string>)[key]!.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));

test("voice counts as not set up only while nothing was chosen and nothing can hear", () => {
  assert.equal(voiceNotSetUp(guide(), undefined), true);
  assert.equal(voiceNotSetUp(guide(), 3), false, "a person who chose once is not asked to set up again");
  assert.equal(voiceNotSetUp(guide({ ready: true }), undefined), false, "an engine that hears needs no setup");
  assert.deepEqual(micBlocker(guide(), undefined, { engineAvailable: false, deviceFallback: true }), { kind: "not-set-up" },
    "a device recognizer does not skip the question");
  assert.equal(micBlocker(null, undefined, dead), null, "an unreadable guide changes nothing");
  assert.equal(readableGuide({ available: false }), null);
  assert.ok(readableGuide(guide()));
});

test("only problems a person can act on are explained, and only where nothing else would hear", () => {
  assert.deepEqual(micBlocker(guide(), 3, dead), { kind: "key", engine: "Scribe" });
  assert.equal(micBlocker(guide(), 3, { engineAvailable: true, deviceFallback: false }), null);
  assert.equal(micBlocker(guide(), 3, { engineAvailable: false, deviceFallback: true }), null,
    "a working fallback keeps dictating");
  assert.equal(listenProblem(guide({ ready: true })), null);
  assert.equal(listenProblem(guide({ keyed: ["listen.cloud"] })), null, "a failure with its key present stays as it is");
  assert.equal(listenProblem(guide({ listen: null })), null, "a hand-made setup is not guessed about");
  assert.deepEqual(listenProblem(guide({ listen: "listen.local" })), { kind: "model", engine: "Nemotron" });
  assert.deepEqual(listenProblem(guide({ listen: "listen.local", installed: ["model-a"], runtime: "available" })),
    { kind: "model", engine: "Nemotron" });
  assert.equal(listenProblem(guide({ listen: "listen.local", runtime: "unsupported" })), null);
  const downloading = guide({
    listen: "listen.local",
    downloads: [
      { kind: "model", id: "model-a", state: "downloading", downloadedBytes: 43, totalBytes: 100 },
      { kind: "voice", id: "other", state: "downloading", downloadedBytes: 0, totalBytes: 900 },
    ],
  });
  assert.deepEqual(listenProblem(downloading), { kind: "downloading", engine: "Nemotron", percent: 43 });
  const unknown = guide({
    listen: "listen.local",
    downloads: [{ kind: "runtime", id: "1", state: "downloading", downloadedBytes: 5, totalBytes: 0 }],
  });
  assert.deepEqual(listenProblem(unknown), { kind: "downloading", engine: "Nemotron", percent: null });
  const failed = guide({
    listen: "listen.local",
    downloads: [{ kind: "model", id: "model-a", state: "failed", downloadedBytes: 1, totalBytes: 100 }],
  });
  assert.deepEqual(listenProblem(failed), { kind: "model", engine: "Nemotron" });
});

test("the popover offers setup and the device recognizer only where each exists", () => {
  const ids = (canConfigure: boolean, canStartNow: boolean) =>
    micSetupContent({ kind: "not-set-up" }, { canConfigure, canStartNow }, t).actions.map((action) => action.id);
  assert.deepEqual(ids(true, true), ["setup", "start"]);
  assert.deepEqual(ids(true, false), ["setup"]);
  assert.deepEqual(ids(false, true), ["start"]);
  assert.deepEqual(ids(false, false), []);
  assert.equal(micSetupContent({ kind: "not-set-up" }, { canConfigure: false, canStartNow: false }, t).body,
    "Open Polyth on your computer to set up voice.");
  assert.doesNotMatch(micSetupContent({ kind: "not-set-up" }, { canConfigure: true, canStartNow: false }, t).body,
    /start now/);
});

test("engine problems read as plain words with one action, or ask the owner", () => {
  const own = { canConfigure: true, canStartNow: false };
  const guest = { canConfigure: false, canStartNow: false };
  const cases = [
    [{ kind: "key", engine: "Scribe" }, "Listening needs a key", "Add key"],
    [{ kind: "model", engine: "Nemotron" }, "Listening needs a download", "Open voice setup"],
    [{ kind: "downloading", engine: "Nemotron", percent: 43 }, "Voice is getting ready · 43%", "Open voice setup"],
    [{ kind: "downloading", engine: "Nemotron", percent: null }, "Voice is getting ready", "Open voice setup"],
  ] as const;
  for (const [blocker, title, action] of cases) {
    const shown = micSetupContent(blocker, own, t);
    assert.equal(shown.title, title);
    assert.ok(shown.body.includes(blocker.engine));
    // A missing key is typed on the Listening page; the rest opens setup.
    assert.deepEqual(shown.actions, [{ id: blocker.kind === "key" ? "key" : "setup", label: action }]);
    assert.equal(shown.note, null);
    const readOnly = micSetupContent(blocker, guest, t);
    assert.deepEqual(readOnly.actions, [], "no button where nothing can be changed");
    assert.equal(readOnly.note, "Ask the owner");
  }
});

test("the composer mic asks before capturing, starts the device recognizer on request and returns focus", async () => {
  const { installVoice, toggleDictation } = await import("../widgets/voice.tsx");
  const widgets: WidgetPlugin[] = [];
  const opened: unknown[][] = [];
  const host = {
    slots: { register: (_definition: SlotRegistration) => () => {} },
    widgets: { registerPlugin: (plugin: WidgetPlugin) => { widgets.push(plugin); return () => {}; } },
    navigation: { openSettingsPage: (...args: unknown[]) => { opened.push(args); } },
  } as unknown as WebPackageHost;
  const dispose = installVoice(host);
  const dom = new Window({ width: 1280, height: 800 });
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    CustomEvent: dom.CustomEvent,
    Event: dom.Event,
    Node: dom.Node,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    MutationObserver: dom.MutationObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 1) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
  let started = 0;
  class FakeRecognition {
    lang = "";
    continuous = false;
    interimResults = false;
    onresult = null;
    onerror = null;
    onend: (() => void) | null = null;
    start() { started++; }
    stop() { this.onend?.(); }
    abort() {}
  }
  Object.defineProperty(dom, "SpeechRecognition", { value: FakeRecognition, configurable: true });
  let current = guide();
  let configurable = true;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.startsWith("/api/voice/guide")) return Response.json(current);
    if (path.startsWith("/api/settings/voice")) {
      return configurable ? Response.json({}) : Response.json({ error: "forbidden" }, { status: 403 });
    }
    return Response.json({ available: false, providers: [] });
  }) as typeof fetch;
  const { createRoot } = await import("react-dom/client");
  const container = dom.document.createElement("div");
  container.className = "composer-rail";
  dom.document.body.appendChild(container);
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const mount = async () => {
    const root = createRoot(container as unknown as HTMLElement);
    await act(async () => { root.render(widgets[0]!.widgets![0]!.render({} as never)); });
    await settle();
    return root;
  };
  const mic = () => dom.document.querySelector(".mic-btn") as unknown as HTMLButtonElement;
  const popover = () => dom.document.querySelector(".mic-setup") as unknown as HTMLElement | null;
  const actions = () => [...dom.document.querySelectorAll("[data-mic-setup]")] as unknown as HTMLButtonElement[];
  const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); await settle(); };
  let root = await mount();
  try {
    await click(mic());
    assert.equal(started, 0, "nothing is captured before the question");
    assert.ok(popover());
    assert.match(popover()!.textContent ?? "", /Voice isn’t set up yet/);
    assert.deepEqual(actions().map((button) => button.dataset.micSetup), ["setup", "start"]);
    assert.equal(dom.document.activeElement === (actions()[0] as unknown), true, "focus is on Set up voice");
    await act(async () => {
      dom.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    assert.equal(popover() === null, true, "Escape closes it");
    assert.equal(dom.document.activeElement === (mic() as unknown), true, "and focus returns to the mic");

    await click(mic());
    await click(actions()[0]!);
    assert.deepEqual(opened, [["voice", { sectionId: "setup" }]]);
    assert.equal(popover() === null, true);
    assert.equal(started, 0);

    // The shortcut explains too, and "Start now" uses this device.
    await act(async () => { assert.equal(toggleDictation(), true); });
    await settle();
    assert.equal(started, 0);
    await click(actions()[1]!);
    assert.equal(started, 1, "Start now starts the device recognizer");
    assert.equal(mic().getAttribute("aria-pressed"), "true");
    await click(mic());
    assert.equal(mic().getAttribute("aria-pressed"), "false");
    // Start now is a choice: the next press dictates instead of asking again.
    await click(mic());
    assert.equal(popover() === null, true);
    assert.equal(started, 2);
    assert.equal(mic().getAttribute("aria-pressed"), "true");
    await click(mic());
    assert.equal(mic().getAttribute("aria-pressed"), "false");
    assert.equal(started, 2);
    await act(async () => { root.unmount(); });

    // A device that cannot change the server may still start its recognizer.
    const { setVoicePrefs } = await import("../widgets/voice.tsx");
    setVoicePrefs({ guideRevision: undefined });
    configurable = false;
    root = await mount();
    await click(mic());
    assert.equal(started, 2, "asking again does not capture");
    assert.deepEqual(actions().map((button) => button.dataset.micSetup), ["start"]);
    assert.match(popover()!.textContent ?? "", /Open Polyth on your computer/);
    await click(actions()[0]!);
    assert.equal(started, 3);
    await click(mic());
    await act(async () => { root.unmount(); });

    // No recognizer and no key: plain words instead of the provider's reason.
    delete (dom as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
    Object.defineProperty(dom, "SpeechRecognition", { value: undefined, configurable: true });
    configurable = true;
    setVoicePrefs({ guideRevision: 3 });
    root = await mount();
    assert.equal(mic().disabled, false, "the mic stays pressable so it can explain");
    assert.equal(mic().title, "Listening needs a key");
    await click(mic());
    assert.match(popover()!.textContent ?? "", /Listening needs a key/);
    assert.deepEqual(actions().map((button) => button.textContent), ["Add key"]);
    await click(actions()[0]!);
    assert.deepEqual(opened.at(-1), ["voice", { sectionId: "listening" }], "the key is typed on the Listening page");
    await click(mic());
    assert.match(popover()!.textContent ?? "", /Listening needs a key/);

    // An engine switched in the voice window is picked up without a remount.
    current = guide({ ready: true });
    await act(async () => { dom.dispatchEvent(new dom.CustomEvent("polyth:voice-engine-changed")); });
    await settle();
    assert.equal(popover() === null, true, "a solved problem takes its popover along");
    assert.notEqual(mic().title, "Listening needs a key");
    await act(async () => { root.unmount(); });

    // A ready engine is never interrupted by the popover.
    current = guide({ ready: true });
    Object.defineProperty(dom, "SpeechRecognition", { value: FakeRecognition, configurable: true });
    root = await mount();
    await click(mic());
    assert.equal(popover() === null, true);
    assert.equal(started, 4);
    await click(mic());
    setVoicePrefs({ guideRevision: undefined });
  } finally {
    await act(async () => { root.unmount(); });
    globalThis.fetch = originalFetch;
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    await dom.happyDOM.close();
    dispose();
  }
});
