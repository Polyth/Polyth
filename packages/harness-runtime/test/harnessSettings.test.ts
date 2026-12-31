import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { Window } from "happy-dom";
import type { CapabilityMutability, CapabilityProjectionMode, HarnessSnapshot } from "@polyth/contracts";
import type { WebPackageHost } from "@polyth/web-sdk";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const { en: enMessages } = await import("../src/i18n/en.ts");
/** The shell's lookup over the package's English catalog. */
const enTranslate = (key: string, values: Record<string, string | number> = {}) =>
  ((enMessages as Record<string, string>)[key] ?? key).replace(/\{(\w+)\}/g, (_: string, name: string) => String(values[name] ?? `{${name}}`));

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  requestAnimationFrame: (callback: FrameRequestCallback) => { callback(0); return 1; },
  cancelAnimationFrame: () => {},
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type RequestRecord = { method: string; path: string; body?: unknown };
let snapshots: HarnessSnapshot[] = [];
let failure: { path: string; message: string; when?: (url: URL) => boolean } | undefined;
const requests: RequestRecord[] = [];
type StoredList = Record<string, { enabled: boolean; priority: number }>;
let storedList: StoredList = {};
let listRevision = 0;
const controlRecords = new Map<string, { values: Record<string, unknown>; revision: number }>();

globalThis.fetch = (async (input, init) => {
  const url = new URL(String(input), "http://localhost:3000");
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
  requests.push({ method, path: `${url.pathname}${url.search}`, body });
  if (failure?.path === url.pathname && (!failure.when || failure.when(url))) {
    return new Response(JSON.stringify({ message: failure.message }), { status: 503 });
  }
  if (url.pathname === "/api/harnesses/roster") {
    return new Response(JSON.stringify(snapshots.map((row) => ({
      identity: { id: row.identity.id, name: row.identity.name, integration: row.identity.integration },
      policy: row.policy,
    }))));
  }
  if (url.pathname === "/api/harnesses/preferences") {
    if (method === "PUT") {
      const input = body as { preferences: StoredList; expectedRevision: number };
      if (input.expectedRevision !== listRevision) return new Response(JSON.stringify({ error: "conflict" }), { status: 409 });
      storedList = { ...storedList, ...input.preferences };
      listRevision += 1;
    }
    return new Response(JSON.stringify({
      revision: listRevision,
      harnesses: { ...Object.fromEntries(snapshots.map((row) => [row.identity.id, { enabled: row.policy.enabled, priority: row.policy.priority }])), ...storedList },
    }));
  }
  const controlRoute = url.pathname.match(/^\/api\/harnesses\/([a-z-]+)\/controls$/);
  if (controlRoute) {
    const record = controlRecords.get(url.searchParams.get("scope")!)!;
    if (method === "PUT") {
      const input = body as { values: Record<string, unknown>; expectedRevision: number };
      if (input.expectedRevision !== record.revision) return new Response(JSON.stringify({ error: "conflict" }), { status: 409 });
      record.values = input.values;
      record.revision += 1;
    }
    return new Response(JSON.stringify(record));
  }
  if (url.pathname.endsWith("/appearance")) return new Response(JSON.stringify({}));
  if (url.pathname.endsWith("/private-sessions")) return new Response(JSON.stringify(body));
  if (url.pathname === "/api/harnesses/snapshots") {
    const selected = url.searchParams.get("harnessId");
    return new Response(JSON.stringify(selected ? snapshots.filter((row) => row.identity.id === selected) : snapshots));
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { HarnessSettings } = await import("../widgets/runtime.tsx");
const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");
const { configurationSections, projectionFacts } = await import("../widgets/presentation.ts");

const flush = async (rounds = 5) => {
  for (let index = 0; index < rounds; index++) await act(async () => { await Promise.resolve(); });
};

const host = (projectId: string, sections: Array<{ id: string; order: number; meta?: Record<string, unknown> }> = []): WebPackageHost => ({
  slots: {
    register: () => () => {},
    list: () => sections,
  },
  store: {
    select: () => projectId,
    getSnapshot: () => ({ activeProjectId: projectId } as never),
    subscribe: () => () => {},
  },
  errors: { friendly: (_action: string, cause: unknown) => cause instanceof Error ? cause.message : String(cause) },
  ui: {
    locale: { get: () => "en", translate: enTranslate },
    Slot: ({ context }: { context?: Record<string, unknown> }) => createElement("div", { className: "fake-contributed-settings" }, `contributed:${String(context?.sectionId ?? "")}`),
  },
} as unknown as WebPackageHost);

const row = (id: string, priority: number, over: Partial<HarnessSnapshot> = {}): HarnessSnapshot => ({
  identity: { id, name: id === "codex" ? "Codex" : id === "cursor" ? "Cursor" : "Manual", integration: `${id} protocol`, version: "1.0" },
  policy: { enabled: true, priority, autoSelect: id !== "cursor" },
  availability: { harnessId: id, state: "ready", installed: true, healthy: true, authenticated: true, checkedAt: 1 },
  context: { spaceId: "space-a", projectId: "p", cwd: "/project", revision: "r1", fetchedAt: 1 },
  ...over,
});

const richCodex = (projectId: string): HarnessSnapshot => row("codex", 10, {
  context: { spaceId: "space-a", projectId, cwd: "/project", revision: "r1", fetchedAt: 1 },
  configuration: {
    pendingChanges: 2,
    restartRequired: true,
    controls: [],
  },
  capabilitySupport: {
    harnessId: "codex",
    kinds: {
      "mcp-server": { modes: ["mcp"], mutability: "immediate", configScope: "project" },
      tool: { modes: ["unsupported"], mutability: "immutable" },
    },
  },
  capabilities: { streaming: true, permissions: false, questions: false, compaction: true, subagents: true, resume: true, fork: false, contextOccupancy: undefined },
});

/** Past the autosave engine's coalescing pause, with its answer applied. */
const saved = async () => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
  await flush();
};

async function mountSettings(testSnapshots: HarnessSnapshot[], projectId: string, sections: Array<{ id: string; order: number; meta?: Record<string, unknown> }> = [], settingsTarget?: { itemId?: string; sectionId?: string }) {
  resetSettingsAutosaveForTest();
  localStorage.clear();
  storedList = {};
  listRevision = 0;
  snapshots = testSnapshots;
  failure = undefined;
  requests.length = 0;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(HarnessSettings, { host: host(projectId, sections), settingsTarget })); });
  await flush();
  return {
    container,
    root,
    unmount: async () => { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

/** Open the Advanced group, then every fold inside it. */
async function openFolds(container: HTMLElement) {
  for (let level = 0; level < 2; level += 1) {
    await act(async () => {
      for (const toggle of container.querySelectorAll<HTMLButtonElement>('.settings-fold-toggle[aria-expanded="false"]')) toggle.click();
    });
  }
}

test("Auto resolves the first ready eligible harness, while manual-only and disabled rows stay out of Auto", async () => {
  const projectId = "settings-auto";
  const view = await mountSettings([
    row("manual", 0, { policy: { enabled: true, priority: 0, autoSelect: false } }),
    row("disabled", 10, { policy: { enabled: false, priority: 10, autoSelect: true } }),
    richCodex(projectId),
    row("cursor", 30, { policy: { enabled: true, priority: 30, autoSelect: true } }),
  ], projectId);
  try {
    assert.match(view.container.textContent ?? "", /New conversations use\s*Codex/);
    const codex = view.container.querySelector(".pkg-harnesses-row-main strong");
    assert.equal(codex?.textContent, "Manual");
    assert.match(view.container.textContent ?? "", /Manual only/);
    assert.match(view.container.textContent ?? "", /Automatic #1/);
    assert.ok([...view.container.querySelectorAll(".pkg-harnesses-route")].some((route) => route.textContent === "Off"));
  } finally {
    await view.unmount();
  }
});

test("mounted settings project metadata shows projection support, unknown facts, unsupported facts, and pending restart state", async () => {
  const projectId = "settings-metadata";
  const view = await mountSettings([richCodex(projectId)], projectId);
  try {
    await act(async () => { view.container.querySelector<HTMLButtonElement>(".pkg-harnesses-row-main")?.click(); });
    await flush();
    await openFolds(view.container);
    const text = view.container.textContent ?? "";
    assert.match(text, /2 changes pending/);
    assert.match(text, /Restart required/);
    assert.match(text, /via MCP/);
    assert.match(text, /Unsupported/);
    assert.match(text, /Not verified/);
    const labels = [...view.container.querySelectorAll<HTMLElement>(".pkg-harnesses-chip")].map((item) => item.getAttribute("aria-label") ?? "").join("\n");
    assert.match(labels, /Configuration scope: project/);
  } finally {
    await view.unmount();
  }
});

test("contributed arbitrary settings appear, open their detail section, and row controls do not open detail", async () => {
  const projectId = "settings-contributions";
  const sections = [{ id: "contribution-registration", order: 20, meta: { harnessId: "codex", sectionId: "custom", label: "Custom settings", handlesPendingChanges: true } }];
  const view = await mountSettings([richCodex(projectId), row("cursor", 20)], projectId, sections);
  try {
    const switchControl = view.container.querySelector<HTMLButtonElement>('[role="switch"]');
    assert.ok(switchControl);
    await act(async () => { switchControl!.click(); });
    await saved();
    assert.equal(view.container.querySelector(".pkg-harnesses-detail"), null, "switching policy must not open detail");
    const preference = requests.find((request) => request.method === "PUT");
    assert.deepEqual((preference?.body as { preferences: Record<string, unknown> } | undefined)?.preferences.codex, { enabled: false, priority: 0 });

    await act(async () => { view.container.querySelector<HTMLButtonElement>(".pkg-harnesses-row-main")?.click(); });
    await flush();
    assert.ok(view.container.querySelector(".pkg-harnesses-detail"), "row opens detail");
    assert.ok(requests.some((request) => request.path.includes("harnessId=codex") && request.path.includes("detail=1")), "detail fetch is scoped to selected harness");
    assert.match(view.container.textContent ?? "", /Custom settings/);
    const review = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Review changes");
    assert.ok(review, "a contribution that handles pending changes owns the review route");
    await act(async () => { review!.click(); });
    await flush();
    assert.match(view.container.textContent ?? "", /contributed:custom/);
    assert.match(view.container.textContent ?? "", /Harnesses/);
  } finally {
    await view.unmount();
  }
});

test("a target a contributed section declares opens that harness on that section", async () => {
  const projectId = "settings-declared-item";
  const sections = [{ id: "contribution-declared", order: 20, meta: { harnessId: "codex", sectionId: "custom", label: "Custom settings", items: ["codex.custom-policy"] } }];
  const view = await mountSettings([richCodex(projectId), row("cursor", 20)], projectId, sections, { itemId: "codex.custom-policy" });
  try {
    assert.ok(view.container.querySelector(".pkg-harnesses-detail"), "the harness detail is open");
    assert.match(view.container.textContent ?? "", /contributed:custom/);
  } finally {
    await view.unmount();
  }
});

test("keyboard reorder sends ordered harness preferences", async () => {
  const projectId = "settings-reorder";
  const view = await mountSettings([row("codex", 10), row("cursor", 20)], projectId);
  try {
    const down = view.container.querySelector<HTMLButtonElement>('[aria-label="Move Codex down"]');
    assert.ok(down);
    await act(async () => { down!.click(); });
    await saved();
    const preference = requests.find((request) => request.method === "PUT");
    assert.deepEqual(preference?.body, { preferences: { cursor: { enabled: true, priority: 0 }, codex: { enabled: true, priority: 10 } }, expectedRevision: 0 });
  } finally {
    await view.unmount();
  }
});

test("drag reorder sends the same ordered harness preferences as keyboard controls", async () => {
  const projectId = "settings-drag-reorder";
  const view = await mountSettings([row("codex", 10), row("cursor", 20)], projectId);
  try {
    const source = view.container.querySelector<HTMLElement>(".pkg-harnesses-row:first-child .pkg-harnesses-drag");
    const target = view.container.querySelector<HTMLElement>(".pkg-harnesses-row:nth-child(2)");
    assert.ok(source);
    assert.ok(target);
    let dragged = "";
    const dataTransfer = {
      setData: (_format: string, value: string) => { dragged = value; },
      getData: (_format: string) => dragged,
    } as unknown as DataTransfer;
    const dragStart = new dom.Event("dragstart", { bubbles: true });
    Object.defineProperty(dragStart, "dataTransfer", { value: dataTransfer });
    const dragOver = new dom.Event("dragover", { bubbles: true, cancelable: true });
    const drop = new dom.Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: dataTransfer });
    await act(async () => {
      source!.dispatchEvent(dragStart as unknown as Event);
      target!.dispatchEvent(dragOver as unknown as Event);
      target!.dispatchEvent(drop as unknown as Event);
    });
    await saved();
    const preference = requests.find((request) => request.method === "PUT");
    assert.deepEqual(preference?.body, { preferences: { cursor: { enabled: true, priority: 0 }, codex: { enabled: true, priority: 10 } }, expectedRevision: 0 });
  } finally {
    await view.unmount();
  }
});

test("auth-required harness opens a sign-in command review dialog", async () => {
  const projectId = "settings-sign-in";
  const view = await mountSettings([row("codex", 10, {
    availability: { harnessId: "codex", state: "auth-required", installed: true, healthy: true, authenticated: false, checkedAt: 1 },
    setup: { signInCommand: "codex auth login", setupUrl: "https://example.test/setup" },
  })], projectId);
  try {
    await act(async () => { view.container.querySelector<HTMLButtonElement>(".pkg-harnesses-row-main")?.click(); });
    await flush();
    const signIn = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Sign in");
    assert.ok(signIn);
    await act(async () => { signIn!.click(); });
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    assert.equal(dialog?.getAttribute("aria-label"), "Sign in to Codex");
    assert.match(dialog?.textContent ?? "", /codex auth login/);
    assert.match(dialog?.textContent ?? "", /Open terminal and sign in/);
  } finally {
    await view.unmount();
    document.body.querySelector<HTMLElement>('[role="dialog"]')?.remove();
  }
});

test("a signed-in harness offers Sign in again from its detail, never as the row's call to action", async () => {
  const projectId = "settings-sign-in-again";
  const view = await mountSettings([row("codex", 10, { setup: { signInCommand: "codex login" } })], projectId);
  try {
    const listButtons = [...view.container.querySelectorAll<HTMLButtonElement>(".pkg-harnesses-row button")].map((button) => button.textContent?.trim());
    assert.ok(!listButtons.includes("Sign in again"), "a ready row stays calm");
    await act(async () => { view.container.querySelector<HTMLButtonElement>(".pkg-harnesses-row-main")?.click(); });
    await flush();
    const again = [...view.container.querySelectorAll<HTMLButtonElement>(".pkg-harnesses-hero button")].find((button) => button.textContent?.trim() === "Sign in again");
    assert.ok(again, "the detail hero offers re-sign-in");
    await act(async () => { again!.click(); });
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    assert.equal(dialog?.getAttribute("aria-label"), "Sign in again to Codex");
    assert.match(dialog?.textContent ?? "", /switch to a different account/);
  } finally {
    await view.unmount();
    document.body.querySelector<HTMLElement>('[role="dialog"]')?.remove();
  }
});

test("returning from a started sign-in re-checks and confirms the new login", async () => {
  sessionStorage.setItem("polyth.harnesses.pending-sign-in", JSON.stringify({ harnessId: "codex", harnessName: "Codex", kind: "sign-in", startedAt: Date.now() }));
  const view = await mountSettings([row("codex", 10)], "settings-pending");
  try {
    await flush();
    assert.ok(requests.some((request) => request.path.includes("/api/harnesses/snapshots") && request.path.includes("force=1")), "the return forces a fresh probe");
    assert.match(view.container.textContent ?? "", /Codex is signed in/);
    const done = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Done");
    await act(async () => { done!.click(); });
    assert.equal(sessionStorage.getItem("polyth.harnesses.pending-sign-in"), null);
    assert.doesNotMatch(view.container.textContent ?? "", /Codex is signed in/);
  } finally {
    await view.unmount();
    sessionStorage.removeItem("polyth.harnesses.pending-sign-in");
  }
});

test("selected harness detail remains visible when its metadata request fails", async () => {
  const projectId = "settings-detail-error";
  const view = await mountSettings([row("codex", 10)], projectId);
  try {
    failure = { path: "/api/harnesses/snapshots", message: "detail unavailable", when: (url) => url.searchParams.has("harnessId") };
    await act(async () => { view.container.querySelector<HTMLButtonElement>(".pkg-harnesses-row-main")?.click(); });
    await flush();
    assert.ok(view.container.querySelector(".pkg-harnesses-detail"));
    assert.match(view.container.querySelector("[role=alert]")?.textContent ?? "", /detail unavailable/);
  } finally {
    await view.unmount();
  }
});

test("settings target opens a contributed section and a new same-valued target reopens it after Back", async () => {
  const projectId = "settings-target";
  const sections = [{ id: "contribution-registration", order: 20, meta: { harnessId: "codex", sectionId: "custom", label: "Custom settings" } }];
  const view = await mountSettings([richCodex(projectId)], projectId, sections, { itemId: "codex", sectionId: "custom" });
  try {
    await flush();
    assert.match(view.container.textContent ?? "", /contributed:custom/);
    await act(async () => { view.container.querySelector<HTMLButtonElement>(".pkg-harnesses-settings-actions button")?.click(); });
    await flush();
    assert.equal(view.container.querySelector(".pkg-harnesses-detail"), null, "Back returns to the list");
    await act(async () => {
      view.root.render(createElement(HarnessSettings, {
        host: host(projectId, sections),
        settingsTarget: { itemId: "codex", sectionId: "custom" },
      }));
    });
    await flush();
    assert.match(view.container.textContent ?? "", /contributed:custom/, "a new target object with the same values reopens the section");
  } finally {
    await view.unmount();
  }
});

test("settings reports catalog errors and detail navigation returns to the harness list", async () => {
  const projectId = "settings-errors";
  const view = await mountSettings([row("codex", 10)], projectId);
  try {
    failure = { path: "/api/harnesses/snapshots", message: "catalog unavailable" };
    await act(async () => { [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Check again")?.click(); });
    await flush();
    assert.match(view.container.querySelector("[role=alert]")?.textContent ?? "", /catalog unavailable/);
    failure = undefined;
    await act(async () => { view.container.querySelector<HTMLButtonElement>(".pkg-harnesses-row-main")?.click(); });
    await flush();
    assert.ok(view.container.querySelector(".pkg-harnesses-detail"));
    await act(async () => { view.container.querySelector<HTMLButtonElement>(".pkg-harnesses-settings-actions button")?.click(); });
    assert.equal(view.container.querySelector(".pkg-harnesses-detail"), null);
  } finally {
    await view.unmount();
  }
});

test("projection helpers distinguish remote denial, explicit unsupported, and missing metadata", () => {
  const base = richCodex("helpers");
  const facts = projectionFacts({ ...base, context: { ...base.context, remote: true }, capabilitySupport: {
    harnessId: "codex",
    kinds: {
      tool: { modes: ["native"], remote: false, mutability: "immediate" },
      skill: { modes: ["unsupported"], mutability: "immutable" },
    },
  } });
  assert.equal(facts.find((fact) => fact.id === "tool")?.value, "Unsupported");
  assert.equal(facts.find((fact) => fact.id === "skill")?.value, "Unsupported");
  assert.equal(facts.find((fact) => fact.id === "instruction")?.value, "Not verified");
  assert.match(facts.find((fact) => fact.id === "tool")?.description ?? "", /remote execution target/);
  assert.deepEqual(configurationSections([
    { id: "z", order: 20, meta: { harnessId: "codex", sectionId: "z", label: "Z" } },
    { id: "a", order: 10, meta: { harnessId: "codex", sectionId: "a", label: "A" } },
    { id: "other", order: 0, meta: { harnessId: "cursor", sectionId: "other" } },
  ], "codex"), [{ id: "a", label: "A", order: 10 }, { id: "z", label: "Z", order: 20 }]);
});

test("projection facts preserve every delivery mode and mutability label", () => {
  const cases: Array<{ mode: CapabilityProjectionMode; value: string; mutability: CapabilityMutability; application?: string }> = [
    { mode: "native", value: "Native", mutability: "immediate", application: "Changes apply right away" },
    { mode: "config", value: "Config", mutability: "session-create", application: "Changes apply to new conversations" },
    { mode: "mcp", value: "via MCP", mutability: "requires-restart", application: "Changes apply after a restart" },
    { mode: "prompt", value: "Prompt", mutability: "immutable", application: "Can’t be changed" },
    { mode: "filesystem", value: "Filesystem", mutability: "immediate", application: "Changes apply right away" },
    { mode: "emulated", value: "Emulated", mutability: "session-create", application: "Changes apply to new conversations" },
    { mode: "unsupported", value: "Unsupported", mutability: "immutable" },
  ];
  for (const item of cases) {
    const facts = projectionFacts({ ...richCodex("projection-modes"), capabilitySupport: {
      harnessId: "codex",
      kinds: { instruction: { modes: [item.mode], mutability: item.mutability, configScope: "project" } },
    } });
    const instruction = facts.find((fact) => fact.id === "instruction");
    assert.equal(instruction?.value, item.value, `${item.mode} label`);
    assert.equal(instruction?.application, item.application, `${item.mode} mutability`);
    assert.equal(instruction?.unsupported, item.mode === "unsupported", `${item.mode} support state`);
  }
});

test("a harness title and color show in settings and save from its Appearance section", async () => {
  const projectId = "settings-appearance";
  const titled = row("codex", 10, { identity: { id: "codex", name: "Work Codex", defaultName: "Codex", color: "#3f7de8", integration: "codex protocol" } });
  const view = await mountSettings([titled], projectId);
  try {
    const tile = view.container.querySelector<HTMLElement>(".pkg-harnesses-row .pkg-harnesses-logo-tile");
    assert.equal(tile?.dataset.tinted, "true");
    assert.equal(tile?.style.getPropertyValue("--pkg-harness-color"), "#3f7de8");
    assert.equal(view.container.querySelector(".pkg-harnesses-row-main strong")?.textContent, "Work Codex");
    await act(async () => { view.container.querySelector<HTMLButtonElement>(".pkg-harnesses-row-main")?.click(); });
    await flush();
    assert.equal(view.container.querySelector(".pkg-harnesses-hero h2")?.textContent, "Work Codex");
    assert.equal(view.container.querySelector(".pkg-harnesses-hero-default")?.textContent, "Codex");

    const field = view.container.querySelector<HTMLInputElement>('input[aria-label="Title for Codex"]');
    assert.equal(field?.value, "Work Codex");
    assert.equal(field?.placeholder, "Codex");
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(field, " Review Codex ");
      field!.dispatchEvent(new (dom as unknown as { Event: typeof Event }).Event("input", { bubbles: true }));
    });
    await act(async () => { field!.dispatchEvent(new (dom as unknown as { FocusEvent: typeof FocusEvent }).FocusEvent("focusout", { bubbles: true })); });
    await flush();
    const saves = () => requests.filter((request) => request.method === "PUT" && request.path === "/api/harnesses/codex/appearance");
    assert.deepEqual(saves().at(-1)?.body, { title: "Review Codex", color: "#3f7de8" });

    const reset = view.container.querySelector<HTMLButtonElement>('button[aria-label="Default color"]');
    assert.equal(reset?.getAttribute("aria-pressed"), "false");
    await act(async () => { reset!.click(); });
    await flush();
    assert.deepEqual(saves().at(-1)?.body, { title: "Review Codex", color: "" });
  } finally {
    await view.unmount();
  }
});

test("private sessions show only for a harness that supports them and save from Use in conversations", async () => {
  const projectId = "settings-private";
  const claude = row("claude", 0, {
    identity: { id: "claude", name: "Claude Code", integration: "Agent SDK" },
    policy: { enabled: true, priority: 0, autoSelect: true, privateSessions: false },
  });
  const view = await mountSettings([claude, row("manual", 10)], projectId, [], { itemId: "claude" });
  try {
    const toggle = () => view.container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Private sessions on Claude Code"]');
    assert.equal(toggle()?.getAttribute("aria-checked"), "false");
    assert.match(view.container.textContent ?? "", /Claude Code saves nothing to its own history/);
    assert.match(view.container.textContent ?? "", /continues from a shortened retelling of the chat and can forget details/, "the hint says what privacy costs");
    assert.match(view.container.textContent ?? "", /helps new conversations only/);
    await act(async () => { toggle()!.click(); });
    await flush();
    const saves = requests.filter((request) => request.method === "PUT" && request.path === "/api/harnesses/claude/private-sessions");
    assert.deepEqual(saves.map((request) => request.body), [{ enabled: true }]);
    assert.equal(toggle()?.getAttribute("aria-checked"), "true");
  } finally {
    await view.unmount();
  }

  const other = await mountSettings([claude, row("manual", 10)], projectId, [], { itemId: "manual" });
  try {
    assert.ok(!other.container.querySelector('button[aria-label^="Private sessions"]'), "no support, no switch");
  } finally {
    await other.unmount();
  }
});

test("a Relay settings detail states the family's vendor policy on overview and hides the duplicate on accounts tab", async () => {
  const projectId = "settings-relay-policy";
  const agyRelay = row("antigravity-relay", 10, {
    identity: {
      id: "antigravity-relay",
      name: "Antigravity · Relay",
      integration: "relay",
      accounts: { family: "antigravity", endpoint: "/api/antigravity/accounts" },
      relay: { family: "antigravity", policy: "unsupported" },
    },
    policy: { enabled: true, priority: 10, autoSelect: false },
  });
  const claudeRelay = row("claude-relay", 20, {
    identity: {
      id: "claude-relay",
      name: "Claude Code · Relay",
      integration: "relay",
      relay: { family: "claude", policy: "tolerated" },
    },
    policy: { enabled: true, priority: 20, autoSelect: false },
  });

  const agyView = await mountSettings([agyRelay, claudeRelay], projectId, [{ id: "harnesses.accounts", order: 3, meta: { harnessId: "*", sectionId: "accounts", label: "Accounts", requires: "accounts" } }], { itemId: "antigravity-relay" });
  try {
    const notice = agyView.container.querySelector('[data-testid="relay-policy-notice"]');
    assert.equal(Boolean(notice), true, "the Relay overview shows its vendor policy");
    assert.equal(notice?.getAttribute("data-policy"), "unsupported");
    assert.match(notice?.textContent ?? "", /Account suspension risk/, "the heading comes from the policy key");
    assert.match(notice?.textContent ?? "", /every Antigravity account on this server suspended/, "the body names the vendor");
    const accountsTab = [...agyView.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent === "Accounts");
    assert.equal(Boolean(accountsTab), true);
    await act(async () => { accountsTab!.click(); });
    await flush();
    assert.equal(agyView.container.querySelector('[data-testid="relay-policy-notice"]') === null, true, "Accounts tab relies on RelayCard without duplicating the detail notice");
  } finally {
    await agyView.unmount();
  }

  const claudeView = await mountSettings([agyRelay, claudeRelay], projectId, [], { itemId: "claude-relay" });
  try {
    const notice = claudeView.container.querySelector('[data-testid="relay-policy-notice"]');
    assert.equal(notice?.getAttribute("data-policy"), "tolerated", "another family states its own policy");
    assert.match(notice?.textContent ?? "", /Several accounts are allowed/);
    assert.match(notice?.textContent ?? "", /Claude Code does not forbid several accounts/);
  } finally {
    await claudeView.unmount();
  }
});

test("a list change made elsewhere is merged with this one and both are kept", async () => {
  const view = await mountSettings([row("codex", 10), row("cursor", 20)], "settings-conflict");
  try {
    // Another device turned Cursor off; this page still holds revision 0.
    storedList = { cursor: { enabled: false, priority: 20 } };
    listRevision = 1;
    await act(async () => { view.container.querySelector<HTMLButtonElement>('[aria-label="Move Codex down"]')!.click(); });
    await saved();
    await saved();
    const writes = requests.filter((request) => request.method === "PUT").map((request) => request.body);
    assert.equal(writes.length, 2, "the stale write, then the merged one");
    assert.deepEqual(writes[1], { preferences: { cursor: { enabled: false, priority: 0 }, codex: { enabled: true, priority: 10 } }, expectedRevision: 1 });
    assert.equal(view.container.querySelector('button[role="switch"][aria-label="Allow Cursor for new conversations"]')?.getAttribute("aria-checked"), "false");
    assert.deepEqual([...view.container.querySelectorAll(".pkg-harnesses-row strong")].map((node) => node.textContent), ["Cursor", "Codex"]);
  } finally {
    await view.unmount();
  }
});

test("the Claude Code reminders switch shows its text in the active language, other controls keep the provider's", async () => {
  const control = (id: string) => ({
    id, label: `provider ${id}`, description: `about ${id}`, kind: "toggle", scope: "harness", placement: "harness-settings",
    applySemantics: "new-session-only", available: true, value: true,
  });
  controlRecords.set("harness", { values: { "claude-code-reminders": true, other: true }, revision: 0 });
  const claude = row("claude", 0, { identity: { id: "claude", name: "Claude Code", integration: "Agent SDK" } });
  claude.configuration = { controls: [control("claude-code-reminders"), control("other")] } as HarnessSnapshot["configuration"];
  const view = await mountSettings([claude], "settings-reminders", [], { itemId: "claude" });
  try {
    await saved();
    const text = view.container.textContent ?? "";
    assert.ok(text.includes(enMessages["harnessruntime.settings.control.claudeReminders.description"]));
    assert.match(text, /future version of Claude Code may ignore this switch/);
    assert.ok(!text.includes("provider claude-code-reminders"));
    assert.ok(text.includes("provider other") && text.includes("about other"));
    await act(async () => { view.container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Claude Code reminders"]')!.click(); });
    await saved();
    const write = requests.findLast((request) => request.method === "PUT" && request.path.includes("/controls?"));
    assert.deepEqual(write?.body, { values: { "claude-code-reminders": false, other: true }, expectedRevision: 0 });
  } finally {
    await view.unmount();
  }
});

test("harness controls autosave per scope with their revision, and an action stays a request", async () => {
  const control = (id: string, over: Record<string, unknown>) => ({
    id, label: id, kind: "toggle", scope: "harness", placement: "harness-settings", applySemantics: "live", available: true, value: false, ...over,
  });
  controlRecords.set("harness", { values: { suggest: false }, revision: 4 });
  controlRecords.set("project", { values: { mode: "a" }, revision: 0 });
  const codex = richCodex("settings-controls");
  codex.configuration = {
    controls: [
      control("suggest", {}),
      control("mode", { kind: "text", scope: "project", value: "a" }),
      control("rebuild", { kind: "action", value: undefined }),
    ],
  } as HarnessSnapshot["configuration"];
  const view = await mountSettings([codex], "settings-controls", [], { itemId: "codex" });
  try {
    await saved();
    await act(async () => { view.container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="suggest"]')!.click(); });
    await saved();
    const write = requests.find((request) => request.method === "PUT" && request.path.includes("/controls?"));
    assert.equal(write?.path, "/api/harnesses/codex/controls?scope=harness&projectId=settings-controls");
    assert.deepEqual(write?.body, { values: { suggest: true }, expectedRevision: 4 });
    assert.ok(requests.some((request) => request.path === "/api/harnesses/codex/controls?scope=project&projectId=settings-controls"), "project controls have their own record");
    assert.equal(requests.some((request) => request.method === "POST" && request.path.includes("/controls/")), false);
    assert.ok([...view.container.querySelectorAll("button")].some((button) => button.textContent === "rebuild"));
  } finally {
    await view.unmount();
  }
});
