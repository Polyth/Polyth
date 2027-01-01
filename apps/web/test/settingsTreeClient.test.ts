// What the settings pages for agents say about the client, held to the client
// itself with every package they name running in it: the person has a word for
// each name, each value survives the client's own readers, and all that
// Settings finds is there.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { Window } from "happy-dom";
import { filled } from "../../../packages/server/src/settingsTree/source.ts";
import { choices, placesOf, setAt, valueOf, type Values } from "../../../packages/server/src/settingsTree/values.ts";
import { root, settingsPages, valuesOf } from "../../../packages/server/test/settingsPagesKit.ts";

register("./tsxHooks.mjs", import.meta.url);
const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage, getComputedStyle: dom.getComputedStyle.bind(dom),
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event, CustomEvent: dom.CustomEvent,
  fetch: async () => new Response("{}", { status: 404 }),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

const { api } = await import("@polyth/session/web-api");
const { setLocale } = await import("../src/i18n/index.ts");
const { createPackageActivation } = await import("../src/packages/activation.ts");
const { settingsText } = await import("../src/packages/settingsPage.ts");
const { webPackageHost } = await import("../src/packages/webHost.ts");
const { listSettingsItems } = await import("../src/settings/registry.ts");
const sync = await import("../src/settingsSync.ts");

/** Names that are the same in every language, and two their page shows as the harness gives them. */
const PROPER = new Set([
  "claude.ai connectors", "Claude Code", "Command Code", "Credential Vault", "Google", "Jira", "Judgment", "Linear", "Polyth Link", "Trello",
  "Prompt suggestions", "Native execution mode", "Follow Polyth", "GitHub", "Enter", "Shift+Enter", "Markdown", "JSON", "Polyth", "Tavily",
]);

/** Choices whose values are names of their own, and one of pictures. */
const PROPER_CHOICES = new Set([
  "appearance/scheme", "appearance/background", "appearance/font", "custom-action/icon", "dictation/provider", "dictation/fallbackProvider", "dictation/ttsProvider",
]);

/** What the client takes only with another setting, by `path=value`. */
const NOT_ALONE: Readonly<Record<string, string>> = {
  "voice-mode/standby=wake": "waits for a wake phrase",
  "usage/criticalRemainingPercent=50": "stays under lowRemainingPercent",
};

/** What Settings finds under a name the pages do not have, by why. */
const ELSEWHERE: Readonly<Record<string, readonly string[]>> = {
  "each device keeps its own": [
    "appearance.appIcon", "appearance.sync", "appearance.deviceEffects", "chat.pinLatestPromptPosition", "chat.sendDiagnostics", "notifications.voiceCues", "notifications.haptics",
  ],
  "who a person is and what they sign in with is theirs to change": [
    "users.manage", "git.personProfile", "git.personAccounts", "git.sourceControlProfiles", "git.defaultIdentity", "git.projectIdentity", "git.authentication",
    "judgment.credential", "task-trackers.connect-jira", "task-trackers.connect-trello", "task-trackers.connect-linear",
  ],
  "a tool of its own changes it": ["behavior.instructions", "mcp.install", "mcp.import", "mcp.catalog", "mcp.tools", "mcp.check"],
  "nothing is set there": ["about.version", "about.info", "projects.pages", "task-trackers.widgets"],
  "the pages have it by another name": [
    "sessions.defaultModel", "sessions.chatMemory", "sessions.worktree", "projects.interface", "projects.appearance", "projects.defaultModel", "projects.modelMemory",
    "git.commitStyle", "git.commitDetails", "git.branchTemplate", "git.conflictAgentTarget", "git.display", "git.servicePolicy",
    "judgment.enabled", "judgment.uses", "judgment.provider", "judgment.model", "judges.list", "judges.builtins", "opencode.runtime-policy",
    "usage.limits.pace", "usage.limits.warnings", "usage.alerts.limits", "usage.alerts.turns",
  ],
};

const sources = settingsPages.flatMap(([id, { documents = [], rows = {} }]) =>
  [...documents, ...Object.values(rows)].map((source) => ({ id, source })));
/** Every name on a page, and the page. */
const names: Array<[name: string, id: string]> = [
  ...settingsPages.map(([id, { title }]): [string, string] => [title, id]),
  ...sources.flatMap(({ id, source }) =>
    ["title" in source ? [source.title] : [], Object.values(source.fields).map(({ title }) => title)].flat().map((name): [string, string] => [name, id])),
];

/** Every value there is to choose, by its name on the page. */
const labels: Array<[label: string, id: string, path: string]> = sources.flatMap(({ id, source }) =>
  Object.entries(source.fields).flatMap(([name, field]) => PROPER_CHOICES.has(`${id}/${name}`) ? []
    : choices(field).filter(([, label]) => /\p{L}{2}/u.test(label)).map(([value, label]): [string, string, string] => [label, id, `${id}/${name}=${value}`])));

const stops: Array<() => void> = [];
before(async () => {
  await Promise.all(settingsPages.map(async ([id]) => {
    const entry = join(root, "packages", id, "widgets/index.tsx");
    if (!existsSync(entry)) return;
    const { default: start } = await import(entry) as typeof import("../../../packages/hotkeys/widgets/index.tsx");
    const activation = createPackageActivation(id, webPackageHost);
    const stop = start(activation.host)();
    stops.push(() => { stop(); activation.dispose(); });
  }));
});
after(async () => {
  for (const stop of stops) stop();
  await dom.happyDOM.close();
});

test("the person's language has a word for every name", async () => {
  await setLocale("uk");
  const unknown = names.filter(([name, id]) => !PROPER.has(name) && settingsText(name, id) === name);
  const unnamed = labels.filter(([label, id]) => !PROPER.has(label) && settingsText(label, id) === label).map(([label, , path]) => `${path}: ${label}`);
  await setLocale("en");
  assert.deepEqual(unknown, [], "use the words of the page, or give its registerPage `words`");
  assert.deepEqual(unnamed, [], "name each value of `options` in the words of the page");
});

test("the client reads back every value kept in the account", async () => {
  let revision = 1;
  /** What the account keeps, and what it kept at first: the client's own defaults. */
  let kept: Values = {};
  api.clientSettings = async () => ({ revision, updatedAt: revision, settings: kept });
  api.clientSettingsSave = async (settings) => {
    kept = settings as Values;
    return { revision: ++revision, updatedAt: revision, settings };
  };
  const settle = async (): Promise<void> => {
    sync.flushSettingsSync();
    await new Promise((resolve) => setTimeout(resolve));
  };
  sync.initSettingsSync();
  await settle();
  await settle();
  const usual = kept;
  const lost: string[] = [];
  for (const { id, source } of sources) {
    if (source.get !== "/api/settings/client") continue;
    const { fields } = filled(source, { project: "p", item: "git" });
    for (const [name, field] of Object.entries(fields)) {
      for (const value of valuesOf(field)) {
        if (NOT_ALONE[`${id}/${name}=${String(value)}`]) continue;
        kept = structuredClone(usual);
        for (const [at, one] of placesOf(field, name, value)) setAt(kept, at, one);
        sync.applyRemoteClientSettings({ revision: ++revision, updatedAt: revision, settings: kept });
        // What the client reads otherwise, it sends back.
        await settle();
        const now = valueOf(field, name, kept);
        // It may add what the value leaves out.
        try { assert.partialDeepStrictEqual(now ?? null, value); } catch { lost.push(`${id}/${name}: ${JSON.stringify(value)} reads as ${JSON.stringify(now)}`); }
      }
    }
  }
  assert.deepEqual(lost, []);
});

test("what Settings finds is on a page for agents, or there is a reason", () => {
  const there = new Set(names.flatMap(([name]) => [name, ...name.split(": ")]));
  const excused = new Set(Object.values(ELSEWHERE).flat());
  const missing = listSettingsItems().filter(({ id, label }) => !there.has(label) && !excused.has(id)).map(({ id, label }) => `${id}: ${label}`);
  assert.deepEqual(missing, []);
});
