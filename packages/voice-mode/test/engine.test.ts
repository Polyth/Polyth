// The voice window's engine line: what it says for a local, a device and an
// online engine, which choices its menu offers, what a switch does, and that a
// device which cannot change the server only reads it. The settings content
// that belongs beside it is mounted here too.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { act, createElement } from "react";
import { Window } from "happy-dom";
import type { VoiceGuideView } from "@polyth/dictation";
import type { VoiceModeController, VoiceModeSnapshot } from "../widgets/controller.ts";
import type { VoiceEngineSource } from "../widgets/engine.ts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ width: 1280, height: 800 });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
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
test.after(async () => { await dom.happyDOM.close(); });

const { engineChoices, engineInUse, engineLineText } = await import("../widgets/engine.ts");
const { voiceModeStrings } = await import("../src/strings.ts");
const strings = voiceModeStrings("en");

const offer = (id: string, label: string, vendor: string, placement: "computer" | "device" | "cloud", apply: object, extra: object = {}) => ({
  id, role: "listen", label, vendor, placement, apply: { kind: "listen", ...apply },
  languages: ["*"], strong: [], weak: [], except: [], autoLanguage: true, mixed: false, live: true,
  speed: 2, quality: 2, cost: { kind: "free" }, privacy: { keeps: "nothing", trains: "no" }, needs: {},
  status: "listed", checked: "2026-11-01", sources: [], ...extra,
});

const offers = [
  offer("listen.local", "Nemotron", "NVIDIA", "computer", { provider: "local-nemotron", localModel: "model-a" }),
  offer("listen.cloud", "Realtime", "Speechmatics", "cloud", { provider: "speechmatics" },
    { needs: { key: { slot: "speechmatics", url: "https://example.invalid" } } }),
  offer("listen.nokey", "Scribe", "ElevenLabs", "cloud", { provider: "elevenlabs" },
    { needs: { key: { slot: "elevenlabs", url: "https://example.invalid" } } }),
  offer("listen.browser", "Browser recognition", "This device", "device", { provider: "web-speech" }),
];

const view = (listen: string | null, ready = true): VoiceGuideView => ({
  catalog: { schema: 1, revision: 1, updated: "2026-11-01", offers } as unknown as VoiceGuideView["catalog"],
  source: "bundled",
  checkedAt: null,
  environment: {
    runtime: "ready", memoryMb: 32_000, keyed: ["listen.cloud"], installedModels: ["model-a"], installedVoices: [],
  },
  selection: {
    listen,
    listenLabel: offers.find((candidate) => candidate.id === listen)?.label ?? "My server",
    listenReady: ready,
    listenLive: ready,
    speakServer: null,
  },
  downloads: [],
});

const facts = (listen: string | null, patch: Partial<Parameters<typeof engineInUse>[0]> = {}) => ({
  view: view(listen),
  canConfigure: true,
  device: { deviceListening: "device" as const, deviceVoices: [] },
  recognition: "dictation" as const,
  route: "server" as const,
  routeOnDevice: false,
  onDeviceSpeech: true,
  ...patch,
});

const line = (listen: string | null, patch: Partial<Parameters<typeof engineInUse>[0]> = {}) => {
  const engine = engineInUse(facts(listen, patch), strings);
  return engine ? engineLineText(engine, strings) : null;
};

test("the line names the engine and where the audio goes", () => {
  assert.equal(line("listen.local"), "Nemotron · on this computer");
  assert.equal(line("listen.local", { canConfigure: false }), "Nemotron · on your computer");
  assert.equal(line("listen.cloud"), "Realtime · online · audio goes to Speechmatics");
  assert.equal(line("listen.browser", { route: "browser", routeOnDevice: true }),
    "This device’s recognizer · on this device");
  assert.equal(line("listen.browser", { route: "browser" }),
    "This device’s recognizer · online · audio goes to your browser’s speech service",
    "a browser recognizer that sends audio out never reads as local");
  assert.equal(line("listen.cloud", { route: "browser", routeOnDevice: true }),
    "This device’s recognizer · on this device", "a fallback is named instead of the selected engine");
  assert.equal(line("listen.local", { route: null, recognition: "browser" }), "This device’s recognizer · on this device");
  assert.equal(line("listen.local", { route: null, recognition: "browser", onDeviceSpeech: false }),
    "This device’s recognizer · online · audio goes to your browser’s speech service");
  assert.equal(line(null), "My server", "a hand-made setup gets no guessed whereabouts");
  assert.equal(line("listen.local", { view: view("listen.local", false) }), null,
    "a server route while the engine cannot hear is something unnamed");
});

test("the menu lists the ready choices with where each sends audio", () => {
  const choices = engineChoices(facts("listen.local"),
    { languages: ["en"], mixed: false, privacy: "free", priority: "balanced" }, "listen.local", strings);
  const byOffer = Object.fromEntries(choices.map((choice) => [choice.offer, choice]));
  assert.deepEqual(Object.keys(byOffer).sort(), ["listen.browser", "listen.cloud", "listen.local"],
    "a choice that still needs a key is not offered");
  assert.equal(byOffer["listen.local"]!.detail, "On this computer · audio stays here");
  assert.equal(byOffer["listen.local"]!.checked, true);
  assert.equal(byOffer["listen.cloud"]!.detail, "Online · audio goes to Speechmatics");
  assert.equal(byOffer["listen.browser"]!.label, "This device’s recognizer");
  assert.equal(byOffer["listen.browser"]!.detail, "On this device · free");
  assert.equal(choices.filter((choice) => choice.checked).length, 1);
});

const snapshot: VoiceModeSnapshot = {
  phase: "listening", agent: "idle", userText: "check the build", assistantText: "", tool: null, action: null,
  error: null, notice: null, muted: false, immersive: false, route: "server", sessionId: "s1",
};

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

async function mountHost(source: VoiceEngineSource) {
  const calls: string[] = [];
  const controller = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    stop: () => calls.push("stop"),
    primary: () => {},
    toggleMute: () => calls.push("mute"),
    stopAgent: () => {},
    setImmersive: () => {},
    refreshRoutes: () => calls.push("refreshRoutes"),
    notice: (text: string) => calls.push(`notice:${text}`),
  } as unknown as VoiceModeController;
  const { VoiceModeHost } = await import("../widgets/VoiceModeLayer.tsx");
  const { createRoot } = await import("react-dom/client");
  const mount = dom.document.createElement("div");
  dom.document.body.appendChild(mount);
  const root = createRoot(mount as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(VoiceModeHost, {
      controller, strings, sessionTitle: () => "", activeSessionId: () => "s1", bargeIn: () => true,
      commands: () => null, engine: source, priority: 1,
    }));
  });
  await settle();
  return {
    calls,
    close: async () => { await act(async () => { root.unmount(); }); mount.remove(); },
  };
}

const source = (patch: Partial<VoiceEngineSource> = {}, calls: string[] = []): VoiceEngineSource => ({
  load: async () => view("listen.local"),
  canConfigure: async () => true,
  device: async () => ({ deviceListening: "device", deviceVoices: [] }),
  needs: () => ({ languages: ["en", "uk"], mixed: false, privacy: "free", priority: "balanced" }),
  onDeviceSpeech: () => true,
  recognition: () => "dictation",
  apply: async (id, languages) => { calls.push(`apply:${id}:${languages.join(",")}`); return view(id); },
  switched: () => calls.push("switched"),
  openSettings: () => calls.push("settings"),
  ...patch,
});

const engineElement = () => dom.document.querySelector(".voice-engine") as unknown as HTMLElement | null;
const menuItems = () => [...dom.document.querySelectorAll('[role^="menuitem"]')] as unknown as HTMLElement[];
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); await settle(); };

test("choosing in the dock menu applies the offer and moves the conversation to it", async () => {
  const sourceCalls: string[] = [];
  const host = await mountHost(source({}, sourceCalls));
  try {
    const trigger = engineElement()!;
    assert.equal(trigger.tagName, "BUTTON");
    assert.equal(trigger.getAttribute("aria-haspopup"), "menu");
    assert.equal(trigger.textContent, "Nemotron · on this computer");
    assert.equal(dom.document.querySelector(".voice-caption")?.textContent, "Youcheck the build",
      "the person's words stay beside the engine line");
    await click(trigger);
    const items = menuItems();
    assert.match(dom.document.body.textContent ?? "", /Listening with/);
    assert.deepEqual(items.map((item) => item.getAttribute("role")),
      ["menuitemradio", "menuitemradio", "menuitemradio", "menuitem"]);
    const cloud = items.find((item) => item.textContent?.includes("Speechmatics"))!;
    assert.equal(cloud.getAttribute("aria-checked"), "false");
    await act(async () => {
      cloud.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "m", bubbles: true }) as unknown as Event);
    });
    assert.deepEqual(host.calls, [], "keys typed in the menu never reach the conversation");
    await click(cloud);
    assert.deepEqual(sourceCalls, ["apply:listen.cloud:en,uk", "switched"]);
    assert.deepEqual(host.calls, ["refreshRoutes"]);
    assert.equal(engineElement()!.textContent, "Realtime · online · audio goes to Speechmatics");
    await click(engineElement()!);
    await click(menuItems().at(-1)!);
    assert.equal(sourceCalls.at(-1), "settings");
  } finally {
    await host.close();
  }
});

test("a refused switch says so and leaves the engine as it was", async () => {
  const host = await mountHost(source({ apply: async () => { throw new Error("403"); } }));
  try {
    await click(engineElement()!);
    await click(menuItems().find((item) => item.textContent?.includes("Speechmatics"))!);
    assert.deepEqual(host.calls, ["notice:Couldn’t switch to Realtime"]);
    assert.equal(engineElement()!.textContent, "Nemotron · on this computer");
  } finally {
    await host.close();
  }
});

test("a device that cannot configure reads the line; an unreadable guide shows nothing", async () => {
  const reader = await mountHost(source({ canConfigure: async () => false }));
  try {
    assert.equal(engineElement()!.tagName, "P");
    assert.equal(engineElement()!.textContent, "Nemotron · on your computer");
    assert.equal(engineElement()!.querySelector("button") === null, true);
  } finally {
    await reader.close();
  }
  const blind = await mountHost(source({ load: async () => { throw new Error("404"); } }));
  try {
    assert.equal(engineElement() === null, true);
  } finally {
    await blind.close();
  }
});

test("conversation settings are stations of one-line Select rows with the response time as the foot", async () => {
  const { default: VoiceModeSettings } = await import("../widgets/VoiceModeSettings.tsx");
  const { setVoiceModePrefs, getVoiceModePrefs } = await import("../widgets/prefsStore.ts");
  const { defaultCommandPhrases } = await import("../src/commands.ts");
  const { createRoot } = await import("react-dom/client");
  const mount = dom.document.createElement("div");
  dom.document.body.appendChild(mount);
  const root = createRoot(mount as unknown as HTMLElement);
  const turn = { pause: 700, recognition: 200, sending: 100, agent: 300, voice: 100, total: 1_400 };
  const list = [{ ...turn, total: 2_400 }, turn];
  setVoiceModePrefs({ turnTaking: "manual" });
  try {
    await act(async () => {
      root.render(createElement(VoiceModeSettings, {
        strings,
        openSmallModelSettings: () => {},
        loadNarrationStatus: async () => null,
        commandPhrases: () => defaultCommandPhrases(["en"]),
        latency: { get: () => list as never, subscribe: () => () => {} },
      }));
    });
    const row = (id: string) => mount.querySelector(`[data-settings-item="${id}"]`) as unknown as HTMLElement | null;
    const trigger = (id: string) => row(id)!.querySelector("button") as unknown as HTMLButtonElement;
    for (const id of ["turn-taking", "pause", "barge-in", "recognition", "presentation", "thoughts", "cadence", "narrator"]) {
      assert.equal(row(`voice-mode.${id}`)!.querySelectorAll("button").length, 1, `${id} is one Select`);
    }
    assert.equal(trigger("voice-mode.pause").disabled, true, "the pause has no effect when a tap sends");
    assert.equal(trigger("voice-mode.thoughts").disabled, false);
    assert.equal(row("voice-mode.voice") === null, true);
    // The stations stand in turn order, from waiting to the reply.
    const stations = [...mount.querySelectorAll("[data-voice-role]")];
    assert.deepEqual(stations.map((station) => station.getAttribute("data-voice-role")), ["waiting", "speak", "works", "commands", "screen"]);
    assert.deepEqual(stations.map((station) => station.querySelector(".vp-st-title")?.textContent),
      [strings.stationWaiting, strings.stationSpeak, strings.whileWorking, strings.commands, strings.stationScreen]);
    assert.equal(mount.querySelectorAll("h3").length, 0, "the page has stations, not section headings");
    const footer = row("voice-mode.latency")!;
    assert.match(footer.textContent ?? "", /Last reply in 1[.,]4 s · average 1[.,]9 s/);
    assert.match(footer.textContent ?? "", /Pause 0[.,]7 s · recognition 0[.,]2 s/, "the breakdown is a line, not a tooltip");

    await click(trigger("voice-mode.turn-taking"));
    const auto = [...dom.document.querySelectorAll('[role="option"], [role^="menuitem"]')]
      .find((item) => item.textContent?.includes(strings.turnAuto)) as unknown as HTMLElement;
    await click(auto);
    assert.equal(getVoiceModePrefs().turnTaking, "auto", "the Select writes the same preference");
    assert.equal(trigger("voice-mode.pause").disabled, false);
  } finally {
    await act(async () => { root.unmount(); });
    mount.remove();
  }
});

test("Start by voice teaches the phrase through the recognizer; approvals and status have their rows", async () => {
  const { default: VoiceModeSettings } = await import("../widgets/VoiceModeSettings.tsx");
  const { setVoiceModePrefs, getVoiceModePrefs } = await import("../widgets/prefsStore.ts");
  const { defaultCommandPhrases } = await import("../src/commands.ts");
  const { defaultApprovalPhrases } = await import("../src/approvals.ts");
  const { createRoot } = await import("react-dom/client");
  setVoiceModePrefs({ standby: "off", wakePhrases: [], approvals: "screen" });
  const heard = ["Hey, Polyth!", "hey polyth", "Hey Polly."];
  const noTurns: never[] = [];
  const asked: number[] = [];
  const render = async (check: () => Promise<unknown>) => {
    const mount = dom.document.createElement("div");
    dom.document.body.appendChild(mount);
    const root = createRoot(mount as unknown as HTMLElement);
    await act(async () => {
      root.render(createElement(VoiceModeSettings, {
        strings,
        openSmallModelSettings: () => {},
        loadNarrationStatus: async () => null,
        commandPhrases: () => defaultCommandPhrases(["en"]),
        latency: { get: () => noTurns, subscribe: () => () => {} },
        standbyCheck: check as never,
        hearPhrase: async () => { asked.push(1); return heard.shift() ?? ""; },
        approvalPhrases: () => defaultApprovalPhrases(["en"]),
      }));
    });
    const row = (id: string) => mount.querySelector(`[data-settings-item="${id}"]`) as unknown as HTMLElement | null;
    return { mount, root, row };
  };
  const pick = async (row: HTMLElement, label: string) => {
    await click(row.querySelector("button") as unknown as HTMLElement);
    const option = [...dom.document.querySelectorAll('[role="option"], [role^="menuitem"]')]
      .find((item) => item.textContent?.includes(label)) as unknown as HTMLElement;
    await click(option);
  };

  const online = await render(async () => ({ place: null, reason: "online" }));
  try {
    const standby = online.row("voice-mode.standby")!;
    assert.equal((standby.querySelector("button") as unknown as HTMLButtonElement).disabled, true, "refused on a cloud route");
    const waiting = online.mount.querySelector('[data-voice-role="waiting"]')!;
    assert.ok(waiting.textContent?.includes(strings.standbyUnavailable), "and says why, under the station title");
    assert.equal(online.row("voice-mode.latency"), null, "no response time until a turn was measured");
  } finally {
    await act(async () => { online.root.unmount(); });
    online.mount.remove();
  }

  const local = await render(async () => ({ place: "computer" }));
  try {
    assert.equal(local.row("voice-mode.standby-after") !== null, true);
    await pick(local.row("voice-mode.standby")!, strings.standbyWake);
    for (let index = 0; index < 5; index++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1)); });
    assert.equal(asked.length, 3, "the phrase is said three times");
    assert.deepEqual(getVoiceModePrefs().wakePhrases, ["hey polyth", "hey polly"], "kept as heard, normalized");
    assert.equal(getVoiceModePrefs().standby, "wake");
    const phrases = local.row("voice-mode.wake-phrases")!;
    assert.ok(phrases.textContent?.includes("hey polyth"), "teaching opens the wake phrase editor");
    const remove = [...phrases.querySelectorAll("button")].filter((button) => button.textContent === strings.wakeRemove);
    await click(remove[0] as unknown as HTMLElement);
    await click(remove[1] as unknown as HTMLElement);
    assert.deepEqual(getVoiceModePrefs().wakePhrases, []);
    assert.equal(getVoiceModePrefs().standby, "off", "no phrase, no standby");

    await click(local.mount.querySelector(".voice-cv-back") as unknown as HTMLElement);
    assert.equal(local.row("voice-mode.approvals")!.textContent?.includes(strings.approvalsHint), false, "the explanation is behind the help toggle");
    await click(local.mount.querySelector("button[aria-pressed]") as unknown as HTMLElement);
    assert.ok(local.row("voice-mode.approvals")!.textContent?.includes(strings.approvalsHint));
    assert.equal(local.row("voice-mode.approval.allow"), null, "phrases only when answering by voice");
    await pick(local.row("voice-mode.approvals")!, strings.approvalsVoice);
    assert.equal(getVoiceModePrefs().approvals, "voice");
    for (const id of ["allow", "deny", "repeat"]) assert.notEqual(local.row(`voice-mode.approval.${id}`), null, id);
    assert.notEqual(local.row("voice-mode.command.status"), null);
  } finally {
    await act(async () => { local.root.unmount(); });
    local.mount.remove();
    setVoiceModePrefs({ standby: "off", wakePhrases: [], approvals: "screen" });
  }
});

/** One stable list: a fresh array per read would make the store loop. */
const noTurnsYet: never[] = [];

test("Waiting is dimmed with the reason when standby cannot run, naming the engine", async () => {
  const { default: VoiceModeSettings } = await import("../widgets/VoiceModeSettings.tsx");
  const { defaultCommandPhrases } = await import("../src/commands.ts");
  const { createRoot } = await import("react-dom/client");
  const mount = dom.document.createElement("div");
  dom.document.body.appendChild(mount);
  const root = createRoot(mount as unknown as HTMLElement);
  try {
    await act(async () => {
      root.render(createElement(VoiceModeSettings, {
        strings, openSmallModelSettings: () => {}, loadNarrationStatus: async () => null,
        commandPhrases: () => defaultCommandPhrases(["en"]), latency: { get: () => noTurnsYet, subscribe: () => () => {} },
        standbyCheck: (async () => ({ place: null, reason: "online", engine: "Groq" })) as never,
      }));
    });
    const waiting = mount.querySelector('[data-voice-role="waiting"]')!;
    assert.ok(waiting.querySelector(".voice-cv-facts")?.textContent === "Needs listening that stays on your computer or device. Groq sends audio online, so this stays off.");
    const rows = [...waiting.querySelectorAll(".voice-cv-row")];
    assert.deepEqual(rows.map((r) => r.getAttribute("data-settings-item")), ["voice-mode.standby", "voice-mode.standby-after", "voice-mode.wake-phrases"]);
    for (const r of rows) {
      assert.ok(r.className.includes("is-off"), "dimmed");
      assert.equal((r.querySelector("button") as unknown as HTMLButtonElement).disabled, true);
    }
    assert.equal(waiting.querySelectorAll(".voice-cv-row.is-stack").length, 0, "the reason sits under the title, not under a row");
  } finally {
    await act(async () => { root.unmount(); });
    mount.remove();
  }
});

test("the help toggle reveals the hidden explanations; a consequence is always shown", async () => {
  const { default: VoiceModeSettings } = await import("../widgets/VoiceModeSettings.tsx");
  const { defaultCommandPhrases } = await import("../src/commands.ts");
  const { createRoot } = await import("react-dom/client");
  const mount = dom.document.createElement("div");
  dom.document.body.appendChild(mount);
  const root = createRoot(mount as unknown as HTMLElement);
  try {
    await act(async () => {
      root.render(createElement(VoiceModeSettings, {
        strings, openSmallModelSettings: () => {}, loadNarrationStatus: async () => null,
        commandPhrases: () => defaultCommandPhrases(["en"]), latency: { get: () => noTurnsYet, subscribe: () => () => {} },
      }));
    });
    const toggle = mount.querySelector("button[aria-pressed]") as unknown as HTMLButtonElement;
    assert.equal(toggle.getAttribute("aria-label"), strings.helpToggle);
    assert.equal(toggle.getAttribute("aria-pressed"), "false");
    assert.ok(mount.textContent?.includes(strings.bargeInHint), "the iPhone/iPad consequence is always on the page");
    assert.equal(mount.textContent?.includes(strings.pauseHint), false);
    assert.equal(mount.textContent?.includes(strings.whileWorkingHint), false);
    await click(toggle);
    assert.equal(toggle.getAttribute("aria-pressed"), "true");
    for (const text of [strings.pauseHint, strings.whileWorkingHint, strings.captionsHint, strings.commandSendNowHint]) {
      assert.ok(mount.textContent?.includes(text), text);
    }
    await click(toggle);
    assert.equal(mount.textContent?.includes(strings.pauseHint), false, "and hides them again");
  } finally {
    await act(async () => { root.unmount(); });
    mount.remove();
  }
});

test("a command's phrases open in an editor that holds Use default phrases", async () => {
  const { default: VoiceModeSettings } = await import("../widgets/VoiceModeSettings.tsx");
  const { setVoiceModePrefs, getVoiceModePrefs } = await import("../widgets/prefsStore.ts");
  const { defaultCommandPhrases, resolveCommandPhrases } = await import("../src/commands.ts");
  const { createRoot } = await import("react-dom/client");
  setVoiceModePrefs({ commands: true, commandPhrases: {} });
  const mount = dom.document.createElement("div");
  dom.document.body.appendChild(mount);
  const root = createRoot(mount as unknown as HTMLElement);
  const phrases = () => resolveCommandPhrases(getVoiceModePrefs().commandPhrases, ["en"]);
  try {
    await act(async () => {
      root.render(createElement(VoiceModeSettings, {
        strings, openSmallModelSettings: () => {}, loadNarrationStatus: async () => null,
        commandPhrases: phrases, latency: { get: () => noTurnsYet, subscribe: () => () => {} },
      }));
    });
    const row = (id: string) => mount.querySelector(`[data-settings-item="${id}"]`) as unknown as HTMLElement | null;
    const reset = () => [...mount.querySelectorAll("button")].find((button) => button.textContent === strings.resetCommands);
    assert.equal(reset(), undefined, "not on the page");
    assert.equal((row("voice-mode.commands")!.textContent), strings.commandsFact);
    assert.ok(row("voice-mode.command.send")!.textContent?.includes(defaultCommandPhrases(["en"]).send[0]!));
    await click(row("voice-mode.command.send")!.querySelector("button") as unknown as HTMLElement);
    assert.equal(mount.querySelector("[data-voice-role]"), null, "the editor replaces the page");
    assert.equal(mount.querySelector(".voice-cv-heading")?.textContent, strings.commandSend);
    assert.equal(reset(), undefined, "default phrases need no reset");
    const input = mount.querySelector("input") as unknown as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, "go ahead, ship it");
      input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    });
    await act(async () => { input.focus(); input.blur(); });
    assert.deepEqual(getVoiceModePrefs().commandPhrases.send, ["go ahead", "ship it"], "saved on blur");
    assert.deepEqual(Object.keys(getVoiceModePrefs().commandPhrases), ["send"]);
    await click(reset() as unknown as HTMLElement);
    assert.deepEqual(getVoiceModePrefs().commandPhrases, {}, "back to the language defaults");
    await click(mount.querySelector(".voice-cv-back") as unknown as HTMLElement);
    assert.ok(row("voice-mode.command.send"), "back on the page");
  } finally {
    await act(async () => { root.unmount(); });
    mount.remove();
    setVoiceModePrefs({ commandPhrases: {} });
  }
});
