// The skill control in the editor's toolbar, mounted for real: what it says,
// what a click sends, and what it asks before anything is lost.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { SkillFolderChangeInput, SkillFolderCopyDto, SkillFolderDto } from "@polyth/contracts/capability-installations";
import type { FileActionsContext, WebPackageHost } from "@polyth/web-sdk";

const dom = new Window({ url: "http://localhost:3000/", width: 1280, height: 800 });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  location: dom.location, HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node,
  Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent,
  getComputedStyle: (element: Element) => dom.getComputedStyle(element as never),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: clearTimeout,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A server that keeps one skill folder and applies changes as the real one does. */
let folder: SkillFolderDto | null = null;
let refusal: string | null = null;
const asked: URLSearchParams[] = [];
const sent: SkillFolderChangeInput[] = [];
/** Skills the Skills page asked for by name. It has none of its own to list. */
const looked: Array<string | null> = [];
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input), "http://localhost:3000");
  if (url.pathname === "/api/skills/library/skill") {
    looked.push(url.searchParams.get("name"));
    return answer({ error: "not-found", message: "skill not found" }, 404);
  }
  if (url.pathname === "/api/skills/library") return answer({ harnesses: [], skills: [], access: { project: true, space: true } });
  if (url.pathname !== "/api/skills/folder") return answer({});
  if (init?.method !== "POST") {
    asked.push(url.searchParams);
    return answer({ skill: folder });
  }
  const change = JSON.parse(String(init.body)) as SkillFolderChangeInput;
  sent.push(change);
  if (refusal) return answer({ error: "forbidden", message: refusal }, 403);
  folder = afterChange(folder!, change);
  return answer({ skill: folder });
}) as typeof fetch;

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { afterChange } = await import("../widgets/skillFileModel.ts");
const { renderSkillOfFile } = await import("../widgets/SkillFileControl.tsx");
const { default: SkillsPage } = await import("../widgets/SkillsPage.tsx");
const { applyProjectUpsert } = await import("../../../apps/web/src/store.ts");
const { default: AlertDialog } = await import("../../../apps/web/src/components/AlertDialog.tsx");

const names = { app: "Bakery", api: "Orders", twin: "Orders" };
for (const [id, name] of Object.entries(names)) applyProjectUpsert({ id, name, path: `/work/${id}/orders`, createdAt: 1 });

const skillOf = (copies: Partial<Record<keyof typeof names, SkillFolderCopyDto>> = {}, more: Partial<SkillFolderDto> = {}): SkillFolderDto => ({
  folder: "skills/notes",
  name: "notes",
  title: "Notes",
  projects: Object.entries(names).map(([id, name]) => ({ id, name, ...(copies[id as keyof typeof names] ? { copy: copies[id as keyof typeof names]! } : {}) })),
  access: { project: true, space: true },
  ...more,
});

const errors: string[] = [];
const opened: unknown[] = [];
const host = {
  errors: { show: (message: string) => { errors.push(message); } },
  navigation: { openSettingsPage: (...target: unknown[]) => { opened.push(target); } },
} as unknown as WebPackageHost;

beforeEach(() => {
  folder = skillOf();
  refusal = null;
  for (const list of [asked, sent, looked, errors, opened]) list.length = 0;
});

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((done) => setTimeout(done, 0)); }); };
let mounted = 0;
async function mount(more: Partial<FileActionsContext> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  // Answers are kept per file, so every test opens a file of its own.
  let context: FileActionsContext = {
    projectId: "app", sessionId: null, path: `skills/notes-${++mounted}/SKILL.md`, dirty: false, revision: 1, save: async () => true, ...more,
  };
  const render = async (next: Partial<FileActionsContext> = {}) => {
    context = { ...context, ...next };
    await act(async () => { root.render(createElement("div", null, renderSkillOfFile(host, context), createElement(AlertDialog))); });
    await settle();
  };
  await render();
  return { container, render, unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
}

const click = async (element: Element | null | undefined) => {
  assert.ok(element, "the control is there");
  await act(async () => { element.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
  await settle();
};
const chip = () => document.querySelector<HTMLButtonElement>(".skill-file .picker-chip");
const says = () => chip()?.querySelector(".picker-chip-text")?.textContent;
const rows = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((row) => [
  row.querySelector(".palette-label")!.textContent,
  row.getAttribute("aria-selected") === "true",
  row.querySelector(".palette-meta")?.textContent ?? "",
]);
const row = (label: string, at = 0) =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].filter((option) => option.querySelector(".palette-label")!.textContent === label)[at];
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === label);
const dialog = () => document.querySelector('[role="alertdialog"], [role="dialog"].alert-dialog, .alert-dialog');

test("a file of no skill gets no control, and one outside any skill folder is never asked about", async () => {
  const code = await mount({ path: "src/app.ts" });
  try {
    assert.ok(!chip());
    assert.equal(asked.length, 0);
  } finally { await code.unmount(); }

  folder = null;
  const view = await mount();
  try {
    assert.equal(asked.length, 1);
    assert.ok(!chip());
  } finally { await view.unmount(); }
});

test("the list installs the skill for this project, another one, and everywhere", async () => {
  const view = await mount({ sessionId: "chat", repositoryId: "repo" });
  try {
    assert.deepEqual(Object.fromEntries(asked[0]!), { projectId: "app", path: `skills/notes-${mounted}/SKILL.md`, sessionId: "chat", repositoryId: "repo" });
    assert.equal(says(), "Install skill");
    await click(chip());
    assert.deepEqual(rows(), [
      ["All projects", false, "New ones too"],
      ["Bakery", false, "This project"],
      // Projects of one name are told apart by their folders.
      ["Orders", false, "api/orders"],
      ["Orders", false, "twin/orders"],
    ]);

    await click(row("Bakery"));
    assert.equal(says(), "In this project");
    await click(row("Orders", 1));
    assert.equal(says(), "In 2 projects");
    assert.ok(row("Bakery"), "the list stays open between clicks");
    await click(row("All projects"));
    assert.equal(says(), "In all projects");
    assert.deepEqual(rows().map(([, selected]) => selected), [true, false, false, false]);
    assert.deepEqual(sent.map(({ projectId, path, sessionId, repositoryId, ...places }) => places), [{ add: ["app"] }, { add: ["twin"] }, { space: true }]);
    assert.ok(sent.every((change) => change.sessionId === "chat" && change.repositoryId === "repo"), "a change names the same checkout as the question");
  } finally { await view.unmount(); }
});

test("the settings link opens this skill", async () => {
  folder = skillOf({ app: { state: "current" } });
  const view = await mount();
  try {
    await click(chip());
    await click(button("Skill settings"));
    assert.deepEqual(opened, [["skills", { itemId: "skills.catalog", input: "notes" }]]);
  } finally { await view.unmount(); }

  opened.length = 0;
  folder = skillOf({ app: { state: "outdated", name: "jottings" } });
  const renamed = await mount();
  try {
    await click(chip());
    await click(button("Skill settings"));
    assert.deepEqual(opened, [["skills", { itemId: "skills.catalog", input: "jottings" }]], "Polyth still knows it by the old name");
  } finally { await renamed.unmount(); }
});

test("the Skills page opens the skill a target names, and its list for a target that names none", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const go = async (input?: string) => {
    const settingsTarget = { pageId: "skills", itemId: "skills.catalog", ...(input ? { input } : {}) };
    await act(async () => { root.render(createElement(SkillsPage, { settingsTarget })); });
    await settle();
  };
  try {
    await go("notes");
    assert.deepEqual(looked, ["notes"]);
    assert.ok(container.querySelector(".skills-detail"));
    await go();
    assert.ok(!container.querySelector(".skills-detail"));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("hidden characters ask before a text nobody agreed to goes anywhere", async () => {
  folder = skillOf({ api: { state: "outdated" } }, { hiddenText: true });
  const newer = await mount();
  try {
    await click(chip());
    await click(row("Bakery"));
    assert.ok(dialog(), "what is installed elsewhere is an older text");
    await click(button("Cancel"));
    assert.equal(sent.length, 0);
  } finally { await newer.unmount(); }

  folder = skillOf({ api: { state: "current" } }, { hiddenText: true });
  const same = await mount();
  try {
    await click(chip());
    await click(row("Bakery"));
    assert.deepEqual(sent.map((change) => change.add), [["app"]], "this very text is installed already");
  } finally { await same.unmount(); }
});

test("edits still in the editor are saved into the file before it is installed", async () => {
  let saves = 0;
  let saved = false;
  const view = await mount({ dirty: true, save: async () => { saves++; return saved; } });
  try {
    await click(chip());
    await click(row("Bakery"));
    assert.equal(saves, 1);
    assert.equal(sent.length, 0, "a file that could not be saved is not installed");
    saved = true;
    await click(row("Bakery"));
    assert.deepEqual(sent.map((change) => change.add), [["app"]]);
    await click(row("Bakery"));
    assert.equal(saves, 2, "taking the skill back needs no save");
  } finally { await view.unmount(); }
});

test("a file is judged by what it says once it is saved, not by what the disk held before", async () => {
  folder = skillOf({}, { problem: "no-description" });
  const view = await mount({ dirty: true, save: async () => { folder = skillOf({}, { hiddenText: true }); return true; } });
  try {
    await click(chip());
    assert.ok(row("Bakery"), "the missing description may be among the unsaved edits");
    await click(row("Bakery"));
    assert.ok(dialog(), "hidden characters in those edits ask too");
    await click(button("Cancel"));
    assert.equal(sent.length, 0);
  } finally { await view.unmount(); }

  folder = skillOf({}, { problem: "no-description" });
  const still = await mount({ dirty: true });
  try {
    await click(chip());
    await click(row("Bakery"));
    assert.equal(sent.length, 0);
    assert.match(errors[0]!, /description/);
  } finally { await still.unmount(); }
});

test("an older copy can be brought up to the file", async () => {
  folder = skillOf({ app: { state: "outdated" }, api: { state: "current" } });
  const view = await mount();
  try {
    await click(chip());
    assert.deepEqual(rows()[1], ["Bakery", true, "Older version"]);
    await click(button("Update"));
    assert.deepEqual(sent.map((change) => change.refresh), [true]);
    assert.ok(!button("Update"));
  } finally { await view.unmount(); }
});

test("nothing is replaced or lost without a yes", async () => {
  folder = skillOf({ app: { state: "other" }, api: { state: "current", edited: true } });
  const view = await mount();
  try {
    await click(chip());
    await click(row("Bakery"));
    assert.ok(dialog(), "another skill of this name asks first");
    await click(button("Cancel"));
    assert.equal(sent.length, 0);

    await click(row("Bakery"));
    await click(button("Replace"));
    assert.deepEqual(sent.map(({ add, replace }) => ({ add, replace })), [{ add: ["app"], replace: true }]);

    if (!row("Orders")) await click(chip());
    await click(row("Orders"));
    assert.ok(dialog(), "a copy someone changed asks first");
    await click(button("Cancel"));
    assert.equal(sent.length, 1);
  } finally { await view.unmount(); }
});

test("a refused change says why and shows what is really there", async () => {
  refusal = "Only administrators can do this";
  const view = await mount();
  try {
    await click(chip());
    await click(row("All projects"));
    assert.deepEqual(errors, ["Only administrators can do this"]);
    assert.equal(says(), "Install skill");
  } finally { await view.unmount(); }
});

test("a file that cannot be installed, or a person who may not, gets the reason instead of a list", async () => {
  folder = skillOf({}, { problem: "no-description" });
  const broken = await mount();
  try {
    await click(chip());
    assert.deepEqual(rows(), []);
    assert.match(document.querySelector(".palette-empty")!.textContent!, /description/);
  } finally { await broken.unmount(); }

  folder = skillOf({}, { access: { project: false, space: false } });
  const viewer = await mount();
  try {
    assert.ok(!chip(), "a viewer has nothing to do with a skill nobody installed");
  } finally { await viewer.unmount(); }

  folder = skillOf({}, { space: { state: "current" }, access: { project: true, space: false } });
  const member = await mount();
  try {
    assert.equal(says(), "In all projects");
    await click(chip());
    assert.deepEqual(rows(), []);
    assert.match(document.querySelector(".palette-empty")!.textContent!, /admin/i);
  } finally { await member.unmount(); }
});

test("a save, and a file changed by an agent, ask again", async () => {
  const view = await mount();
  try {
    assert.equal(asked.length, 1);
    folder = skillOf({ app: { state: "outdated" } });
    await view.render({ revision: 2 });
    assert.equal(asked.length, 2);
    assert.ok(button("Update"));

    const announce = (detail: unknown) => act(async () => { window.dispatchEvent(new CustomEvent("polyth:files-changed", { detail })); });
    await announce({ projectId: "api", path: "skills/notes/SKILL.md" });
    await announce({ projectId: "app", path: "src/app.ts" });
    assert.equal(asked.length, 2, "another project, or a file of no skill, changes nothing here");
    await announce({ projectId: "app", path: "skills/notes/run.py" });
    assert.equal(asked.length, 3);
  } finally { await view.unmount(); }
});
