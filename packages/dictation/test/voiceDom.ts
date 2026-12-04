// A mounted Settings → Voice over a scripted server, for the destination's
// tests. Import before anything that renders: it registers the TSX loader.
import { register } from "node:module";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import {
  VOICE_ENDPOINT_HOSTS,
  parseVoiceCatalog,
  type VoiceGuideView,
} from "@polyth/dictation";
import { localModelCatalog } from "../src/localModelCatalog.ts";
import { localVoiceCatalog } from "../src/localVoiceCatalog.ts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

export const catalog = parseVoiceCatalog(JSON.parse(readFileSync(new URL("../catalog/voice-catalog.json", import.meta.url), "utf8")), {
  hosts: VOICE_ENDPOINT_HOSTS,
  localModels: localModelCatalog().map((model) => model.id),
  localVoices: localVoiceCatalog().map((voice) => voice.id),
}).catalog;

export const guideView = (patch: Partial<VoiceGuideView> = {}): VoiceGuideView => ({
  catalog,
  source: "bundled",
  checkedAt: null,
  environment: { runtime: "ready", memoryMb: 16_000, keyed: [], installedModels: [], installedVoices: [] },
  selection: { listen: "listen.nemotron", listenLabel: "Nemotron Streaming", listenReady: true, listenLive: true, speakServer: null },
  downloads: [],
  ...patch,
});

export interface Sent {
  method: string;
  path: string;
  body: unknown;
}

export interface Script {
  view: VoiceGuideView;
  /** False answers the server settings as a paired device is answered. */
  configurable?: boolean;
  /** What applying a choice answers; the current view by default. */
  apply?: (body: { offer: string; languages: string[]; key?: string; region?: string }) => VoiceGuideView & { prefs: object };
  dictation?: Record<string, unknown>;
  tts?: Record<string, unknown>;
  /** What `/api/voice/guide/usage?vendor=` answers; `none` by default. */
  usage?: (vendor: string) => unknown;
  capability?: Record<string, unknown>;
  /** What `/api/dictation/models` answers; no models by default. */
  models?: () => { models: unknown[]; freeBytes?: number };
}

export interface Mounted {
  container: HTMLElement;
  sent: Sent[];
  script: Script;
  settle(ms?: number): Promise<void>;
  click(element: Element | null | undefined): Promise<void>;
  button(name: RegExp, scope?: Element): HTMLButtonElement | undefined;
  type(input: Element, value: string): Promise<void>;
  /** Opens a host Select by its accessible name and takes an option. */
  choose(name: string, option: RegExp): Promise<void>;
  text(): string;
  view(): string | null;
  render(props: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

export async function mountVoice(script: Script, props: Record<string, unknown> = {}, prefs: Record<string, unknown> = {}): Promise<Mounted> {
  const dom = new Window({ url: "http://polyth.test/" });
  dom.localStorage.setItem("polyth.voice", JSON.stringify(prefs));
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    localStorage: dom.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  for (const name of ["HTMLElement", "Element", "Node", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver", "CustomEvent", "KeyboardEvent"] as const) {
    const value = (dom as unknown as Record<string, unknown>)[name];
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: typeof value === "function" && /^(getComputedStyle|requestAnimationFrame|cancelAnimationFrame)$/.test(name)
        ? (value as (...args: unknown[]) => unknown).bind(dom) : value,
    });
  }
  const sent: Sent[] = [];
  const originalFetch = globalThis.fetch;
  const answer = (payload: unknown, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://polyth.test");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (method !== "GET") sent.push({ method, path: url.pathname, body });
    if (url.pathname === "/api/voice/guide" || url.pathname === "/api/voice/guide/refresh") return answer(script.view);
    if (url.pathname === "/api/voice/guide/apply") {
      const result = script.apply?.(body as { offer: string; languages: string[]; key?: string; region?: string }) ?? { ...script.view, prefs: {} };
      const { prefs: _prefs, ...view } = result;
      script.view = view;
      return answer(result);
    }
    if (url.pathname === "/api/settings/voice") {
      return script.configurable === false ? answer({ error: "forbidden" }, 403)
        : answer({ stt: { baseUrl: "", model: "", language: "", apiKeyEnv: "" }, tts: { ...script.tts }, dictation: { provider: "local-nemotron", ...script.dictation }, storedKeys: [] });
    }
    if (url.pathname === "/api/voice/guide/usage") {
      const vendor = url.searchParams.get("vendor") ?? "";
      return answer(script.usage?.(vendor) ?? { vendor, state: "none" });
    }
    if (url.pathname === "/api/voice/providers") return answer({ providers: [] });
    if (url.pathname === "/api/dictation/models") return answer(script.models?.() ?? { models: [] });
    if (url.pathname === "/api/dictation/runtime" || url.pathname.startsWith("/api/dictation/models/")) return answer({ ok: true });
    if (url.pathname === "/api/dictation/capability") return answer({ available: true, ...script.capability });
    if (url.pathname === "/api/tts/voices") return answer({ runtime: { state: "installed" }, voices: [] });
    return answer({ error: "not-found" }, 404);
  }) as typeof fetch;

  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { default: VoicePage } = await import("../widgets/VoicePage.tsx");
  const { replaceVoicePrefs } = await import("../widgets/voice.tsx");
  const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");
  replaceVoicePrefs(prefs);
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const settle = (ms = 0) => act(async () => {
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const element = container as unknown as HTMLElement;
  const mounted: Mounted = {
    container: element,
    sent,
    script,
    settle,
    async click(target) {
      if (!target) throw new Error(`nothing to click in: ${element.textContent}`);
      await act(async () => { (target as HTMLButtonElement).click(); });
      await settle();
    },
    button: (name, scope = element) => [...scope.querySelectorAll("button")]
      .find((button) => name.test(button.textContent ?? "") || name.test(button.getAttribute("aria-label") ?? "")),
    async type(input, value) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
      });
    },
    async choose(name, option) {
      const chip = [...element.querySelectorAll("button.picker-chip")]
        .find((button) => (button.getAttribute("aria-label") ?? "").startsWith(name));
      await mounted.click(chip);
      const found = [...dom.document.querySelectorAll('[role="option"]')]
        .find((item) => option.test(item.textContent ?? ""));
      await mounted.click(found as unknown as Element);
    },
    text: () => element.textContent ?? "",
    view: () => element.querySelector("[data-voice-view]")?.getAttribute("data-voice-view") ?? null,
    async render(next) {
      await act(async () => { root.render(createElement(VoicePage, next)); });
      await settle();
    },
    async close() {
      await act(async () => { root.unmount(); });
      // The settings document outlives the page; each mount reads its own server.
      resetSettingsAutosaveForTest();
      globalThis.fetch = originalFetch;
      await dom.happyDOM.close();
    },
  };
  await mounted.render(props);
  return mounted;
}
