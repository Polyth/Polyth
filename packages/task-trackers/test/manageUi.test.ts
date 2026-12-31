import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { TaskTrackerTaskDto } from "@polyth/contracts";
import type { WebPackageHost, WidgetPlugin } from "@polyth/web-sdk";
import type { TaskTrackerManagementDto } from "../src/types.ts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
if (typeof window.matchMedia !== "function") {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return false; },
    }),
  });
}
Object.defineProperty(globalThis, "requestAnimationFrame", {
  configurable: true,
  value: (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  },
});
Object.defineProperty(globalThis, "cancelAnimationFrame", {
  configurable: true,
  value: () => undefined,
});
Object.defineProperty(globalThis, "getComputedStyle", {
  configurable: true,
  value: (elt: Element) =>
    (window as unknown as Window).getComputedStyle(elt as never),
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("./tsxHooks.mjs", import.meta.url);
const { hostUi, installTestHost } = await import("./hostUi.ts");
installTestHost();

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../widgets/api.ts");
const { TaskTrackerManagement } = await import("../widgets/management.tsx");
const { ConnectWizard } = await import("../widgets/connect.tsx");
const { summarizeProgress } = await import("../widgets/overview.tsx");
const { enabledWidgetPlugin, createTaskTrackerInstaller, TASK_TRACKER_WIDGET_PLUGIN } = await import("../widgets/plugin.tsx");
const store = await import("../widgets/store.ts");
const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");
const { DEFAULT_TASK_TRACKER_PREFERENCES, mergePreferences } = await import("../src/types.ts");

const settle = async (turns = 3): Promise<void> => {
  for (let index = 0; index < turns; index++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
};

/** Past the autosave engine's coalescing delay, until the answer is shown. */
const saved = async (): Promise<void> => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 220)); });
  await settle();
};

/** A new browser: no cached settings, documents or unsent changes. */
const forget = (): void => {
  store.resetManagementForTests();
  resetSettingsAutosaveForTest();
  localStorage.clear();
};

const setControlValue = (control: HTMLInputElement, value: string): void => {
  Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set?.call(control, value);
  control.dispatchEvent(new Event("input", { bubbles: true }));
};

const buttonByText = (root: ParentNode, text: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === text) as HTMLButtonElement | undefined;

const managementState = (overrides: Partial<TaskTrackerManagementDto> = {}): TaskTrackerManagementDto => ({
  preferences: DEFAULT_TASK_TRACKER_PREFERENCES,
  connections: [],
  providers: [
    { provider: "jira", mode: "demo", configured: false, requiredEnv: [], enabled: true, source: "demo" },
    { provider: "trello", mode: "demo", configured: false, requiredEnv: [], enabled: true, source: "demo" },
  ],
  vaultAvailable: true,
  canManage: true,
  ...overrides,
});

const openAdvanced = (container: HTMLElement) => act(async () => {
  container.querySelector<HTMLButtonElement>(".settings-fold-toggle")!.click();
});

async function mount(element: ReturnType<typeof createElement>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

test("overview progress counts unknown statuses as open work", () => {
  const task = (category: TaskTrackerTaskDto["status"]["category"]) => ({
    status: { id: category, name: category, category },
  }) as TaskTrackerTaskDto;
  const summary = summarizeProgress([task("done"), task("in_progress"), task("unknown"), task("todo")]);
  assert.deepEqual(summary.counts, { todo: 2, in_progress: 1, done: 1 });
  assert.equal(summary.done, 0.25);
  assert.equal(summarizeProgress([]).done, 0);
});

test("widget preferences narrow the registered catalog and the installer follows changes", async () => {
  const narrowed = enabledWidgetPlugin({
    "task-trackers.board": true,
    "task-trackers.linked-task": false,
    "task-trackers.overview": true,
  });
  assert.deepEqual(narrowed.widgets?.map((widget) => widget.id), ["task-trackers.board", "task-trackers.overview"]);

  store.resetManagementForTests();
  const original = api.taskTrackerSettings;
  api.taskTrackerSettings = async () => managementState({
    preferences: mergePreferences(DEFAULT_TASK_TRACKER_PREFERENCES, { widgets: { "task-trackers.overview": false } }),
  });
  const registered: WidgetPlugin[] = [];
  let disposed = 0;
  const host = {
    widgets: { registerPlugin: (plugin: WidgetPlugin) => { registered.push(plugin); return () => { disposed++; }; } },
    ui: hostUi,
    errors: { friendly: (action: string) => action },
  } as unknown as WebPackageHost;
  try {
    const dispose = createTaskTrackerInstaller(host)();
    assert.equal(registered[0], TASK_TRACKER_WIDGET_PLUGIN, "the full catalog registers immediately");
    await settle();
    assert.deepEqual(registered.at(-1)?.widgets?.map((widget) => widget.id), ["task-trackers.board", "task-trackers.linked-task"]);
    store.applyManagement(managementState());
    assert.equal(registered.at(-1)?.widgets?.length, 3, "turning a widget back on re-registers it");
    dispose();
    assert.equal(disposed, registered.length);
    store.applyManagement(managementState({
      preferences: mergePreferences(DEFAULT_TASK_TRACKER_PREFERENCES, { widgets: { "task-trackers.board": false } }),
    }));
    assert.equal(disposed, registered.length, "a disposed installer stops following preferences");
  } finally {
    api.taskTrackerSettings = original;
    store.resetManagementForTests();
  }
});

test("management page toggles services, features, and widgets through the settings API", async () => {
  forget();
  const originals = { settings: api.taskTrackerSettings, update: api.taskTrackerUpdateSettings };
  const patches: unknown[] = [];
  let current = managementState({
    connections: [{
      provider: "jira",
      method: "api-token",
      account: { name: "Ada Dev", email: "dev@acme.test", site: "https://acme.atlassian.net" },
      connectedAt: Date.now(),
      verifiedAt: Date.now(),
      revision: 1,
    }],
  });
  current.providers[0] = { ...current.providers[0]!, mode: "live", configured: true, source: "connection" };
  api.taskTrackerSettings = async () => current;
  api.taskTrackerUpdateSettings = async (patch) => {
    patches.push(patch);
    current = { ...current, preferences: mergePreferences(current.preferences, patch), revision: patches.length };
    return current;
  };
  const view = await mount(createElement(TaskTrackerManagement));
  try {
    const text = view.container.textContent ?? "";
    assert.match(text, /Ada Dev/);
    assert.match(text, /Connected/);
    assert.match(text, /Connect Trello/);
    assert.ok(buttonByText(view.container, "Reconnect"));
    assert.ok(buttonByText(view.container, "Test connection"));

    const trelloSwitch = view.container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Use Trello"]');
    assert.ok(trelloSwitch);
    await act(async () => { trelloSwitch.click(); });
    await saved();
    const trelloOff = mergePreferences(DEFAULT_TASK_TRACKER_PREFERENCES, { providers: { trello: false } });
    assert.deepEqual(patches[0], { ...trelloOff, expectedRevision: 0 }, "the whole value, against the revision shown");
    assert.equal(view.container.querySelector(".tt-service-card.trello .tt-collapse")?.getAttribute("data-open"), "false");

    await openAdvanced(view.container);
    const switches = [...view.container.querySelectorAll<HTMLButtonElement>('.set-row [role="switch"]')];
    assert.equal(switches.length, 7, "three features, three widgets and agent automation");
    await act(async () => { switches[0]!.click(); });
    await saved();
    const handoffOff = mergePreferences(trelloOff, { agentHandoff: false });
    assert.deepEqual(patches[1], { ...handoffOff, expectedRevision: 1 });

    // Agent automation is off by default: its column and stop kinds stay out of
    // the way until a Space turns it on.
    assert.equal(view.container.querySelector(".tt-automation"), null, "automation settings hide while off");
    await act(async () => { switches[6]!.click(); });
    await saved();
    assert.deepEqual(patches[2], { ...mergePreferences(handoffOff, { automation: { enabled: true } }), expectedRevision: 2 });
    assert.ok(view.container.querySelector(".tt-automation"), "turning it on reveals the column and stop kinds");

    await act(async () => { buttonByText(view.container, "Disconnect")!.click(); });
    assert.match(view.container.textContent ?? "", /Remove the saved credential\?/, "disconnect asks before removing");
    await act(async () => { buttonByText(view.container, "Keep")!.click(); });
    assert.doesNotMatch(view.container.textContent ?? "", /Remove the saved credential\?/);
  } finally {
    await view.unmount();
    api.taskTrackerSettings = originals.settings;
    api.taskTrackerUpdateSettings = originals.update;
    forget();
  }
});

test("a conflicting settings save re-reads and keeps the other admin's change", async () => {
  forget();
  const originals = { settings: api.taskTrackerSettings, update: api.taskTrackerUpdateSettings };
  const sent: Array<Parameters<typeof api.taskTrackerUpdateSettings>[0]> = [];
  let current = managementState({ revision: 3 });
  api.taskTrackerSettings = async () => current;
  api.taskTrackerUpdateSettings = async (patch) => {
    sent.push(patch);
    if (patch.expectedRevision !== current.revision) {
      throw Object.assign(new Error("changed elsewhere"), { status: 409, code: "conflict" });
    }
    current = { ...current, preferences: mergePreferences(current.preferences, patch), revision: current.revision! + 1 };
    return current;
  };
  const view = await mount(createElement(TaskTrackerManagement));
  try {
    // Another admin turns handoff off after this page read the settings.
    current = managementState({
      revision: 4,
      preferences: mergePreferences(DEFAULT_TASK_TRACKER_PREFERENCES, { agentHandoff: false }),
    });
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Use Trello"]')!.click();
    });
    await saved();
    await saved();
    assert.deepEqual(sent.map((item) => item.expectedRevision), [3, 4]);
    assert.equal(sent[1]!.agentHandoff, false, "the untouched field takes the server's value");
    assert.deepEqual(sent[1]!.providers, { jira: true, trello: false, linear: true });
    assert.equal(current.revision, 5);
    assert.equal(
      view.container.querySelector('.set-row [role="switch"]')?.getAttribute("aria-checked"),
      "false",
      "agent handoff, the first feature row",
    );
  } finally {
    await view.unmount();
    api.taskTrackerSettings = originals.settings;
    api.taskTrackerUpdateSettings = originals.update;
    forget();
  }
});

test("the automation column is sent on blur, and a blank one is kept on the device", async () => {
  forget();
  const originals = { settings: api.taskTrackerSettings, update: api.taskTrackerUpdateSettings };
  const sent: Array<Parameters<typeof api.taskTrackerUpdateSettings>[0]> = [];
  let current = managementState({
    revision: 1,
    preferences: mergePreferences(DEFAULT_TASK_TRACKER_PREFERENCES, { automation: { enabled: true } }),
  });
  api.taskTrackerSettings = async () => current;
  api.taskTrackerUpdateSettings = async (patch) => {
    sent.push(patch);
    current = { ...current, preferences: mergePreferences(current.preferences, patch), revision: current.revision! + 1 };
    return current;
  };
  const view = await mount(createElement(TaskTrackerManagement));
  try {
    await openAdvanced(view.container);
    const input = view.container.querySelector<HTMLInputElement>(".tt-automation-column input")!;
    await act(async () => { input.focus(); });
    await act(async () => { setControlValue(input, "Ready for"); });
    await saved();
    assert.equal(sent.length, 0, "a half-typed name never leaves");
    await act(async () => { setControlValue(input, ""); });
    await act(async () => { input.blur(); });
    await saved();
    assert.equal(sent.length, 0);
    assert.match(view.container.textContent ?? "", /Name the column the task moves to/);
    await act(async () => { input.focus(); });
    await act(async () => { setControlValue(input, "Ready for review"); });
    await act(async () => { input.blur(); });
    await saved();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.automation, { ...current.preferences.automation, column: "Ready for review" });
    assert.equal(sent[0]!.expectedRevision, 1);
    assert.doesNotMatch(view.container.textContent ?? "", /Name the column the task moves to/);
  } finally {
    await view.unmount();
    api.taskTrackerSettings = originals.settings;
    api.taskTrackerUpdateSettings = originals.update;
    forget();
  }
});

test("viewers see management read-only", async () => {
  store.resetManagementForTests();
  const original = api.taskTrackerSettings;
  api.taskTrackerSettings = async () => managementState({ canManage: false, vaultAvailable: false });
  const view = await mount(createElement(TaskTrackerManagement));
  try {
    assert.match(view.container.textContent ?? "", /can view tasks and these settings, but not change them/);
    assert.match(view.container.textContent ?? "", /Credential Vault is off/);
    const switches = [...view.container.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    assert.ok(switches.length > 0 && switches.every((item) => item.disabled));
    assert.equal(buttonByText(view.container, "Connect Jira"), undefined, "only admins see the shared connect action");
    assert.equal(buttonByText(view.container, "Connect my account"), undefined, "viewers cannot connect accounts");
  } finally {
    await view.unmount();
    api.taskTrackerSettings = original;
    store.resetManagementForTests();
  }
});

test("members connect their own account next to the shared one", async () => {
  store.resetManagementForTests();
  const original = api.taskTrackerSettings;
  const originalDisconnect = api.taskTrackerDisconnect;
  const disconnects: string[] = [];
  const personal = {
    provider: "jira" as const,
    method: "api-token" as const,
    account: { name: "Ada Dev", email: "ada@acme.test", site: "https://acme.atlassian.net" },
    connectedAt: 1,
    verifiedAt: 1,
    revision: 1,
  };
  api.taskTrackerSettings = async () => ({
    ...managementState({ canManage: false }),
    canConnect: true,
    personalConnections: [personal],
  });
  api.taskTrackerDisconnect = async (provider, scope) => {
    disconnects.push(`${provider}:${scope}`);
    return { ...managementState({ canManage: false }), canConnect: true, personalConnections: [] };
  };
  const view = await mount(createElement(TaskTrackerManagement));
  try {
    const text = view.container.textContent ?? "";
    assert.match(text, /Only Space admins change shared settings/);
    assert.match(text, /Your account/);
    assert.match(text, /Ada Dev/);
    assert.equal(buttonByText(view.container, "Connect Jira"), undefined);
    assert.ok(buttonByText(view.container, "Connect my account"), "Trello offers a personal connection");
    const jira = view.container.querySelector('[data-settings-item="task-trackers-jira"] .tt-personal');
    const disconnect = [...(jira?.querySelectorAll("button") ?? [])].find((item) => item.textContent?.trim() === "Disconnect");
    assert.ok(disconnect);
    await act(async () => { (disconnect as HTMLButtonElement).click(); });
    await settle();
    assert.deepEqual(disconnects, ["jira:personal"]);
  } finally {
    await view.unmount();
    api.taskTrackerSettings = original;
    api.taskTrackerDisconnect = originalDisconnect;
    store.resetManagementForTests();
  }
});

test("a personal account toggles per Space and admins set the agent policy", async () => {
  forget();
  const originals = {
    settings: api.taskTrackerSettings,
    enabled: api.taskTrackerSetPersonalEnabled,
    policy: api.taskTrackerSetServicePolicy,
    readPolicy: api.taskTrackerServicePolicy,
  };
  let stored = { agentsMayUseService: false, revision: 0 };
  let policyReads = 0;
  api.taskTrackerServicePolicy = async () => { policyReads += 1; return stored; };
  const calls: string[] = [];
  const account = (enabled: boolean) => ({
    id: "jira-1",
    enabled,
    provider: "jira" as const,
    method: "api-token" as const,
    account: { name: "Ada Dev", site: "https://acme.atlassian.net" },
    connectedAt: 1,
    verifiedAt: 1,
    revision: 1,
    enabledRevision: enabled ? 1 : 0,
  });
  const state = (enabled: boolean, agentsMayUseService: boolean) => managementState({
    canConnect: true,
    personalAvailable: true,
    agentsMayUseService,
    policyRevision: stored.revision,
    personalConnections: [account(enabled)],
  });
  api.taskTrackerSettings = async () => state(false, false);
  api.taskTrackerSetPersonalEnabled = async (id, enabled, expectedRevision) => {
    calls.push(`enabled:${id}:${enabled}:${expectedRevision}`);
    return state(enabled, false);
  };
  api.taskTrackerSetServicePolicy = async (value, expectedRevision) => {
    calls.push(`policy:${value}:${expectedRevision}`);
    stored = { agentsMayUseService: value, revision: stored.revision + 1 };
    return state(true, value);
  };
  let view = await mount(createElement(TaskTrackerManagement));
  try {
    assert.match(view.container.textContent ?? "", /Off in this Space/);
    const toggle = view.container.querySelector<HTMLButtonElement>('[aria-label="Use Ada Dev in this Space"]');
    assert.equal(toggle?.getAttribute("aria-checked"), "false");
    await act(async () => { toggle!.click(); });
    await saved();
    assert.equal(view.container.querySelector('[aria-label="Use Ada Dev in this Space"]')?.getAttribute("aria-checked"), "true");

    const row = [...view.container.querySelectorAll(".set-row")]
      .find((item) => /Agents may use the Space account/.test(item.textContent ?? ""));
    const policy = row?.querySelector<HTMLButtonElement>('[role="switch"]');
    assert.equal(policy?.getAttribute("aria-checked"), "false", "off by default");
    await act(async () => { policy!.click(); });
    await saved();
    assert.deepEqual(calls, ["enabled:jira-1:true:0", "policy:true:0"]);

    // Who agents may act as is read again each time the page opens.
    await view.unmount();
    stored = { agentsMayUseService: false, revision: 2 };
    const reads = policyReads;
    view = await mount(createElement(TaskTrackerManagement));
    assert.equal(policyReads, reads + 1);
    const reopened = [...view.container.querySelectorAll(".set-row")]
      .find((item) => /Agents may use the Space account/.test(item.textContent ?? ""));
    assert.equal(reopened?.querySelector('[role="switch"]')?.getAttribute("aria-checked"), "false");
  } finally {
    await view.unmount();
    api.taskTrackerSettings = originals.settings;
    api.taskTrackerSetPersonalEnabled = originals.enabled;
    api.taskTrackerSetServicePolicy = originals.policy;
    api.taskTrackerServicePolicy = originals.readPolicy;
    forget();
  }
});

test("Jira wizard normalizes the site, verifies once, and clears the token", async () => {
  store.resetManagementForTests();
  const original = api.taskTrackerConnectJira;
  const calls: Array<{ site: string; email: string; apiToken: string }> = [];
  let reject = true;
  api.taskTrackerConnectJira = async (input) => {
    calls.push(input);
    if (reject) throw new Error("Jira rejected this email and API token");
    return managementState({
      connections: [{
        provider: "jira", method: "api-token",
        account: { name: "Ada Dev", site: "https://acme.atlassian.net" },
        connectedAt: 1, verifiedAt: 1, revision: 1,
      }],
    });
  };
  let closed = false;
  const view = await mount(createElement(ConnectWizard, { provider: "jira", onClose: () => { closed = true; } }));
  try {
    const scope = document.body;
    const site = scope.querySelector<HTMLInputElement>('.tt-wizard input[autocomplete="url"]');
    assert.ok(site);
    assert.equal(buttonByText(scope, "Continue")?.disabled, true);
    await act(async () => { setControlValue(site, "acme"); });
    assert.match(scope.querySelector(".tt-site-preview")?.textContent ?? "", /https:\/\/acme\.atlassian\.net/);
    await act(async () => { buttonByText(scope, "Continue")!.click(); });
    assert.equal(scope.querySelector('.tt-stepper li[aria-current="step"]')?.textContent, "2API token");

    const email = scope.querySelector<HTMLInputElement>('.tt-wizard input[type="email"]')!;
    const token = scope.querySelector<HTMLInputElement>('.tt-wizard input[type="password"]')!;
    await act(async () => {
      setControlValue(email, "dev@acme.test");
      setControlValue(token, "bad-token");
    });
    await act(async () => { buttonByText(scope, "Connect")!.click(); });
    await settle();
    assert.deepEqual(calls[0], { site: "https://acme.atlassian.net", email: "dev@acme.test", apiToken: "bad-token" });
    assert.match(scope.textContent ?? "", /didn’t accept these details/);
    assert.equal(scope.querySelector<HTMLInputElement>('.tt-wizard input[type="password"]')?.value, "", "a failed token is cleared");
    assert.equal(scope.querySelector('.tt-stepper li[aria-current="step"]')?.textContent, "2API token", "failure returns to the token step");

    reject = false;
    await act(async () => { setControlValue(scope.querySelector<HTMLInputElement>('.tt-wizard input[type="password"]')!, "good-token"); });
    await act(async () => { buttonByText(scope, "Connect")!.click(); });
    await settle();
    assert.match(scope.textContent ?? "", /Jira is connected/);
    assert.match(scope.textContent ?? "", /Ada Dev/);
    assert.equal(store.managementSnapshot().data?.connections[0]?.account.name, "Ada Dev", "the shared cache updates");
    await act(async () => { buttonByText(scope, "Done")!.click(); });
    assert.equal(closed, true);
  } finally {
    await view.unmount();
    api.taskTrackerConnectJira = original;
    store.resetManagementForTests();
  }
});
