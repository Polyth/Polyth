// Mounted Studio surface against an in-memory server (real state logic).
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("./tsxHooks.mjs", import.meta.url);
const dom = new Window({ url: "http://127.0.0.1:4400/", settings: { disableIframePageLoading: true } });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  File: dom.File,
  localStorage: dom.localStorage,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16) as unknown as number,
  cancelAnimationFrame: (handle: number) => clearTimeout(handle),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement, Fragment } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: StudioView } = await import("../widgets/StudioView.tsx");
const { default: ReturnToStudio } = await import("../widgets/ReturnToStudio.tsx");
const { pollDelay, codesKey } = await import("../widgets/useStudio.ts");
const { previewDocument } = await import("../widgets/preview.ts");
const { curvePath } = await import("../widgets/Timeline.tsx");
const { glowColors } = await import("../widgets/Stage.tsx");
const { pendingStarts } = await import("../widgets/start.ts");
const { applyStudioPatch, createStudioState } = await import("../src/index.ts");
type StudioState = import("../src/index.ts").StudioState;

const SESSION = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const NEW_SESSION = "7a2d3c4b-5e6f-4a70-8b8c-9d0e1f2a3b4c";
const realFetch = globalThis.fetch;
const timers = new Set<ReturnType<typeof setTimeout>>();
after(async () => {
  globalThis.fetch = realFetch;
  for (const timer of timers) clearTimeout(timer);
  await dom.happyDOM.close();
});

// ------------------------------------------------------------ fake server

interface Server {
  state: StudioState | null; requests: Array<{ method: string; path: string; body?: unknown; session?: string }>; revision: number;
  /** Media routes (worker A's contract), answered per test. */
  media?: (path: string, body: unknown, url: URL) => Response | undefined;
}
let server: Server;
const analysis = {
  version: 1, source: "song.mp3", durationSec: 12, sampleRate: 22050, bpm: 120, bpmConfidence: 0.7,
  beats: Array.from({ length: 24 }, (_, i) => i * 0.5), downbeats: Array.from({ length: 6 }, (_, i) => i * 2), beatsPerBar: 4,
  key: { tonic: "A", mode: "minor", confidence: 0.6 },
  sections: [{ start: 0, end: 4, group: "A", kind: "intro", energy: 0.4 }, { start: 4, end: 12, group: "B", kind: "chorus", energy: 1 }],
  instruments: ["drums", "bass", "vocals", "harmony", "highs"].map((id) => ({ id, activity: Array.from({ length: 24 }, (_, i) => (i % 3) / 2), coverage: 0.5 })),
  accents: [4], curve: { rate: 20, rms: Array.from({ length: 240 }, (_, i) => (i % 20) / 20), low: [], mid: [], high: [], onset: [] },
  lyrics: { source: "text", lines: [{ start: 4, end: 6, text: "hello neon" }] }, warnings: ["Lyric timing is estimated."],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// The live model catalog the studio pickers read.
const harnessSnapshots = [{
  identity: { id: "opencode", name: "OpenCode", integration: "opencode" },
  availability: { state: "available", checkedAt: 1 },
  policy: { enabled: true, priority: 1, autoSelect: true },
  context: { spaceId: "s1", projectId: "p1", cwd: "/tmp", revision: "1", fetchedAt: 1 },
  catalog: { models: [
    { providerID: "anthropic", modelID: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", variants: ["low", "high"] },
    { providerID: "anthropic", modelID: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
  ] },
}];

beforeEach(() => {
  localStorage.clear();
  pendingStarts.clear();
  server = { state: null, requests: [], revision: 1 };
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://127.0.0.1:4400");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body ? "<binary>" : undefined;
    const path = url.pathname.replace("/api/creative-studio/", "");
    const session = url.searchParams.get("sessionId") ?? (body as { sessionId?: string } | undefined)?.sessionId;
    server.requests.push({ method, path, body, ...(session ? { session } : {}) });
    if (path === "state" && method === "GET") {
      if (url.searchParams.get("since") === String(server.revision)) return json({ unchanged: true, revision: String(server.revision) });
      return json({ revision: String(server.revision), state: server.state });
    }
    if (path === "state" && method === "POST") {
      const input = body as { init?: Record<string, unknown>; patch?: Record<string, unknown> };
      server.state = input.init ? createStudioState(SESSION, input.init as never) : applyStudioPatch(server.state!, input.patch as never, { defaultRole: "user" });
      server.revision++;
      return json({ state: server.state });
    }
    if (path === "upload") {
      const name = url.searchParams.get("name")!;
      const relative = `.polyth/creative-studio/${session}/audio/${name}`;
      if (server.state && /\.mp3$/.test(name)) server.state = applyStudioPatch(server.state, { audio: { path: relative } });
      server.revision++;
      return json({ path: relative, kind: /\.mp3$/.test(name) ? "audio" : "lyrics", size: 3 });
    }
    if (path === "analysis") return json({ analysis: server.state?.audio?.analyzedAt ? analysis : null });
    if (path.startsWith("media/")) { const answer = server.media?.(path, body, url); if (answer) return answer; }
    if (url.pathname === "/api/harnesses/snapshots") return json(harnessSnapshots);
    if (path === "scenes") return json({ codes: {} });
    if (path === "render/cancel") return json({ cancelled: true });
    if (path === "render" || path === "analyze") return json({});
    return json({ error: "not-found", message: path }, 404);
  }) as typeof fetch;
});

// ------------------------------------------------------------------ mount

interface Calls {
  sent: Array<[string, string, unknown]>; inserted: string[]; started: Array<[string, unknown]>; submitted: number;
  closed: number; opened: string[]; panes: string[]; resources: unknown[]; draft: unknown[];
}
type Props = Record<string, unknown> & { children?: unknown };
const strip = (props: Props, ...keys: string[]) => Object.fromEntries(Object.entries(props).filter(([key]) => !keys.includes(key)));
const Button = (props: Props) => createElement("button", { type: (props.type as string) ?? "button", disabled: props.disabled as boolean, className: props.className as string, onClick: props.onClick as () => void }, props.children as never);
const IconButton = (props: Props) => createElement("button", { type: (props.type as string) ?? "button", disabled: props.disabled as boolean, className: props.className as string, "aria-label": props.label as string, onClick: props.onClick as () => void });
const Tabs = (props: { tabs: Array<{ id: string; label: unknown }>; value: string; onChange(id: string): void }) =>
  createElement("div", { role: "tablist" }, props.tabs.map((tab) => createElement("button", { key: tab.id, role: "tab", "data-id": tab.id, "aria-selected": tab.id === props.value, onClick: () => props.onChange(tab.id) }, tab.label as never)));
const Textarea = (props: Props) => createElement("textarea", strip(props, "autoGrow", "minRows", "maxRows", "invalid") as never);
const TextInput = (props: Props) => createElement("input", strip(props, "invalid", "uiSize") as never);
const Checkbox = (props: { checked: boolean; label: string; onChange(value: boolean): void }) =>
  createElement("label", { className: "test-checkbox" }, createElement("input", { type: "checkbox", checked: props.checked, onChange: (event: { target: { checked: boolean } }) => props.onChange(event.target.checked) }), props.label);
const Menu = (props: { entries: Array<{ id: string; label: string; onSelect(): void } | "separator">; children(trigger: Record<string, unknown>): unknown }) =>
  createElement(Fragment, null, props.children({ onClick: () => undefined }) as never, props.entries.map((entry) => entry === "separator" ? null : createElement("button", { key: entry.id, "data-menu": entry.id, onClick: entry.onSelect }, entry.label)));
const EmptyState = (props: { title: string; description?: string }) => createElement("div", { className: "empty" }, props.title, props.description);
const confirms: string[] = [];
let confirmAnswer = true;
const Dialog = (props: { title: string; onClose(): void; children?: unknown }) => createElement("div", { className: "test-dialog", role: "dialog" }, createElement("h2", null, props.title), props.children as never);

interface MountOptions { sessionId?: string | null; locale?: string; status?: string; attention?: { questions: number; permissions: number }; submitDraft?: boolean | null; railPlugin?: string | null; purpose?: string }

async function mount(options: MountOptions = {}) {
  const calls: Calls = { sent: [], inserted: [], started: [], submitted: 0, closed: 0, opened: [], panes: [], resources: [], draft: [] };
  let sessionId = options.sessionId === undefined ? SESSION : options.sessionId;
  const sessions: Record<string, Record<string, unknown>> = {
    [SESSION]: { id: SESSION, purpose: "purpose" in options ? options.purpose : "creative-studio", status: options.status ?? "idle", createdAt: 1, tokenTotals: { input: 12000, output: 3000 }, costTotal: 0.42, ...(options.attention ? { attention: options.attention } : {}) },
  };
  const listeners = new Set<() => void>();
  const snapshot = { activeProjectId: "p1", activeSessionId: sessionId, workspaceSessionId: sessionId, railPlugin: options.railPlugin === undefined ? "creative-studio" : options.railPlugin };
  const host = {
    store: { subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); }, getSnapshot: () => snapshot },
    sessions: {
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      get: (id: string) => sessions[id],
      events: () => [],
    },
    ui: { Dialog, confirm: async (message: string) => { confirms.push(message); return confirmAnswer; }, locale: { get: () => options.locale ?? "en", translate: (key: string) => key }, components: { Button, IconButton, Tabs, Textarea, TextInput, Checkbox, Menu, EmptyState } },
    executionDraft: {
      get: () => ({ harnessSelection: { mode: "auto" } }),
      update: (_projectId: string, patch: unknown) => { calls.draft.push(patch); return patch; },
      subscribe: () => () => undefined,
      clear: () => undefined,
    },
    errors: { friendly: (action: string, cause: unknown) => `${action}: ${(cause as Error).message}` },
    conversation: {
      send: async (id: string, text: string, sendOptions?: unknown) => { calls.sent.push([id, text, sendOptions]); return true; },
      insert: (text: string) => { calls.inserted.push(text); },
      startNewSession: (projectId: string, seed: unknown) => { calls.started.push([projectId, seed]); },
      ...(options.submitDraft === null ? {} : { submitDraft: () => { calls.submitted += 1; return options.submitDraft ?? true; } }),
    },
    workbench: {
      openSurface: (id: string) => { calls.opened.push(id); return true; },
    },
    navigation: {
      openWorkspacePane: (id: string) => { calls.panes.push(id); return true; },
      closeWorkspacePane: () => { calls.closed += 1; },
      openResource: (ref: unknown) => { calls.resources.push(ref); },
      revealResource: (ref: unknown) => { calls.resources.push(ref); },
    },
  } as never;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = () => root.render(createElement(StudioView, { host, projectId: "p1", sessionId, active: true } as never));
  await act(async () => { render(); });
  const settle = async (rounds = 6) => {
    for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => { const timer = setTimeout(resolve, 0); timers.add(timer); }); });
  };
  await settle();
  const unmount = async () => { await act(async () => root.unmount()); container.remove(); };
  /** The shell activates another chat (e.g. the one a first send created). */
  const switchSession = async (id: string | null, session?: Record<string, unknown>) => {
    if (id && session) sessions[id] = session;
    sessionId = id;
    snapshot.activeSessionId = id;
    snapshot.workspaceSessionId = id;
    await act(async () => { render(); });
    await settle(10);
  };
  const notify = async () => { await act(async () => { for (const listener of [...listeners]) listener(); }); };
  return { container, calls, settle, unmount, switchSession, sessions, notify, snapshot };
}

const byText = (container: Element, selector: string, text: string | RegExp) =>
  [...container.querySelectorAll(selector)].find((element) => typeof text === "string" ? element.textContent?.trim() === text : text.test(element.textContent ?? "")) as HTMLElement | undefined;
const click = async (element: Element | undefined | null) => {
  assert.equal(Boolean(element), true, "element exists");
  await act(async () => { (element as HTMLElement).click(); });
};
const type = async (element: Element | null, value: string) => {
  assert.equal(Boolean(element), true, "field exists");
  const proto = element instanceof dom.HTMLInputElement ? dom.HTMLInputElement.prototype : dom.HTMLTextAreaElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element!.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
};
const setFile = async (input: Element | null, file: File) => {
  assert.equal(Boolean(input), true, "file input exists");
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => { input!.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event); });
};
const submit = async (view: { container: Element; settle(rounds?: number): Promise<void> }) => {
  const button = view.container.querySelector(".cs-create-foot button[type=submit]");
  assert.equal(Boolean(button), true, "submit button exists");
  await act(async () => { (button as HTMLElement).click(); });
  await view.settle(4);
};
/** Real time passes (the start waits for the shell to paint the seeded draft). */
const waitFor = async (view: { settle(rounds?: number): Promise<void> }, done: () => boolean, ms = 1500) => {
  const until = Date.now() + ms;
  while (!done() && Date.now() < until) {
    await act(async () => { await new Promise((resolve) => { const timer = setTimeout(resolve, 20); timers.add(timer); }); });
  }
  await view.settle();
};
const stepLabel = (container: Element) => container.querySelector(".cs-steps li[data-state=current] .cs-step-label")?.textContent;
const song = () => new dom.File(["abc"], "My Song!.mp3", { type: "audio/mpeg" }) as unknown as File;

function fixture(): StudioState {
  let state = createStudioState(SESSION, { idea: "A neon city dances to the beat", durationSec: 12, effort: "balanced", audioPath: "song.mp3" }, 1000);
  state = applyStudioPatch(state, {
    title: "Neon City",
    scenes: [
      { id: "intro", title: "Skyline", start: 0, end: 4, renderer: "svg", description: "Vector skyline wakes up on the downbeat" },
      { id: "drop", title: "Drop", start: 4, end: 12, renderer: "three", description: "3D towers jump with the chorus", transition: { kind: "flash", duration: 0.3 } },
    ],
    styleGuide: { palette: ["#0b0b14", "#f4f1ea", "#7c6cff"] },
    stages: { brief: { status: "skipped" }, concept: { status: "awaiting-approval", note: "Two scenes" } },
    findings: [{ id: "f1", severity: "error", message: "Scene renders as a flat black frame", sceneId: "drop", time: 5, source: "qa" }],
    activity: [{ role: "planner", message: "Storyboard drafted", stage: "concept" }],
  }, { now: 2000 });
  state.audio = { path: "song.mp3", name: "song.mp3", analyzedAt: 1500, durationSec: 12, bpm: 120, key: "A minor" };
  return state;
}
const running = (state: StudioState) => {
  state.renders.push({ id: "r1", kind: "preview", status: "running", progress: 0.4, framesDone: 72, framesTotal: 180, width: 640, height: 360, fps: 15, startedAt: Date.now(), heartbeatAt: Date.now() });
  return state;
};

// ------------------------------------------------------------------ tests

test("pure helpers: poll cadence, code keys, curve path, preview document, glow colours", () => {
  assert.equal(pollDelay({ active: true, working: false, rendering: true, failed: false, exists: true }), 700);
  assert.equal(pollDelay({ active: false, working: true, rendering: true, failed: false, exists: true }), 4000);
  assert.equal(codesKey(null), "");
  assert.equal(codesKey(fixture()), "intro:0|drop:0");
  assert.match(curvePath([0, 1, 0.5], 1, 3), /^M0,100 L0\.0,100\.0 L333\.3,8\.0/);
  const html = previewDocument();
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /__studio/);
  assert.ok(!/<\/script>[\s\S]*<\/script>[\s\S]*<\/script>/.test(html), "exactly two scripts");
  // The theater glows with the palette's vivid colours, not its paper or ink.
  assert.deepEqual(glowColors(["#0e1024", "#f6efe3", "#ff7a59", "#7c6cff", "#2ec4b6"]), ["#ff7a59", "#7c6cff", "#2ec4b6"]);
  assert.deepEqual(glowColors(["not a colour"]), []);
});

test("guided flow: five steps, presets, a local song card and a generated brief", async () => {
  const view = await mount();
  assert.equal(Boolean(view.container.querySelector(".cs-create")), true, "the create flow shows when no studio exists");
  assert.equal(view.container.querySelector(".cs-level[aria-checked=true]")?.textContent, "Guided");
  assert.deepEqual([...view.container.querySelectorAll(".cs-step-label")].map((item) => item.textContent), ["Idea", "Song", "Footage", "Style", "Format", "Review"]);
  await submit(view);
  assert.equal(stepLabel(view.container), "Idea", "an empty idea blocks the step");
  assert.match(view.container.textContent ?? "", /Describe the idea in at least a sentence/);
  await click(byText(view.container, ".cs-kind strong", "Dance video")?.closest("label"));
  await click(view.container.querySelector(".cs-seed"));
  assert.match((view.container.querySelector(".cs-hero-input") as HTMLTextAreaElement).value, /neon silhouettes/i);
  await submit(view);
  assert.equal(stepLabel(view.container), "Song");
  await setFile(view.container.querySelector(".cs-songcard:not(.cs-footage-drop) input[type=file]"), song());
  assert.match(view.container.querySelector(".cs-songcard")?.textContent ?? "", /My Song!\.mp3/);
  assert.equal(view.container.querySelector(".cs-songcard")?.getAttribute("data-filled"), "true");
  await submit(view);
  assert.equal(stepLabel(view.container), "Footage");
  await submit(view);
  assert.equal(stepLabel(view.container), "Style");
  await click(byText(view.container, ".cs-chip-toggle", "Dark"));
  await submit(view);
  assert.equal(stepLabel(view.container), "Format");
  await click(byText(view.container, ".cs-choice strong", "Fully on its own")?.closest("label"));
  await submit(view);
  assert.equal(stepLabel(view.container), "Review");
  const summary = view.container.querySelector(".cs-summary")?.textContent ?? "";
  assert.match(summary, /Dance video/);
  assert.match(summary, /My Song!\.mp3/);
  assert.match(summary, /fully autonomous/);
  assert.equal(Boolean(view.container.querySelector(".cs-summary code")), false, "guided users never see delivery paths");
  await submit(view);
  await view.settle(10);
  const init = (server.requests.find((request) => request.method === "POST" && request.path === "state")!.body as { init: Record<string, unknown> }).init;
  assert.equal(init.mediaKind, "dance");
  assert.equal(init.autonomy, "autonomous");
  assert.deepEqual(init.moods, ["energetic", "dark"]);
  assert.deepEqual(init.delivery, { height: 1080, fps: 30, matchSongLength: true, outputPath: "final/music-video.mp4", reportPath: "report.md" });
  assert.ok(server.requests.some((request) => request.path === "upload"));
  const [target, brief] = view.calls.sent[0]!;
  assert.equal(target, SESSION);
  assert.match(brief, /The song file is \.polyth\/creative-studio\/.*\/audio\/My Song!\.mp3\./);
  assert.match(brief, /Work on your own from start to finish/);
  await view.unmount();
});

test("quick flow: one screen, defaults one tap away", async () => {
  localStorage.setItem("polyth.creative-studio.level", "quick");
  const view = await mount();
  assert.equal(view.container.querySelectorAll(".cs-steps").length, 0, "no steps in quick mode");
  assert.equal(Boolean(view.container.querySelector(".cs-songcard")), true, "the song on the same screen");
  await type(view.container.querySelector(".cs-hero-input"), "A paper city where every light dances to the chorus");
  // A default chip switches to guided at the matching step.
  await click(view.container.querySelector(".cs-defaults .cs-chip-toggle"));
  assert.equal(view.container.querySelector(".cs-level[aria-checked=true]")?.textContent, "Guided");
  assert.equal(stepLabel(view.container), "Format");
  await click(byText(view.container, ".cs-level", "Quick"));
  await submit(view);
  await view.settle(8);
  assert.equal(view.calls.sent.length, 1);
  assert.match(view.calls.sent[0]![1], /Show me the storyboard in the Studio panel and wait for my approval/);
  await view.unmount();
});

test("expert flow: delivery spec, rules and an editable brief sent as written", async () => {
  localStorage.setItem("polyth.creative-studio.level", "expert");
  const view = await mount();
  assert.equal(view.container.querySelectorAll(".cs-steps li").length, 8);
  await type(view.container.querySelector(".cs-hero-input"), "Visualizer world of rings that breathe with the bass");
  for (const expected of ["Song", "Footage", "Style", "Format", "Models", "Delivery"]) {
    await submit(view);
    assert.equal(stepLabel(view.container), expected);
  }
  assert.equal(view.container.querySelectorAll(".cs-rules .test-checkbox").length, 6);
  const output = view.container.querySelector("input.cs-mono");
  await type(output, "../escape.mp4");
  await submit(view);
  assert.equal(stepLabel(view.container), "Delivery", "an escaping path blocks delivery");
  await type(output, "out/clip.mp4");
  await click(byText(view.container, ".cs-seg button", "4K"));
  await submit(view);
  assert.equal(stepLabel(view.container), "Review");
  const editor = view.container.querySelector("textarea.cs-brief") as HTMLTextAreaElement;
  assert.match(editor.value, /out\/clip\.mp4, 3840×2160/);
  await type(editor, "CUSTOM BRIEF written by an expert");
  assert.match(view.container.textContent ?? "", /Edited/);
  await submit(view);
  await view.settle(8);
  assert.deepEqual(view.calls.sent.at(-1)!.slice(0, 2), [SESSION, "CUSTOM BRIEF written by an expert"]);
  await view.unmount();
});

test("the models step routes work parts and leaves the chat draft alone without a route", async () => {
  localStorage.setItem("polyth.creative-studio.level", "expert");
  const view = await mount({ sessionId: null });
  await type(view.container.querySelector(".cs-hero-input"), "Visualizer world of rings that breathe with the bass");
  while (stepLabel(view.container) !== "Format") await submit(view);
  // Format carries the session picker (Auto by default).
  assert.equal(view.container.querySelectorAll(".cs-models .cs-model-row").length, 1);
  await submit(view);
  assert.equal(stepLabel(view.container), "Models");
  // Expert adds one picker per work part beside the session picker.
  assert.equal(view.container.querySelectorAll(".cs-model-grid .cs-model-row").length, 5);
  for (const label of ["Plan & storyboard", "Scene descriptions", "Scene code", "Review & fixes", "Delivery report"]) {
    assert.equal(Boolean(byText(view.container, ".cs-model-grid legend", label)), true, label);
  }
  await submit(view);
  await submit(view);
  assert.equal(stepLabel(view.container), "Review");
  assert.match(view.container.textContent ?? "", /Auto/, "the review summary shows the session route");
  await submit(view);
  await view.settle(8);
  // Auto writes an explicit auto selection, never a fabricated model route.
  assert.deepEqual(view.calls.draft, [{ harnessSelection: { mode: "auto" }, harnessSelectionExplicit: true }]);
  const seed = view.calls.started[0]![1] as { draft: string };
  assert.doesNotMatch(seed.draft, /Models \(use agent\.models/);
  await view.unmount();
});

test("without a chat: the brief creates it through the composer, then the song follows into the new chat", async () => {
  localStorage.setItem("polyth.creative-studio.level", "quick");
  const view = await mount({ sessionId: null });
  assert.equal(Boolean(view.container.querySelector(".cs-songcard")), true, "a song can be chosen before the chat exists");
  await type(view.container.querySelector(".cs-hero-input"), "Lyric video for a calm acoustic song");
  await setFile(view.container.querySelector(".cs-songcard:not(.cs-footage-drop) input[type=file]"), song());
  await submit(view);
  await waitFor(view, () => view.calls.submitted > 0);
  assert.equal(view.calls.started.length, 1);
  const [projectId, seed] = view.calls.started[0]! as [string, { draft: string; title: string; purpose: string }];
  assert.equal(projectId, "p1");
  assert.equal(seed.purpose, "creative-studio", "the new chat is a studio chat: its own icon, listed among every chat");
  assert.match(seed.draft, /\[Creative Studio\] New media/);
  assert.match(seed.draft, /uploading the song/);
  assert.equal(seed.title, "Lyric video for a calm acoustic song");
  assert.equal(view.calls.submitted, 1, "the composer sends the seeded brief");
  assert.equal(server.requests.filter((request) => request.method === "POST").length, 0, "nothing is uploaded before the chat exists");
  assert.equal(Boolean(view.container.querySelector(".cs-setup")), true, "a setup screen waits for the chat");

  // The first send creates the chat; the studio adopts it and uploads the song.
  await view.switchSession(NEW_SESSION, { id: NEW_SESSION, purpose: "creative-studio", status: "working", createdAt: Date.now() });
  const posts = server.requests.filter((request) => request.method === "POST");
  assert.deepEqual(posts.map((request) => request.path), ["state", "upload"]);
  assert.equal(posts[1]!.session, NEW_SESSION, "the song goes to the new chat's checkout");
  assert.equal(view.calls.sent.length, 0, "the brief is not sent twice");
  assert.equal(pendingStarts.get("p1"), null);
  await view.unmount();
});

test("without a composer to send it, the brief waits in the revealed conversation", async () => {
  localStorage.setItem("polyth.creative-studio.level", "quick");
  const view = await mount({ sessionId: null, submitDraft: false });
  await type(view.container.querySelector(".cs-hero-input"), "Visualizer of rings breathing with the bass");
  await submit(view);
  await waitFor(view, () => view.calls.closed > 0);
  assert.equal(view.calls.submitted, 1);
  assert.equal(view.calls.closed, 1, "the studio reveals its conversation with the draft");
  assert.match(view.container.textContent ?? "", /Send the brief from the conversation to start/);
  await click(byText(view.container, "button", "Start over"));
  assert.equal(Boolean(view.container.querySelector(".cs-create")), true);
  await view.unmount();
});

test("studio: header, pipeline, stage, filmstrip, next step and views", async () => {
  server.state = fixture();
  const view = await mount({ status: "working" });
  const text = view.container.textContent ?? "";
  assert.match(text, /Neon City/);
  assert.match(text, /Working/);
  assert.match(text, /Storyboard/);
  assert.equal(view.container.querySelectorAll(".cs-pipeline-seg").length, 6);
  assert.equal(view.container.querySelector(".cs-pipeline-seg[data-current]")?.getAttribute("data-status"), "awaiting-approval");
  assert.equal(Boolean(view.container.querySelector("iframe[sandbox='allow-scripts']")), true, "live preview is sandboxed");
  assert.equal(view.container.querySelectorAll(".cs-film-scene").length, 2);
  assert.equal(view.container.querySelectorAll(".cs-film-section").length, 2);
  assert.ok(view.container.querySelector(".cs-film-energy")?.getAttribute("d")?.startsWith("M0,100"));
  assert.equal(view.container.querySelector(".cs-moment")?.getAttribute("data-kind"), "approve");
  assert.equal(view.container.querySelector("[role=tab][aria-selected=true]")?.getAttribute("data-id"), "scenes");
  assert.equal(view.container.querySelectorAll(".cs-scene").length, 2);
  assert.equal(byText(view.container, "[role=tab]", /Review/)?.querySelector(".cs-count")?.textContent, "1");
  await click(byText(view.container, "[role=tab]", /Progress/));
  assert.match(view.container.textContent ?? "", /You approved the storyboard/);
  assert.match(view.container.textContent ?? "", /Storyboard drafted/);
  assert.match(view.container.textContent ?? "", /15k tokens · \$0\.42/);
  await view.unmount();
});

test("approving the storyboard patches state and tells the agent", async () => {
  server.state = fixture();
  const view = await mount();
  assert.match(view.container.querySelector(".cs-status")?.textContent ?? "", /Needs you/, "a storyboard waiting for approval is the person's turn");
  await click(byText(view.container, ".cs-moment button", "Approve storyboard"));
  await view.settle();
  const patch = server.requests.find((request) => request.method === "POST" && request.path === "state")!.body as { patch: { approve: string } };
  assert.equal(patch.patch.approve, "concept");
  assert.deepEqual(view.calls.sent.at(-1)!.slice(0, 2), [SESSION, "[Creative Studio] Storyboard approved. Continue with production."]);
  assert.ok(server.state!.approvals.concept);
  await view.unmount();
});

test("changing a scene: the dock names it, the agent gets the scene context, the log records it", async () => {
  server.state = fixture();
  const view = await mount();
  await click(view.container.querySelector(".cs-scene .cs-scene-main"));
  assert.equal(view.container.querySelector(".cs-scene")?.getAttribute("data-selected"), "true");
  await click(byText(view.container, ".cs-scene-more button", "Change"));
  assert.match(view.container.querySelector(".cs-dock-scope")?.textContent ?? "", /Skyline/);
  const field = view.container.querySelector(".cs-dock-input") as HTMLTextAreaElement;
  assert.match(field.placeholder, /What should change in “Skyline”/);
  await type(field, "make the towers glow");
  await act(async () => { (view.container.querySelector(".cs-dock") as HTMLFormElement).requestSubmit(); });
  await view.settle();
  assert.deepEqual(view.calls.sent.at(-1), [SESSION, "[Creative Studio] Change scene \"Skyline\" (intro, 0:00–0:04): make the towers glow", { delivery: "normal" }]);
  assert.equal(view.container.querySelector(".cs-dock-scope"), null, "the scope clears after sending");
  assert.match(view.container.textContent ?? "", /Sent to the agent/);
  assert.ok(server.state!.activity.some((entry) => entry.role === "user" && entry.message === "make the towers glow" && entry.sceneId === "intro"));
  await view.unmount();
});

test("while the agent works a message waits for its current step", async () => {
  server.state = fixture();
  const view = await mount({ status: "working" });
  const field = view.container.querySelector(".cs-dock-input") as HTMLTextAreaElement;
  assert.match(field.placeholder, /Add a note for the agent/);
  await type(field, "keep the chorus brighter");
  await act(async () => { (view.container.querySelector(".cs-dock") as HTMLFormElement).requestSubmit(); });
  await view.settle();
  assert.deepEqual(view.calls.sent.at(-1), [SESSION, "[Creative Studio] keep the chorus brighter", { delivery: "queue" }]);
  assert.match(view.container.textContent ?? "", /reads it after its current step/);
  await view.unmount();
});

test("review and export: dismiss a finding, ask for a fix, follow a render and stop it", async () => {
  const state = running(fixture());
  state.stages.concept = { status: "done" };
  state.approvals.concept = 1;
  server.state = state;
  const view = await mount();
  await click(byText(view.container, "[role=tab]", /Review/));
  assert.match(view.container.textContent ?? "", /flat black frame/);
  await click(byText(view.container, ".cs-findings button", "Ask to fix"));
  await view.settle();
  assert.match(view.calls.sent.at(-1)![1], /^\[Creative Studio\] Fix this issue: Scene renders as a flat black frame \(drop, 0:05\)$/);
  await click(byText(view.container, ".cs-findings button", "Dismiss"));
  await view.settle();
  assert.equal(server.state!.findings[0]!.status, "dismissed");
  await click(byText(view.container, "[role=tab]", /Export/));
  assert.match(view.container.textContent ?? "", /72 \/ 180 frames/);
  assert.match(view.container.querySelector(".cs-moment")?.textContent ?? "", /Rendering · 40%/);
  await click(byText(view.container, ".cs-job-live button", "Stop"));
  await view.settle();
  assert.ok(server.requests.some((request) => request.path === "render/cancel"));
  await view.unmount();
});

test("a finished video plays on the stage and opens as a file", async () => {
  const state = fixture();
  state.stages.concept = { status: "done" };
  state.approvals.concept = 1;
  state.renders.push({ id: "f1", kind: "final", status: "done", progress: 1, framesDone: 1, framesTotal: 1, width: 1920, height: 1080, fps: 30, startedAt: 1, heartbeatAt: 1, finishedAt: 2, output: `.polyth/creative-studio/${SESSION}/renders/final.mp4`, delivered: "final/music-video.mp4", sceneRevisions: { intro: 0, drop: 0 }, verification: { ok: true, durationSec: 12, problems: [] } });
  state.stages.export = { status: "done" };
  server.state = state;
  const view = await mount();
  assert.equal(view.container.querySelector(".cs-moment")?.getAttribute("data-kind"), "delivered");
  assert.match(view.container.querySelector(".cs-status")?.textContent ?? "", /Ready/);
  await click(byText(view.container, ".cs-moment button", /Watch/));
  assert.match(view.container.querySelector(".cs-stage-video")?.getAttribute("src") ?? "", /renders%2Ffinal\.mp4/);
  assert.equal(view.container.querySelector(".cs-stage-runtime"), null, "the file replaces the live frame");
  await click(byText(view.container, ".cs-chip--action", "Back to live"));
  assert.equal(Boolean(view.container.querySelector(".cs-stage-runtime")), true);
  await click(byText(view.container, ".cs-moment button", "Open file"));
  assert.deepEqual(view.calls.resources.at(-1), { scheme: "file", locator: "final/music-video.mp4", projectId: "p1", sessionId: SESSION });
  await view.unmount();
});

test("when the agent waits for the person, the studio reveals its conversation", async () => {
  server.state = fixture();
  const view = await mount({ status: "waiting", attention: { questions: 0, permissions: 1 } });
  assert.equal(view.container.querySelector(".cs-moment")?.getAttribute("data-kind"), "needs-you");
  await click(byText(view.container, ".cs-moment button", "Open conversation"));
  assert.equal(view.calls.closed, 1, "closing the home surface shows the lane chat beneath it");
  await view.unmount();
});

test("a paused agent continues with one tap; the menu starts a new video", async () => {
  const state = fixture();
  state.stages.concept = { status: "done" };
  state.approvals.concept = 1;
  state.findings = [];
  server.state = state;
  const view = await mount({ status: "idle" });
  assert.equal(view.container.querySelector(".cs-moment")?.getAttribute("data-kind"), "paused");
  await click(byText(view.container, ".cs-moment button", "Continue"));
  await view.settle();
  assert.match(view.calls.sent.at(-1)![1], /^\[Creative Studio\] Continue the video/);
  await click(view.container.querySelector("[data-menu=new]"));
  assert.deepEqual(view.calls.started.at(-1), ["p1", { purpose: "creative-studio" }], "a new video is a new studio chat");
  assert.deepEqual(view.calls.panes, ["creative-studio"], "with the studio over it");
  await view.unmount();
});

test("over an ordinary chat the studio starts a video chat of its own instead of taking it over", async () => {
  localStorage.setItem("polyth.creative-studio.level", "quick");
  server.state = null;
  const view = await mount({ purpose: undefined });
  await waitFor(view, () => Boolean(view.container.querySelector(".cs-hero-input")));
  await type(view.container.querySelector(".cs-hero-input"), "Neon city at night");
  await submit(view);
  await waitFor(view, () => view.calls.submitted > 0);
  assert.deepEqual(server.requests.filter((request) => request.method === "POST"), [], "no studio is set up in that chat");
  assert.equal(view.calls.sent.length, 0, "and it gets no brief");
  const [, seed] = view.calls.started[0]! as [string, { purpose: string }];
  assert.equal(seed.purpose, "creative-studio");
  pendingStarts.clear();
  await view.unmount();
});

test("the chat going away for a moment never shows the previous chat's studio", async () => {
  server.state = fixture();
  const view = await mount();
  assert.equal(Boolean(view.container.querySelector(".cs-studio")), true);
  // Re-entering the lane: no active chat until the remembered one opens.
  await view.switchSession(null);
  assert.equal(view.container.querySelector(".cs-studio"), null, "no stale studio without a chat");
  assert.equal(Boolean(view.container.querySelector(".cs-create")), true, "a fresh lane chat offers a new video");
  await view.switchSession(SESSION);
  assert.equal(Boolean(view.container.querySelector(".cs-studio")), true);
  await view.unmount();
});

test("Ukrainian copy", async () => {
  server.state = fixture();
  const view = await mount({ locale: "uk" });
  const text = view.container.textContent ?? "";
  assert.match(text, /Розкадрування готове/);
  assert.match(text, /Затвердити розкадрування/);
  assert.match(text, /Сцени/);
  assert.match(text, /Якість/);
  await view.unmount();
});

test("the studio's own chat offers the way back to the studio", async () => {
  const listeners = new Set<() => void>();
  const snapshot = { railPlugin: null as string | null };
  const opened: string[] = [];
  const purpose = { value: "creative-studio" };
  const host = {
    store: { subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); }, getSnapshot: () => snapshot },
    sessions: { subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); }, get: () => ({ id: SESSION, status: "idle", purpose: purpose.value }) },
    ui: { locale: { get: () => "en" } },
    navigation: { openWorkspacePane: (id: string) => { opened.push(id); return true; } },
  } as never;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(ReturnToStudio, { host, sessionId: SESSION })); });
  await click(byText(container, "button", /Back to the studio/));
  assert.deepEqual(opened, ["creative-studio"], "the studio opens over its chat again");
  // Hidden while the studio covers the chat, and for every other chat.
  snapshot.railPlugin = "creative-studio";
  await act(async () => { for (const listener of [...listeners]) listener(); });
  assert.equal(container.textContent, "");
  snapshot.railPlugin = null;
  purpose.value = "playground";
  await act(async () => { for (const listener of [...listeners]) listener(); });
  assert.equal(container.textContent, "");
  await act(async () => root.unmount());
  container.remove();
});


// ------------------------------------------------------------ photos and footage

class FakeXhr {
  static all: FakeXhr[] = [];
  static manual = false;
  method = ""; url = ""; headers: Record<string, string> = {}; sent: unknown = null; aborted = false; status = 200; responseText = ""; responseType = "";
  upload: { onprogress: ((event: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null; onerror: (() => void) | null = null; onabort: (() => void) | null = null;
  constructor() { FakeXhr.all.push(this); }
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  send(body: unknown) {
    this.sent = body;
    if (!FakeXhr.manual) { const timer = setTimeout(() => this.finish(), 0); timers.add(timer); }
  }
  abort() { this.aborted = true; this.onabort?.(); }
  progress(loaded: number, total: number) { this.upload.onprogress?.({ loaded, total, lengthComputable: true }); }
  finish(status = 200, body?: unknown) {
    const name = new URL(this.url, "http://x").searchParams.get("name") ?? "file";
    this.status = status;
    this.responseText = JSON.stringify(body ?? { asset: asset(name.replace(/\W/g, ""), name, { status: "analyzing" }) });
    this.onload?.();
  }
}
(globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = FakeXhr;

function asset(id: string, name: string, extra: Record<string, unknown> = {}): import("../src/index.ts").MediaAsset {
  return { id: `m-${id.toLowerCase().padEnd(6, "x").slice(0, 10)}`, kind: /\.(jpe?g|png)$/i.test(name) ? "image" : "video", name, file: `x/${name}`, bytes: 5_000_000, addedAt: 1, status: "ready", ...extra } as never;
}
const clip = asset("clipaa", "beach.mp4", { durationSec: 42, width: 1920, height: 1080, hasAudio: true, shots: 6, analyzedAt: 5, summary: "6 shots · bright · fast motion · speech", description: "Friends run into the surf at sunset", tags: ["beach", "friends"] });
const photo = asset("photoa", "portrait.jpg", { width: 3000, height: 2000, analyzedAt: 5, summary: "warm tones" });
const broken = asset("brokea", "broken.mov", { status: "failed", error: "No video stream found" });
const reading = asset("readin", "long.mp4", { status: "analyzing", durationSec: 600 });
const mediaStudio = (items = [clip, photo, broken, reading]) => {
  const state = fixture();
  state.media = items;
  state.scenes[0]!.media = [{ name: "beach", asset: clip.id }];
  return state;
};
const openMediaTab = async (view: Awaited<ReturnType<typeof mount>>) => {
  await click(view.container.querySelector("[role=tablist] [data-id=media]"));
  await view.settle();
};
const mediaFile = (name: string, size = 1000) => new dom.File([new Uint8Array(size)], name) as unknown as File;

test("media view: cards from state with thumbnails, summaries, tags and scene usage", async () => {
  FakeXhr.all = [];
  server.state = mediaStudio();
  const view = await mount();
  await openMediaTab(view);
  const cards = [...view.container.querySelectorAll(".cs-mcard")];
  assert.equal(cards.length, 4);
  const first = cards[0]!;
  assert.match(first.textContent ?? "", /beach\.mp4/);
  assert.match(first.textContent ?? "", /6 shots · bright · fast motion · speech/);
  assert.match(first.textContent ?? "", /Friends run into the surf/);
  assert.match(first.textContent ?? "", /Used in 1 scene/);
  assert.deepEqual([...first.querySelectorAll(".cs-mcard-tags span")].map((tag) => tag.textContent), ["beach", "friends"]);
  assert.match(decodeURIComponent(first.querySelector("img")!.getAttribute("src")!), /media\/m-clipaa\/thumb\.jpg/);
  assert.equal(first.getAttribute("dir"), null);
  assert.equal(first.querySelector("strong")?.getAttribute("dir"), "auto");
  assert.match(cards[1]!.textContent ?? "", /Not used yet/);
  assert.match(cards[2]!.textContent ?? "", /Could not read this file/);
  assert.match(cards[2]!.textContent ?? "", /Analyse again/);
  assert.match(cards[3]!.textContent ?? "", /Reading the shots/);
  assert.equal(view.container.querySelector('[role=tablist] [data-id=media] .cs-count')?.textContent, "1", "one file still analysing");
  await view.unmount();
});

test("media view: empty state, upload with progress, then the stored asset joins the library", async () => {
  FakeXhr.all = []; FakeXhr.manual = true;
  server.state = mediaStudio([]);
  const view = await mount();
  await openMediaTab(view);
  assert.match(view.container.querySelector(".cs-media-empty")?.textContent ?? "", /Edit with your own footage/);
  const input = view.container.querySelector("[data-testid=media-input]");
  assert.equal(input?.getAttribute("accept")?.includes(".mp4"), true);
  assert.equal(input?.getAttribute("accept")?.includes(".heic"), false);
  await setFile(input, mediaFile("holiday clip.mp4", 2000));
  await view.settle();
  const xhr = FakeXhr.all.at(-1)!;
  assert.equal(xhr.method, "POST");
  assert.match(xhr.url, /\/api\/creative-studio\/media\/upload\?/);
  assert.match(decodeURIComponent(xhr.url), /name=holiday clip\.mp4/);
  assert.match(xhr.url, /sessionId=/);
  await act(async () => { xhr.progress(1000, 2000); });
  const row = view.container.querySelector(".cs-upload")!;
  assert.match(row.textContent ?? "", /holiday clip\.mp4/);
  assert.match(row.textContent ?? "", /50%/);
  assert.equal(row.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow"), "50");
  // The server stored it and the next state poll lists it.
  server.state!.media = [asset("holida", "holiday clip.mp4", { status: "analyzing" })];
  server.revision++;
  await act(async () => { xhr.finish(200, { asset: server.state!.media![0] }); });
  await view.settle(8);
  assert.equal(view.container.querySelectorAll(".cs-upload").length, 0, "the finished upload leaves the queue");
  assert.equal(view.container.querySelectorAll(".cs-mcard").length, 1);
  FakeXhr.manual = false;
  await view.unmount();
});

test("media view: cancel aborts the request; HEIC and unsupported files are refused before any upload", async () => {
  FakeXhr.all = []; FakeXhr.manual = true;
  server.state = mediaStudio([]);
  const view = await mount();
  await openMediaTab(view);
  const input = view.container.querySelector("[data-testid=media-input]");
  await setFile(input, mediaFile("IMG_0001.HEIC"));
  assert.equal(FakeXhr.all.length, 0, "HEIC never reaches the server");
  assert.match(view.container.querySelector(".cs-media-notices")?.textContent ?? "", /IMG_0001\.HEIC: export it as JPEG first/);
  await setFile(input, mediaFile("notes.pdf"));
  assert.equal(FakeXhr.all.length, 0);
  assert.match(view.container.querySelector(".cs-media-notices")?.textContent ?? "", /notes\.pdf: this file type is not supported/);
  await setFile(input, mediaFile("a.mp4"));
  await view.settle();
  assert.equal(FakeXhr.all.length, 1);
  await click(view.container.querySelector(".cs-upload .cs-media-x"));
  assert.equal(FakeXhr.all[0]!.aborted, true);
  assert.equal(view.container.querySelectorAll(".cs-upload").length, 0);
  FakeXhr.manual = false;
  await view.unmount();
});

test("media detail: shots and transcript from the analysis route, remove refusal names the scenes", async () => {
  server.state = mediaStudio();
  server.media = (path) => {
    if (path === "media/analysis") return json({ analysis: {
      version: 1, assetId: clip.id, kind: "video", analyzedAt: 5, probe: { width: 1920, height: 1080 }, colors: ["#ff7a59", "#1d2a44"], warnings: [],
      shots: [
        { index: 0, start: 0, end: 7, keyframe: `.polyth/creative-studio/${SESSION}/media/${clip.id}/frames/shot-000.jpg`, luma: 0.7, motion: 0.4, saturation: 0.5, colors: [] },
        { index: 1, start: 7, end: 42, keyframe: `.polyth/creative-studio/${SESSION}/media/${clip.id}/frames/shot-001.jpg`, luma: 0.5, motion: 0.8, saturation: 0.5, colors: [] },
      ],
      audio: { loudness: 0.4, speech: [], transcript: { lines: [{ start: 3, end: 5, text: "look at the waves" }], machine: true } },
    } });
    if (path === "media/remove") return json({ error: "invalid-input", message: "beach.mp4 is used by scene Skyline; take it out of the scene first" }, 400);
    return undefined;
  };
  const view = await mount();
  await openMediaTab(view);
  await click(view.container.querySelector(".cs-mcard-main"));
  await view.settle(8);
  const sheet = view.container.querySelector(".test-dialog")!;
  assert.equal(sheet.querySelectorAll(".cs-shots li").length, 2);
  assert.match(sheet.textContent ?? "", /Machine transcript, may contain mistakes/);
  assert.match(sheet.textContent ?? "", /look at the waves/);
  assert.match(sheet.textContent ?? "", /Scene 1 · Skyline/);
  assert.equal(sheet.querySelectorAll(".cs-palette li").length, 2);
  assert.equal(sheet.querySelector("video")?.getAttribute("src")?.includes("proxy.mp4"), true);
  confirms.length = 0; confirmAnswer = true;
  await click(byText(sheet, "button", "Remove"));
  await view.settle(6);
  assert.match(confirms[0] ?? "", /Remove "beach\.mp4"/);
  assert.match(view.container.querySelector(".test-dialog [role=alert]")?.textContent ?? "", /used by scene Skyline/);
  assert.ok(server.requests.some((request) => request.path === "media/remove" && (request.body as { id: string }).id === clip.id));
  assert.equal(Boolean(view.container.querySelector(".test-dialog")), true, "the sheet stays open on a refusal");
  server.media = undefined;
  await view.unmount();
});

test("media detail: the video's sound becomes the soundtrack (confirmed when a song exists); transcription warns first", async () => {
  server.state = mediaStudio();
  server.media = (path) => {
    if (path === "media/analysis") return json({ analysis: null });
    if (path === "media/soundtrack") return json({ audio: { path: "x/audio/beach.m4a" } });
    if (path === "media/analyze") return json({ asset: clip });
    return undefined;
  };
  const view = await mount();
  await openMediaTab(view);
  await click(view.container.querySelector(".cs-mcard-main"));
  await view.settle(6);
  confirms.length = 0; confirmAnswer = false;
  await click(byText(view.container, ".test-dialog button", "Use its sound as the soundtrack"));
  await view.settle();
  assert.match(confirms[0] ?? "", /already has a song/);
  assert.equal(server.requests.some((request) => request.path === "media/soundtrack"), false, "declined: nothing posted");
  confirmAnswer = true;
  await click(byText(view.container, ".test-dialog button", "Use its sound as the soundtrack"));
  await view.settle();
  const post = server.requests.find((request) => request.path === "media/soundtrack")!;
  assert.deepEqual({ id: (post.body as { id: string }).id, session: post.session }, { id: clip.id, session: SESSION });
  confirms.length = 0;
  await click(byText(view.container, ".test-dialog button", "Transcribe speech"));
  await view.settle();
  assert.match(confirms[0] ?? "", /dictation engine.*cloud/);
  assert.equal((server.requests.find((request) => request.path === "media/analyze")!.body as { transcribe: boolean }).transcribe, true);
  server.media = undefined;
  await view.unmount();
});

test("an asset chip in the dock phrases the request with the asset id and name", async () => {
  server.state = mediaStudio();
  server.media = (path) => (path === "media/analysis" ? json({ analysis: null }) : undefined);
  const view = await mount();
  await openMediaTab(view);
  await click(view.container.querySelector(".cs-mcard-main"));
  await view.settle(4);
  await click(byText(view.container, ".test-dialog button", "Ask the agent…"));
  await view.settle(3);
  assert.equal(Boolean(view.container.querySelector(".test-dialog")), false, "the sheet closes");
  const chip = view.container.querySelector(".cs-dock-asset");
  assert.match(chip?.textContent ?? "", /beach\.mp4/);
  await type(view.container.querySelector(".cs-dock-input"), "cut the first three seconds");
  await act(async () => { (view.container.querySelector(".cs-dock-send") as HTMLElement).click(); });
  await view.settle(4);
  assert.equal(view.calls.sent.at(-1)![1], `[Creative Studio] About the video "beach.mp4" (media ${clip.id}): cut the first three seconds`);
  assert.equal(Boolean(view.container.querySelector(".cs-dock-asset")), false, "one request, then the chip clears");
  server.media = undefined;
  await view.unmount();
});

test("soundtrack switch: Sound view patches format.soundtrack and the top bar names the mode", async () => {
  server.state = mediaStudio();
  const view = await mount();
  await click(view.container.querySelector("[role=tablist] [data-id=sound]"));
  const radios = [...view.container.querySelectorAll(".cs-soundtrack [role=radio]")];
  assert.deepEqual(radios.map((radio) => radio.textContent), ["A song", "The footage's own sound"]);
  await click(radios[1]);
  await view.settle(4);
  const patch = server.requests.filter((request) => request.path === "state" && request.method === "POST").at(-1)!.body as { patch: { format: { soundtrack: string } } };
  assert.equal(patch.patch.format.soundtrack, "footage");
  assert.match(view.container.querySelector(".cs-top-meta")?.textContent ?? "", /Footage sound/);
  await view.unmount();
});

test("montage flow: footage without a song validates, files upload after the chat is adopted, the brief lists them", async () => {
  FakeXhr.all = []; FakeXhr.manual = false;
  const view = await mount();
  await click(byText(view.container, ".cs-kind strong", "Edit from my footage")?.closest("label"));
  await type(view.container.querySelector(".cs-hero-input"), "A warm recap of our beach weekend with the best shots");
  await submit(view); // Song (optional)
  assert.equal(stepLabel(view.container), "Song");
  await submit(view);
  assert.equal(stepLabel(view.container), "Footage");
  await submit(view);
  assert.equal(stepLabel(view.container), "Footage", "a montage needs its files");
  assert.match(view.container.textContent ?? "", /Add at least one photo or video/);
  const input = view.container.querySelector("[data-testid=footage-input]");
  await setFile(input, mediaFile("IMG.HEIC"));
  assert.match(view.container.textContent ?? "", /IMG\.HEIC: export it as JPEG first/);
  await setFile(input, mediaFile("beach.mp4", 3000));
  assert.match(view.container.querySelector(".cs-footage-list")?.textContent ?? "", /beach\.mp4/);
  assert.equal(view.container.querySelector(".cs-soundtrack, .cs-choices")?.textContent?.includes("The footage's own sound"), true);
  for (const expected of ["Style", "Format", "Review"]) { await submit(view); assert.equal(stepLabel(view.container), expected); }
  assert.match(view.container.querySelector(".cs-summary")?.textContent ?? "", /Footage1 files/);
  await submit(view);
  await view.settle(12);
  const init = (server.requests.find((request) => request.method === "POST" && request.path === "state")!.body as { init: Record<string, unknown> }).init;
  assert.equal(init.mediaKind, "montage");
  assert.equal(init.soundtrack, "footage");
  assert.equal(server.requests.some((request) => request.path === "upload"), false, "no song uploaded");
  assert.equal(FakeXhr.all.length, 1);
  assert.match(decodeURIComponent(FakeXhr.all[0]!.url), /media\/upload\?.*name=beach\.mp4/);
  const [, brief] = view.calls.sent[0]!;
  assert.match(brief, /Footage \(my own photos and videos\):\n- beach\.mp4 \(video\)/);
  assert.match(brief, /creative_media_analyze/);
  assert.match(brief, /the footage's own sound carries the video/);
  assert.equal(brief.includes("The song:"), false);
  await view.unmount();
});

test("montage quick flow needs footage on the one screen", async () => {
  localStorage.setItem("polyth.creative-studio.level", "quick");
  const view = await mount();
  await click(byText(view.container, ".cs-kind strong", "Edit from my footage")?.closest("label"));
  await type(view.container.querySelector(".cs-hero-input"), "A warm recap of our beach weekend with the best shots");
  await submit(view);
  assert.equal(view.calls.sent.length, 0);
  assert.match(view.container.textContent ?? "", /Add at least one photo or video/);
  await setFile(view.container.querySelector("[data-testid=footage-input]"), mediaFile("a.jpg"));
  await submit(view);
  await view.settle(10);
  assert.equal(view.calls.sent.length, 1);
  await view.unmount();
});

test("Ukrainian copy for the Media view, the empty state and the wizard step", async () => {
  server.state = mediaStudio([]);
  const view = await mount({ locale: "uk" });
  assert.equal(view.container.querySelector("[role=tablist] [data-id=media]")?.textContent, "Медіа");
  await openMediaTab(view);
  assert.match(view.container.querySelector(".cs-media-empty")?.textContent ?? "", /Монтаж із вашого матеріалу/);
  assert.match(view.container.querySelector(".cs-media-empty")?.textContent ?? "", /Додати фото й відео/);
  await view.unmount();
  server.state = null;
  const wizard = await mount({ locale: "uk" });
  assert.match(wizard.container.querySelector(".cs-kinds")?.textContent ?? "", /Монтаж із мого матеріалу/);
  await wizard.unmount();
});
