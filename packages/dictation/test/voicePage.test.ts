// Settings → Voice → Engines against the real settings service and routes.
// Everything autosaves: each request carries the whole record plus its revision,
// a typed key is sent on blur/Enter and saved write-only (never on the device),
// the page then says the service is ready, and the key can be removed.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { createVoiceSettings } = await import("../../server/src/voice.ts");
const { ProviderRegistry } = await import("../src/providers.ts");
const { voiceRoutes } = await import("../src/serverEntry.ts");
type RouteRequest = import("../../server/src/http.ts").RouteRequest;

test("voice settings autosave; a typed read-aloud key is write-only and makes the service ready", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-voice-page-"));
  const file = join(dir, "voice.json");
  const voice = createVoiceSettings({ file, env: {} });
  voice.put({ tts: { provider: "elevenlabs", apiKeyEnv: "ELEVENLABS_API_KEY", voice: "JBFqnCBsd6RMkjVDRZzb" } });
  const routes = voiceRoutes({ voice, providers: new ProviderRegistry() });
  const bodies: string[] = [];

  const dom = new Window({ url: "http://polyth.test/" });
  dom.localStorage.setItem("polyth.voice", JSON.stringify({ ttsEngine: "server" }));
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    localStorage: dom.localStorage,
    // A confirmed save announces the change on the window.
    CustomEvent: dom.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://polyth.test");
    if (url.pathname === "/api/dictation/models") return new Response(JSON.stringify({ models: [] }));
    if (url.pathname === "/api/dictation/capability") return new Response(JSON.stringify({ available: false }));
    const method = init?.method ?? "GET";
    const raw = typeof init?.body === "string" ? init.body : "";
    if (raw) bodies.push(raw);
    let status = 404;
    let payload: unknown = { error: "not-found" };
    try {
      await routes({
        req: {}, res: {}, url, space: { userId: "usr_test" }, path: url.pathname, method,
        body: async () => (raw ? JSON.parse(raw) : {}),
        json: (code: number, body: unknown) => { status = code; payload = body; },
      } as unknown as RouteRequest);
    } catch (error) {
      const code = (error as { code?: string }).code;
      status = code === "conflict" ? 409 : 400;
      payload = { error: code, message: (error as Error).message };
    }
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { default: VoicePage } = await import("../widgets/VoicePage.tsx");
  const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  try {
    await act(async () => { root.render(createElement(VoicePage, { settingsTarget: { itemId: "voice.ttsEngine" } })); });
    await settle();

    const engineHint = () => container.querySelector('[data-settings-item="voice.ttsEngine"] .set-row-hint')?.textContent ?? "";
    const keyInput = () => container.querySelector(".voice-server-grid input[type=password]") as unknown as HTMLInputElement | null;
    const ttsForm = () => keyInput()!.closest(".voice-server-group")!.parentElement!;
    const field = (label: RegExp) => {
      const found = [...container.querySelectorAll(".voice-server-grid label")]
        .find((node) => label.test(node.textContent ?? ""));
      assert.ok(found, `expected the ${label} field`);
      return dom.document.getElementById(found.getAttribute("for")!) as unknown as HTMLInputElement;
    };
    const buttons = () => [...container.querySelectorAll("button")] as unknown as HTMLButtonElement[];
    const click = (button: HTMLButtonElement | undefined) => act(async () => {
      assert.ok(button, "expected the button");
      assert.equal(button.disabled, false);
      button.click();
    });
    /** Past the coalescing window, with the answer adopted. */
    const saved = async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
      await settle();
    };
    const type = (input: HTMLInputElement, text: string) => act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    });
    const leave = (input: HTMLInputElement) => act(async () => { input.blur(); });
    const lastBody = () => JSON.parse(bodies.at(-1)!);
    const outbox = () => Array.from({ length: dom.localStorage.length }, (_, i) =>
      dom.localStorage.getItem(dom.localStorage.key(i)!)).join("\n");
    const noSaveButton = () => {
      assert.equal(container.querySelector(".settings-save-bar"), null);
      assert.deepEqual(buttons().map((button) => button.textContent ?? "")
        .filter((text) => /^(save|apply|discard|revert|update)\b|settings\.parts\.(save|discard)/i.test(text)), []);
    };

    // Saved hosted service without a key: says the key is missing, not "unsaved".
    assert.match(engineHint(), /ttsKeyMissing|has no API key/);
    assert.doesNotMatch(engineHint(), /ttsServerSetup|Until it is saved/);
    assert.ok(keyInput(), "the read-aloud service offers an API key field");
    noSaveButton();

    // Typing sends nothing; leaving the field sends the whole record.
    const key = "sk_00112233445566778899aabbccddeeff00112233";
    await type(keyInput()!, key);
    await saved();
    assert.equal(bodies.length, 0);
    assert.doesNotMatch(outbox(), new RegExp(key));
    const revision = voice.get().revision;
    await leave(keyInput()!);
    assert.doesNotMatch(outbox(), new RegExp(key), "a key never reaches the outbox");
    await saved();

    assert.equal(bodies.length, 1);
    assert.deepEqual(Object.keys(lastBody()).sort(), ["dictation", "expectedRevision", "keys", "stt", "tts"]);
    assert.equal(lastBody().expectedRevision, revision);
    assert.equal(lastBody().tts.voice, "JBFqnCBsd6RMkjVDRZzb");
    assert.deepEqual(lastBody().keys, { "tts:elevenlabs": key });
    assert.equal(voice.resolveKey("tts"), key);
    assert.doesNotMatch(readFileSync(file, "utf8"), new RegExp(key));
    assert.equal(keyInput()!.value, "", "the key is never shown back");
    assert.match(keyInput()!.placeholder, /apiKeySavedPlaceholder|Saved/);
    assert.doesNotMatch(engineHint(), /ttsKeyMissing|has no API key/);
    assert.doesNotMatch(container.innerHTML, new RegExp(key));
    assert.doesNotMatch(outbox(), new RegExp(key));

    // A half-typed or impossible value stays on the device, with the reason.
    await type(field(/apiKeyVariable|API key variable/), "not a name");
    await leave(field(/apiKeyVariable|API key variable/));
    await saved();
    assert.equal(bodies.length, 1);
    assert.equal(field(/apiKeyVariable|API key variable/).value, "not a name");
    assert.ok(container.querySelector(".voice-server-grid [role=alert]"), "the field says what is wrong");

    // Another device changed the record meanwhile: merged by field and resent.
    const other = voice.get();
    voice.put({ stt: other.stt, tts: { ...other.tts, model: "eleven_turbo_v2_5" }, dictation: other.dictation });
    await type(field(/apiKeyVariable|API key variable/), "ELEVEN_KEY");
    await leave(field(/apiKeyVariable|API key variable/));
    await saved();
    await saved();
    assert.equal(voice.get().tts.apiKeyEnv, "ELEVEN_KEY");
    assert.equal(voice.get().tts.model, "eleven_turbo_v2_5");

    // A key pasted as a variable name is sent as a key, not stored as a name.
    const pasted = "xk-99887766554433221100aabbccdd";
    await type(field(/apiKeyVariable|API key variable/), pasted);
    await leave(field(/apiKeyVariable|API key variable/));
    assert.doesNotMatch(outbox(), new RegExp(pasted));
    await saved();
    assert.deepEqual(lastBody().keys, { "tts:elevenlabs": pasted });
    assert.equal(lastBody().tts.apiKeyEnv, "ELEVEN_KEY");
    assert.equal(voice.resolveKey("tts"), pasted);

    // A discrete control is sent at once, again with every section.
    const context = container.querySelector('button[aria-label="Use chat context"], [aria-label*="useChatContext"]') as unknown as HTMLButtonElement;
    const before = voice.get().revision;
    const wanted = !voice.get().dictation.contextInjection;
    await click(context);
    await saved();
    assert.equal(lastBody().expectedRevision, before);
    assert.equal(lastBody().dictation.contextInjection, wanted);
    assert.equal(lastBody().tts.provider, "elevenlabs");
    assert.equal(lastBody().keys, undefined);
    assert.equal(lastBody().dictation.region, undefined, "no region until one is chosen");
    assert.equal(voice.get().dictation.contextInjection, wanted);
    assert.equal(JSON.parse(dom.localStorage.getItem("polyth.voice") ?? "{}").contextInjection, wanted);

    // Removing a stored key asks once, then saves.
    const remove = () => ([...ttsForm().querySelectorAll(".voice-key button")] as unknown as HTMLButtonElement[]).find((button) => /apiKeyRemove|^Remove$/.test(button.textContent ?? ""));
    const count = bodies.length;
    await click(remove());
    await saved();
    assert.equal(bodies.length, count, "the first click only asks");
    await click(remove());
    await saved();
    assert.equal(voice.resolveKey("tts"), undefined);
    assert.deepEqual(voice.storedKeys(), []);
    assert.match(engineHint(), /ttsKeyMissing|has no API key/);
    noSaveButton();
  } finally {
    await act(async () => { root.unmount(); });
    resetSettingsAutosaveForTest();
    globalThis.fetch = originalFetch;
    await dom.happyDOM.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stored keys are listed by name only, and removing one keeps the others", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-voice-keys-"));
  const file = join(dir, "voice.json");
  const voice = createVoiceSettings({ file, env: {} });
  const secrets = { "tts:elevenlabs": "sk_speak_0123456789", "dictation:deepgram": "dg_listen_0123456789" };
  voice.put({ keys: secrets });
  const routes = voiceRoutes({ voice, providers: new ProviderRegistry() });
  const bodies: string[] = [];

  const dom = new Window({ url: "http://polyth.test/" });
  // The page announces on the window, so events must be this window's own.
  Object.assign(globalThis, { window: dom, document: dom.document, localStorage: dom.localStorage, CustomEvent: dom.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://polyth.test");
    if (url.pathname === "/api/dictation/models") return new Response(JSON.stringify({ models: [] }));
    if (url.pathname === "/api/dictation/capability") return new Response(JSON.stringify({ available: false }));
    const method = init?.method ?? "GET";
    const raw = typeof init?.body === "string" ? init.body : "";
    if (raw) bodies.push(raw);
    let status = 404;
    let payload: unknown = { error: "not-found" };
    try {
      await routes({
        req: {}, res: {}, url, space: { userId: "usr_test" }, path: url.pathname, method,
        body: async () => (raw ? JSON.parse(raw) : {}),
        json: (code: number, body: unknown) => { status = code; payload = body; },
      } as unknown as RouteRequest);
    } catch (error) {
      const code = (error as { code?: string }).code;
      status = code === "conflict" ? 409 : 400;
      payload = { error: code, message: (error as Error).message };
    }
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { default: VoicePage } = await import("../widgets/VoicePage.tsx");
  const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  try {
    await act(async () => { root.render(createElement(VoicePage, { settingsTarget: { itemId: "voice.engines.keys" } })); });
    await settle();
    const row = (slot: string) => container.querySelector(`[data-settings-item="voice.key.${slot}"]`);
    assert.ok(row("tts:elevenlabs"));
    assert.ok(row("dictation:deepgram"));
    assert.match(row("dictation:deepgram")!.textContent ?? "", /Deepgram.*Listening/);
    for (const secret of Object.values(secrets)) assert.ok(!container.innerHTML.includes(secret));
    const press = async () => {
      const buttons = [...row("tts:elevenlabs")!.querySelectorAll("button")];
      const remove = buttons.find((button) => /^Remove$/.test(button.textContent ?? "")) as unknown as HTMLButtonElement;
      assert.ok(remove);
      await act(async () => { remove.click(); });
      // Past the autosave coalescing window, with the answer adopted.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
      await settle();
    };
    let announced = 0;
    dom.addEventListener("polyth:voice-engine-changed", () => { announced++; });
    await press();
    assert.equal(bodies.length, 0, "the first press only asks to confirm");
    const revision = voice.get().revision;
    await press();
    assert.equal(bodies.length, 1);
    assert.deepEqual(Object.keys(JSON.parse(bodies[0]!)).sort(), ["dictation", "expectedRevision", "keys", "stt", "tts"]);
    assert.equal(JSON.parse(bodies[0]!).expectedRevision, revision);
    assert.deepEqual(JSON.parse(bodies.at(-1)!).keys, { "tts:elevenlabs": null });
    assert.equal(container.querySelector(".settings-save-bar"), null);
    assert.deepEqual(voice.storedKeys(), ["dictation:deepgram"]);
    assert.equal(announced, 1, "a removed key reaches the microphone too");
    assert.equal(row("tts:elevenlabs"), null);
  } finally {
    await act(async () => { root.unmount(); });
    resetSettingsAutosaveForTest();
    globalThis.fetch = originalFetch;
    await dom.happyDOM.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
