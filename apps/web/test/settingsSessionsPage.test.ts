// Settings → Sessions owns defaults and technical behavior, not session
// browsing. Mount the real page and keep the getSnapshot-loop regression guard.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { Project, SessionProjection } from "@polyth/contracts";

// happy-dom globals must exist before react-dom/client (and the store's
// localStorage-backed actions) initialize.
const dom = new Window();
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { fetch?: unknown }).fetch = async () => ({
  ok: true,
  status: 200,
  statusText: "OK",
  json: async () => ({ days: 30, cutoff: 1, eligibleCount: 2 }),
  text: async () => "",
});

// node --test cannot load JSX — route .tsx through the esbuild transform hook.
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const {
  activateProject, beginProjectListRequest, getState, publishProjectList, setAgents, setModels, setSessions, updateSettings,
} = await import("../src/store.ts");
const { default: SessionsPage } = await import("../src/components/settings/SessionsPage.tsx");
const { default: ModelPicker } = await import("../../../packages/models/widgets/ModelPicker.tsx");
const { setRoleKind } = await import("../src/rolePrefs.ts");
const { resolveAlert, useAlert } = await import("../src/alerts.ts");
const { getSessionDefaults, parseSessionDefaults, setSessionDefaults } = await import("../src/sessionDefaults.ts");
const { default: ProjectCleanupSections } = await import("../src/components/settings/ProjectCleanupSections.tsx");

// Cleanup lives on Settings → Projects, per project.
const cleanupFor = (projectId = "p1") => createElement(ProjectCleanupSections, { projectId, projectIds: ["p1", "p2"] });
const retentionOf = (projectId = "p1") => getSessionDefaults().projectRetention?.[projectId];

const session = (over: Partial<SessionProjection>): SessionProjection => ({
  id: "s", projectId: "p", title: "session", status: "idle",
  createdAt: Date.now() - 60_000, updatedAt: Date.now() - 30_000,
  ...over,
});

const project = (over: Partial<Project> = {}): Project => ({
  id: "p-settings",
  path: "/repo/settings",
  name: "Settings project",
  createdAt: Date.now(),
  ...over,
});

function publishProjects(projects: Project[]): void {
  const ticket = beginProjectListRequest();
  assert.equal(publishProjectList(ticket, projects), "published");
}

test("settings Sessions page renders defaults and never lists sessions", async () => {
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

  publishProjects([project()]);
  activateProject("p-settings");
  setModels([{
    providerID: "openai",
    modelID: "gpt-test",
    providerName: "OpenAI",
    name: "GPT Test",
  }]);
  setAgents([
    { name: "build", mode: "primary" },
    { name: "review", mode: "subagent" },
    { name: "plan", mode: "primary" },
    { name: "compaction", mode: "all" },
  ]);
  setRoleKind("build", "subagent");
  setRoleKind("review", "main");
  setSessions("p-settings", [
    session({ id: "s1", projectId: "p-settings", title: "Fix the flaky test" }),
    session({ id: "s2", projectId: "p-settings", title: "Ship the release", status: "working", updatedAt: Date.now() - 5_000 }),
  ]);
  setSessions("p-other", [
    session({ id: "s3", projectId: "p-other", title: "Other project session" }),
  ]);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(SessionsPage)); });
    await act(async () => { await Promise.resolve(); });
    // The everyday settings stand alone; the closed Advanced group names the rest.
    assert.equal(container.querySelectorAll(".model-picker").length, 1);
    assert.equal(container.querySelector('button[role="switch"][aria-label="Delete failed startup sessions"]'), null);
    const advanced = container.querySelector<HTMLButtonElement>(".settings-fold.is-section .settings-fold-toggle");
    assert.equal(advanced?.getAttribute("aria-expanded"), "false");
    assert.match(advanced?.textContent ?? "", /Default agent.*Small model.*Compaction model.*Walkthrough model.*Delete failed startup sessions/);
    await act(async () => { advanced?.click(); });
    const text = container.textContent ?? "";
    // The settings shell owns the sole page title; page content starts with
    // the first meaningful section instead of repeating a subtitle.
    assert.doesNotMatch(text, /Set defaults and retention for sessions/);
    assert.match(text, /New sessions/);
    assert.match(text, /New sessions will start with/);
    assert.match(text, /Default model/);
    assert.match(text, /Default thinking/);
    assert.match(text, /Default agent/);
    assert.match(text, /Small model/);
    assert.match(text, /Walkthrough model/);
    assert.match(text, /Behavior/);
    assert.match(text, /Default sessions loaded/);
    assert.match(text, /How many sessions the navigator shows/);
    assert.equal(
      container.querySelector<HTMLInputElement>('input[aria-label="Default sessions loaded"]')?.value,
      "6",
    );
    assert.match(text, /Delete failed startup sessions/);
    // Cleanup and Archive moved to Settings → Projects, per project.
    assert.doesNotMatch(text, /Clean up automatically|Delete archives older than/);
    const headings = [...container.querySelectorAll(".settings-section-title")].map((node) => node.textContent);
    assert.deepEqual(headings, ["New sessions", "Long conversations", "Behavior", "Advanced"]);
    assert.doesNotMatch(text, /__default__|When sessions expire/);
    assert.doesNotMatch(text, /Fix the flaky test|Ship the release|Other project session/);
    assert.equal(container.querySelectorAll(".model-picker").length, 3);
    assert.equal(container.querySelectorAll(".model-picker-trigger").length, 3);
    assert.equal(
      container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Delete failed startup sessions"]')?.getAttribute("aria-checked"),
      "true",
    );
    const agentPicker = container.querySelector<HTMLButtonElement>('button[aria-label="Default agent"]');
    assert.ok(agentPicker);
    await act(async () => { agentPicker.click(); });
    const agentOptions = [...document.querySelectorAll<HTMLElement>('[role="option"] .palette-label')]
      .map((option) => option.textContent);
    assert.deepEqual(agentOptions, ["OpenCode agent default", "review", "plan"]);

    await act(async () => {
      setSessions("p-settings", [
        session({ id: "s4", projectId: "p-settings", title: "Still not settings content" }),
      ]);
    });
    assert.doesNotMatch(container.textContent ?? "", /Still not settings content/);

    assert.equal(
      errors.filter((e) => /getSnapshot|Maximum update depth/i.test(e)).length,
      0,
      `render loop reported: ${errors.join("\n")}`,
    );
  } finally {
    console.error = originalError;
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("large navigator defaults require an explicit performance confirmation", async () => {
  updateSettings({ defaultVisibleSessionCount: 6 });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(SessionsPage)); });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Default sessions loaded"]');
    assert.ok(input);
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set;
      assert.ok(setValue);
      setValue.call(input, "21");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    assert.match(document.body.textContent ?? "", /Load more sessions\?/);
    assert.equal(getState().settings.defaultVisibleSessionCount, 6);

    const apply = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Apply");
    assert.ok(apply);
    await act(async () => { apply.click(); });
    assert.equal(getState().settings.defaultVisibleSessionCount, 21);
  } finally {
    updateSettings({ defaultVisibleSessionCount: 6 });
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("isolated sessions are skipped until the person accepts what cleaning them removes", async () => {
  setSessionDefaults({ retentionAction: "archive", retentionDays: 30, retentionSkipIsolated: undefined, projectRetention: undefined });
  const requests: Array<{ url: string; body?: string }> = [];
  const originalFetch = globalThis.fetch;
  const stubbed = originalFetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    return ({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ days: 30, cutoff: 1, eligibleCount: 2, succeeded: [], failed: [] }),
      text: async () => "",
    });
  }) as unknown as typeof fetch;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const toggle = () => container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Skip isolated sessions"]')!;
  let shownAlert: string | undefined;
  const AlertProbe = () => { shownAlert = useAlert()?.message; return null; };
  const countRequests = () => requests.filter(({ url }) => url.includes("/api/session-retention") && url.includes("target=sessions"));
  try {
    await act(async () => { root.render(createElement("div", null, cleanupFor(), createElement(AlertProbe))); });
    await act(async () => { await Promise.resolve(); });

    // On by default, and the count on screen leaves isolated sessions out.
    assert.equal(toggle().getAttribute("aria-checked"), "true");
    assert.match(container.textContent ?? "", /Sessions with their own checkout stay, with their changes\./);
    assert.ok(countRequests().length > 0);
    assert.ok(countRequests().every(({ url }) => !url.includes("skipIsolated")), "an older server sees the same request");
    assert.ok(countRequests().every(({ url }) => url.includes("projectId=p1")), "the count covers only this project");

    // Declining changes nothing.
    await act(async () => { toggle().click(); });
    assert.match(shownAlert ?? "", /including changes that were never merged\. This cannot be undone\./);
    await act(async () => { resolveAlert(false); });
    assert.equal(retentionOf(), undefined);
    assert.equal(toggle().getAttribute("aria-checked"), "true");

    // Accepting counts them, and the button acts on what it counted.
    await act(async () => { toggle().click(); });
    await act(async () => { resolveAlert(true); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(retentionOf()?.skipIsolated, false);
    assert.equal(retentionOf("p2")?.skipIsolated, undefined, "another project keeps its own choice");
    assert.equal(toggle().getAttribute("aria-checked"), "false");
    assert.match(container.textContent ?? "", /Their checkouts and branches are removed, including changes that were never merged\./);
    assert.ok(countRequests().at(-1)?.url.includes("skipIsolated=false"));
    const archiveNow = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Archive now");
    assert.ok(archiveNow);
    await act(async () => { archiveNow.click(); });
    await act(async () => { await Promise.resolve(); });
    const run = requests.find(({ body }) => body?.includes("\"action\":\"archive\""));
    assert.equal(JSON.parse(run!.body!).skipIsolated, false);
    assert.equal(JSON.parse(run!.body!).projectId, "p1");

    // Going back to skipping needs no question.
    await act(async () => { toggle().click(); });
    assert.equal(retentionOf()?.skipIsolated, true);
  } finally {
    globalThis.fetch = stubbed;
    setSessionDefaults({ retentionSkipIsolated: undefined, projectRetention: undefined });
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("the setting survives the synced record's parser only as a real boolean", () => {
  assert.equal(parseSessionDefaults(JSON.stringify({ retentionSkipIsolated: false })).retentionSkipIsolated, false);
  assert.equal(parseSessionDefaults(JSON.stringify({ retentionSkipIsolated: true })).retentionSkipIsolated, true);
  assert.equal("retentionSkipIsolated" in parseSessionDefaults(JSON.stringify({ retentionSkipIsolated: "false" })), false);
  assert.equal("retentionSkipIsolated" in parseSessionDefaults("{}"), false);
});

test("automatic cleanup: archiving needs no question, unattended deletion always does", async () => {
  updateSettings({ autoCleanupExpiredSessions: false });
  setSessionDefaults({ retentionAction: "archive", retentionDays: 30, projectRetention: undefined });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const toggle = () => container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Archive automatically"], button[role="switch"][aria-label="Delete automatically"]')!;
  const segment = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === label)!;
  const typeDays = async (value: string) => {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Expire sessions after (days)"]')!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set;
      setValue?.call(input, value);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[aria-label="Expire sessions after (days)"]')!
        .dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
  };
  try {
    await act(async () => { root.render(cleanupFor()); });
    await act(async () => { await Promise.resolve(); });

    // Archiving is reversible: on at once.
    await act(async () => { toggle().click(); });
    assert.equal(retentionOf()?.autoCleanup, true);
    assert.equal(retentionOf("p2")?.autoCleanup, false);
    assert.match(container.textContent ?? "", /Expired sessions are archived automatically\. Checked every hour\./);

    // Moving a running automation to Delete asks first; declining changes nothing.
    await act(async () => { segment("Delete").click(); });
    assert.equal(retentionOf()?.action ?? "archive", "archive");
    await act(async () => { resolveAlert(false); });
    assert.equal(retentionOf()?.action ?? "archive", "archive");

    await act(async () => { segment("Delete").click(); });
    await act(async () => { resolveAlert(true); });
    assert.equal(retentionOf()?.action, "delete");
    assert.match(container.textContent ?? "", /Expired sessions are deleted permanently, with no further confirmation/);

    // A shorter period widens unattended deletion: a declined one restores the field.
    await typeDays("2");
    assert.equal(retentionOf()?.days ?? 30, 30);
    await act(async () => { resolveAlert(false); });
    assert.equal(retentionOf()?.days ?? 30, 30);
    assert.equal(
      container.querySelector<HTMLInputElement>('input[aria-label="Expire sessions after (days)"]')?.value,
      "30",
    );

    await typeDays("2");
    await act(async () => { resolveAlert(true); });
    assert.equal(retentionOf()?.days ?? 30, 2);

    // A longer period only narrows it.
    await typeDays("40");
    assert.equal(retentionOf()?.days ?? 30, 40);

    // Off needs no question; back on with Delete selected asks again.
    await act(async () => { toggle().click(); });
    assert.equal(retentionOf()?.autoCleanup, false);
    assert.match(container.textContent ?? "", /Off\. Expired sessions stay until you clean them up below\./);

    await act(async () => { toggle().click(); });
    assert.equal(retentionOf()?.autoCleanup, false);
    await act(async () => { resolveAlert(true); });
    assert.equal(retentionOf()?.autoCleanup, true);
  } finally {
    resolveAlert(false);
    updateSettings({ autoCleanupExpiredSessions: false });
    setSessionDefaults({ retentionAction: "archive", retentionDays: 30, projectRetention: undefined });
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("the first project edit carries the older global choice to every project and turns it off", async () => {
  updateSettings({ autoCleanupExpiredSessions: true });
  setSessionDefaults({ retentionAction: "delete", retentionDays: 12, archiveRetentionDays: 60, projectRetention: undefined });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(cleanupFor("p2")); });
    await act(async () => { await Promise.resolve(); });
    // Until then a project shows what the older choice does.
    const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Archive automatically"], button[role="switch"][aria-label="Delete automatically"]')!;
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    await act(async () => { toggle.click(); });
    assert.deepEqual(retentionOf("p2"), { autoCleanup: false, days: 12, action: "delete", archiveDays: 60 });
    assert.deepEqual(retentionOf("p1"), { autoCleanup: true, days: 12, action: "delete", archiveDays: 60 });
    // An older client that drops the map then cleans up nothing.
    assert.equal(getState().settings.autoCleanupExpiredSessions, false);
    assert.deepEqual(parseSessionDefaults(JSON.stringify(getSessionDefaults())).projectRetention, getSessionDefaults().projectRetention);
  } finally {
    updateSettings({ autoCleanupExpiredSessions: false });
    setSessionDefaults({ retentionAction: "archive", retentionDays: 30, archiveRetentionDays: undefined, projectRetention: undefined });
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("a project's Cleanup and Archive sections, off until the person turns them on", async () => {
  setSessionDefaults({ projectRetention: undefined });
  updateSettings({ autoCleanupExpiredSessions: false });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(cleanupFor()); });
    await act(async () => { await Promise.resolve(); });
    const text = container.textContent ?? "";
    assert.match(text, /Expire sessions after/);
    assert.match(text, /When cleaning up/);
    assert.match(text, /Applies to your own chats in this project\. Chats still in use are always skipped/);
    assert.match(text, /Off\. Expired sessions stay until you clean them up below\./);
    assert.equal(
      container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Archive automatically"], button[role="switch"][aria-label="Delete automatically"]')?.getAttribute("aria-checked"),
      "false",
    );
    assert.match(text, /Expired sessions right now: 2\./);
    assert.match(text, /Delete archives older than/);
    assert.match(text, /Delete all archives/);
    assert.doesNotMatch(text, /Manual Cleanup/i);
    const headings = [...container.querySelectorAll(".settings-section-title")].map((node) => node.textContent);
    assert.deepEqual(headings, ["Cleanup", "Archive"]);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("deleting from the archive automatically is its own switch and always asks first", async () => {
  setSessionDefaults({ projectRetention: undefined, archiveRetentionDays: undefined });
  updateSettings({ autoCleanupExpiredSessions: false });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let shownAlert: string | undefined;
  const AlertProbe = () => { shownAlert = useAlert()?.message; return null; };
  const toggle = () => container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Delete from archive automatically"]')!;
  const typeArchiveDays = async (value: string) => {
    const selector = 'input[aria-label="Delete archives older than (days)"]';
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>(selector)!;
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLInputElement>(selector)!
        .dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
  };
  try {
    await act(async () => { root.render(createElement("div", null, cleanupFor(), createElement(AlertProbe))); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(toggle().getAttribute("aria-checked"), "false");
    assert.match(container.textContent ?? "", /Off\. Archives stay until you delete them here\./);
    // The expired-session switch reads as auto-archive while the action is Archive.
    assert.ok(container.querySelector('button[role="switch"][aria-label="Archive automatically"]'));

    await act(async () => { toggle().click(); });
    assert.match(shownAlert ?? "", /Delete archives older than 30 days automatically from now on\?/);
    await act(async () => { resolveAlert(false); });
    assert.equal(retentionOf()?.autoDeleteArchives, undefined);

    await act(async () => { toggle().click(); });
    await act(async () => { resolveAlert(true); });
    assert.equal(retentionOf()?.autoDeleteArchives, true);
    assert.equal(retentionOf()?.autoCleanup, false, "auto-archive is a separate choice");
    assert.equal(retentionOf("p2")?.autoDeleteArchives, undefined);
    assert.match(container.textContent ?? "", /Archives older than 30 days are deleted permanently/);

    // A shorter period while on asks; a declined one restores the field.
    await typeArchiveDays("3");
    await act(async () => { resolveAlert(false); });
    assert.equal(retentionOf()?.archiveDays ?? 30, 30);
    assert.equal(container.querySelector<HTMLInputElement>('input[aria-label="Delete archives older than (days)"]')?.value, "30");
    await typeArchiveDays("3");
    await act(async () => { resolveAlert(true); });
    assert.equal(retentionOf()?.archiveDays, 3);

    // Off needs no question.
    await act(async () => { toggle().click(); });
    assert.equal(retentionOf()?.autoDeleteArchives, false);
  } finally {
    resolveAlert(false);
    setSessionDefaults({ projectRetention: undefined });
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("Settings → Sessions no longer carries cleanup", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(SessionsPage)); });
    assert.equal(container.querySelector('button[aria-label="Archive automatically"]'), null);
    assert.equal(container.querySelector('input[aria-label="Delete archives older than (days)"]'), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("session defaults remain available when no project is active", async () => {
  publishProjects([]);
  activateProject(null);
  setSessions("p-settings", []);
  setSessions("p-other", []);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(SessionsPage)); });
    assert.match(container.textContent ?? "", /Default model/);
    assert.match(container.textContent ?? "", /Default thinking/);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("model picker renders a contributed catalog header inside its overlay", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(ModelPicker, {
        models: [{ providerID: "openai", modelID: "gpt-test", name: "GPT Test" }],
        onPick: () => {},
        header: createElement("div", { "data-test-harness-tabs": true }, "OpenCode  Codex"),
      }));
    });
    assert.equal(document.body.querySelector("[data-test-harness-tabs]"), null, "the contribution stays lazy while the picker is closed");
    await act(async () => { container.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click(); });
    assert.equal(
      document.body.querySelector("[data-test-harness-tabs]")?.textContent,
      "OpenCode  Codex",
    );
    assert.ok(document.body.querySelector(".model-picker-header"), "the contribution precedes the model catalog");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("model picker returns the harness identity for colliding provider/model ids", async () => {
  let picked: { harnessId?: string; providerID: string; modelID: string } | undefined;
  const models = [
    { harnessId: "acp-a", providerID: "shared", modelID: "same", name: "From A" },
    { harnessId: "acp-b", providerID: "shared", modelID: "same", name: "From B" },
  ];
  const picker = (harnessId: string) => createElement(ModelPicker, {
    harnessId,
    models,
    value: { harnessId: "acp-a", providerID: "shared", modelID: "same" },
    onPick: (model) => { picked = model; },
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(picker("acp-a")); });
    await act(async () => { container.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click(); });
    const rowsA = [...document.body.querySelectorAll<HTMLElement>('.model-picker-row[role="option"]')];
    assert.equal(rowsA.length, 1, "the picker displays the currently selected harness catalog");
    assert.equal(rowsA[0]?.textContent?.includes("From A"), true);

    // The parent owns harness selection and passes its scope through
    // ModelPicker.harnessId. Simulate that selection change here; equal
    // provider/model ids remain distinct in the returned routing identity.
    await act(async () => { root.render(picker("acp-b")); });
    const rowsB = [...document.body.querySelectorAll<HTMLElement>('.model-picker-row[role="option"]')];
    assert.equal(rowsB.length, 1);
    assert.equal(rowsB[0]?.textContent?.includes("From B"), true);
    await act(async () => { rowsB[0]!.click(); });
    assert.deepEqual(picked, { harnessId: "acp-b", providerID: "shared", modelID: "same" });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("default visible session count input does not commit on composing Enter", async () => {
  updateSettings({ defaultVisibleSessionCount: 6 });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(SessionsPage)); });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Default sessions loaded"]');
    assert.equal(input !== null, true, "input is mounted");
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set;
      setValue?.call(input, "10");
      input!.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    assert.equal(getState().settings.defaultVisibleSessionCount, 6);

    // 1. Enter with isComposing: true does not commit
    await act(async () => {
      input!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }));
    });
    assert.equal(getState().settings.defaultVisibleSessionCount, 6, "composing Enter must not commit count");

    // 2. Enter with keyCode: 229 does not commit
    await act(async () => {
      input!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, keyCode: 229 }));
    });
    assert.equal(getState().settings.defaultVisibleSessionCount, 6, "keyCode 229 Enter must not commit count");

    // 3. Normal Enter commits
    await act(async () => {
      input!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    assert.equal(getState().settings.defaultVisibleSessionCount, 10, "normal Enter commits count");
  } finally {
    updateSettings({ defaultVisibleSessionCount: 6 });
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("sessions page model picker mounts slot header with harness routing context", async () => {
  const { registerSlot } = await import("../src/slots.ts");
  let capturedContext: Record<string, unknown> | undefined;
  const unregister = registerSlot("modelPicker.header", "test-sessions-header", (context) => {
    capturedContext = context;
    return createElement("div", { "data-test-sessions-header": true }, "Test Harness Header");
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(SessionsPage)); });
    const trigger = container.querySelector<HTMLButtonElement>(".model-picker-trigger");
    assert.ok(trigger);
    await act(async () => { trigger.click(); });
    const headerEl = document.body.querySelector("[data-test-sessions-header]");
    assert.ok(headerEl, "opening the picker renders the modelPicker.header contribution");
    assert.ok(capturedContext, "the slot contribution receives context");
    assert.equal(typeof capturedContext.onSelectHarness, "function", "context includes onSelectHarness");
  } finally {
    unregister();
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

