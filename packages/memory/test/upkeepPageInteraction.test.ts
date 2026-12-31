// Settings → Memory as a person uses it: the Space's tidying rules (with
// "No schedule" as one of the choices), every project's memory with a way to
// its own Memory page, and one switch for the person's own notes. Mounted
// without a host, so every control is its plain element (a Choice is a <select>).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import { MEMORY_UPKEEP_DEFAULTS, type MemoryUpkeepSettings, type MemoryUpkeepView } from "../src/contracts.ts";
import { personalUpkeepApi, upkeepApi } from "../src/client.ts";
import { englishTranslate } from "../widgets/i18n.ts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost/" });
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
globalThis.fetch = (async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: MemoryOverviewPage } = await import("../widgets/MemoryOverviewPage.tsx");
const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");

const now = Date.now();
const HOUR = 3_600_000;
let rules = { settings: { ...MEMORY_UPKEEP_DEFAULTS } as MemoryUpkeepSettings, revision: "1" };
const rulePatches: Array<Partial<MemoryUpkeepSettings>> = [];
let personal: MemoryUpkeepView = {
  settings: { ...MEMORY_UPKEEP_DEFAULTS, enabled: false, checkFileReferences: false }, included: false, revision: "1", trackingSince: now - 10 * HOUR,
  modelReady: false, memoryOff: false, usage: { notes: 12, bytes: 3_000 },
};
const personalPatches: Array<{ included?: boolean }> = [];

upkeepApi.overview = async () => ({
  projects: [
    {
      projectId: "p-small", name: "Small project", memoryOff: false, usage: { notes: 1, bytes: 900 },
      settings: { ...MEMORY_UPKEEP_DEFAULTS, enabled: false }, ownRules: true, lastRun: undefined,
    },
    {
      projectId: "p-big", name: "Big project", memoryOff: false, usage: { notes: 412, bytes: 230 * 1024 },
      settings: { ...MEMORY_UPKEEP_DEFAULTS }, ownRules: false, nextRunAt: now + 5 * HOUR, icon: "lucide:rocket", color: "#7c5cff",
      lastRun: { runId: "r1", trigger: "threshold", startedAt: now - 2 * HOUR, finishedAt: now - 2 * HOUR, examined: 400, merged: 3, archived: 0, expired: 0, flagged: 0, unflagged: 0, consolidated: 0, modelCalls: 0, pendingGroups: 0 },
    },
    { projectId: "p-empty", name: "Empty project", memoryOff: false, usage: { notes: 0, bytes: 0 }, settings: { ...MEMORY_UPKEEP_DEFAULTS }, ownRules: false, lastRun: undefined },
    { projectId: "p-off", name: "Quiet project", memoryOff: true, usage: { notes: 0, bytes: 0 }, settings: { ...MEMORY_UPKEEP_DEFAULTS }, ownRules: true },
  ],
});
upkeepApi.defaults = async () => rules;
upkeepApi.updateDefaults = async (revision, patch) => {
  assert.equal(revision, rules.revision, "a stale revision would be refused");
  rulePatches.push(patch);
  rules = { settings: { ...rules.settings, ...patch }, revision: String(Number(revision) + 1) };
  return rules;
};
personalUpkeepApi.view = async () => personal;
personalUpkeepApi.update = async (revision, patch) => {
  assert.equal(revision, personal.revision);
  personalPatches.push(patch);
  const included = patch.included ?? personal.included === true;
  personal = { ...personal, included, settings: { ...rules.settings, enabled: included && rules.settings.enabled, checkFileReferences: false }, revision: String(Number(revision) + 1), nextRunAt: now + HOUR };
  return personal;
};

const settle = (ms = 0) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

async function mount() {
  resetSettingsAutosaveForTest();
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  const opened: string[] = [];
  await act(async () => root.render(createElement(MemoryOverviewPage, { t: englishTranslate, locale: "en", openProject: (id: string) => opened.push(id), announce() {} })));
  await settle(20);
  const $$ = <T extends Element = HTMLElement>(selector: string) => [...host.querySelectorAll(selector)] as unknown as T[];
  return { host, opened, $$, async unmount() { await act(async () => root.unmount()); host.remove(); } };
}
const choose = async (select: HTMLSelectElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event);
  });
};
const sectionOf = (page: Awaited<ReturnType<typeof mount>>, heading: string) =>
  page.$$("section.settings-section").find((section) => section.querySelector("h3")?.textContent === heading)!;
/** Open the page's Advanced group and give it back. */
const advanced = async (page: Awaited<ReturnType<typeof mount>>) => {
  const group = page.$$(".settings-fold.is-section")[0]!;
  await act(async () => { group.querySelector<HTMLButtonElement>(".settings-fold-toggle")!.click(); });
  return group;
};
const select = (section: Element, label: string) => section.querySelector(`select[aria-label="${label}"]`) as unknown as HTMLSelectElement | null;

test("projects: memory off last, then most notes; a row says how big it is and when it was tidied, and opens the project's Memory page", async () => {
  const page = await mount();
  try {
    const section = sectionOf(page, "Project memory");
    assert.ok(section, "the list is headed as project memory, not just projects");
    const rows = page.$$(".settings-list-row");
    assert.deepEqual(rows.map((row) => row.querySelector(".settings-list-title > strong")?.textContent), ["Big project", "Small project", "Empty project", "Quiet project"]);
    assert.equal(rows[0]!.querySelector(".settings-list-desc")?.textContent, "412 notes · 230 KB · tidied 2 hours ago");
    assert.equal(rows[0]!.querySelector(".settings-list-meta"), null, "a project on the general rules says nothing about them");
    assert.equal(rows[1]!.querySelector(".settings-list-desc")?.textContent, "1 note · 1 KB · not tidied yet");
    assert.equal(rows[1]!.querySelector(".settings-list-meta")?.textContent, "own rules");
    assert.equal(rows[2]!.querySelector(".settings-list-desc")?.textContent, "No notes yet", "not 0 notes · 0 KB");
    assert.equal(rows[3]!.querySelector(".settings-list-desc")?.textContent, "Memory off");
    assert.ok(rows[3]!.classList.contains("is-inactive"));
    assert.equal(page.$$("button").filter((button) => button.textContent === "Open").length, 0, "the row is the way in, no Open buttons");
    await act(async () => { (rows[0]!.querySelector(".settings-list-hit") as HTMLElement).click(); });
    assert.deepEqual(page.opened, ["p-big"]);
    assert.equal(rows[0]!.querySelector(".settings-list-hit")?.getAttribute("aria-label"), "Open the memory of Big project");
  } finally { await page.unmount(); }
});

test("rules: No schedule is one of the choices; a schedule saves with the browser's zone; daily asks for a time, weekly for a day too; no model passes", async () => {
  const page = await mount();
  try {
    const section = sectionOf(page, "Tidying");
    assert.ok(section, "the rules come first, under Tidying");
    assert.equal(page.host.textContent?.includes("For new projects"), false);
    assert.equal(select(section, "Time"), null, "every 24 hours needs no time of day");
    await choose(select(section, "How often")!, "off");
    await settle(300);
    assert.equal(rulePatches.at(-1)!.enabled, false);
    assert.equal(select(section, "How often")!.value, "off");
    await choose(select(section, "How often")!, "daily");
    await settle(300);
    const sent = rulePatches.at(-1)!;
    assert.deepEqual([sent.enabled, sent.cadence, typeof sent.timeZone], [true, "daily", "string"]);
    assert.ok(select(section, "Time"), "a time of day once it runs daily");
    await choose(select(section, "Time")!, "22");
    await settle(300);
    assert.equal(rules.settings.hour, 22);
    await choose(select(section, "How often")!, "weekly");
    await settle(300);
    assert.ok(select(section, "Day"));
    assert.equal(select(page.host as unknown as Element, "Also tidy when there are more notes than"), null, "the limits wait in Advanced");
    const limits = await advanced(page);
    await choose(select(limits, "Also tidy when there are more notes than")!, "250");
    await settle(300);
    assert.equal(rules.settings.maxNotes, 250);
    assert.equal([...page.host.querySelectorAll("h4")].some((heading) => /model/i.test(heading.textContent ?? "")), false, "the model's help is each project's own choice");
  } finally { await page.unmount(); }
});

test("my personal notes: one switch that tidies them by the same rules", async () => {
  const page = await mount();
  try {
    const section = sectionOf(page, "Tidying");
    const row = section.querySelector('[data-settings-item="memory.upkeep.personal"]');
    assert.equal(row?.querySelector(".set-row-label")?.textContent, "My personal notes", "a row of the rules, not a second copy of them");
    assert.equal(section.textContent?.includes("12 notes"), false, "nothing to report before they are included");
    const toggles = [...section.querySelectorAll("[role=switch], input[type=checkbox]")] as unknown as HTMLElement[];
    await act(async () => { toggles.at(-1)!.click(); });
    await settle(300);
    assert.deepEqual(personalPatches.at(-1), { included: true });
    assert.match(section.textContent ?? "", /12 notes · 3 KB · Not tidied yet\./);
  } finally { await page.unmount(); }
});
