// The Memory page as a person uses it: open a record from the list, edit it
// (it saves itself), step back with Escape, search, filter, load more, and the chips
// list field. Mounted without a host, so every control is its plain element.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { Project } from "@polyth/contracts";
import { memoryApi, personalMemoryApi, type MemoryDto, type MemoryListItem, type MemoryPolicy } from "../src/client.ts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost/" });
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
// The utility-model picker reads the harness catalog on mount: nothing here.
const originalFetch = globalThis.fetch;
globalThis.fetch = (async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: MemorySettings } = await import("../widgets/MemorySettings.tsx");
const { default: MyNotes } = await import("../widgets/MyNotes.tsx");
const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");

const policy = {
  mode: "auto", generation: "g1", settingsRevision: "1", updatedAt: 0,
  contextBudget: { maxRecords: 6, maxBytes: 6144 }, harvesting: "paused",
  utilityAllowlist: [], utilityStatus: "disabled", utilityModelAllowed: false, consentRequired: true,
  utilityBudget: { maxCalls: 0, usedCalls: 0, reservedCalls: 0, remainingCalls: 0 },
  blockWithoutMemory: false, reviewPolicy: "low-risk-auto-active", exclusions: { sessions: [], sources: [], paths: [] },
} as MemoryPolicy;
const now = Date.now();
const record = (index: number, extra: Partial<MemoryDto> = {}): MemoryDto => ({
  id: `m${index}`, projectId: "p", title: `Record ${index}`, body: `Full body of record ${index}. It is longer than its snippet.`,
  category: "decision", tags: ["release"], aliases: [], applicability: {}, sources: [], lifecycle: "active",
  evidence: "user-stated", freshness: "current", pinned: false, userLocked: false, revision: 3, createdAt: now - 86_400_000, updatedAt: now - 3_600_000,
  ...extra,
});
const itemOf = ({ body, sources: _sources, applicability: _applicability, ...rest }: MemoryDto): MemoryListItem => ({ ...rest, snippet: body.slice(0, 18), bodyBytes: body.length, sourceCount: 0 });
const harvested = record(1, {
  sources: [{ kind: "session", sessionId: "s-1", startSeq: 4, endSeq: 9 }],
  applicability: { paths: ["src/a.ts"], modules: ["web"] },
});
const all = [harvested, ...Array.from({ length: 24 }, (_, index) => record(index + 2))];

type ListCall = { limit: number; offset: number; q?: string; lifecycle?: string };
const calls: ListCall[] = [];
const updates: Array<{ id: string; revision: number; patch: Partial<MemoryDto> }> = [];
let holdGet: Promise<void> | null = null;
memoryApi.list = async (_project, params) => {
  calls.push({ ...params });
  const matched = all.filter((item) => (!params.q || item.title.toLowerCase().includes(params.q.toLowerCase())) && (!params.lifecycle || item.lifecycle === params.lifecycle));
  return { items: matched.slice(params.offset, params.offset + params.limit).map(itemOf), total: matched.length, policy };
};
memoryApi.policy = async () => policy;
/** What updates stored, over the records the list serves. */
const stored = new Map<string, MemoryDto>();
const current = (id: string) => stored.get(id) ?? all.find((item) => item.id === id)!;
memoryApi.get = async (_project, id) => { if (holdGet) await holdGet; return current(id); };
memoryApi.update = async (_project, id, revision, patch) => {
  assert.equal(revision, current(id).revision, "a stale revision would be refused");
  updates.push({ id, revision, patch });
  stored.set(id, { ...current(id), ...patch, revision: revision + 1 });
  return { memoryId: id, revision: revision + 1 } as never;
};
personalMemoryApi.page = async () => ({ here: [], aboutMe: [], proposals: [], review: [], mode: "auto" });

const settle = (ms = 0) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const confirms: string[] = [];
let confirmAnswer = true;
// Without a host the page asks through the browser's confirm.
Object.defineProperty(dom, "confirm", { configurable: true, writable: true, value: (message: string) => { confirms.push(message); return confirmAnswer; } });

/** The page inside an element that, like the host dialog, closes on Escape. */
async function mount() {
  resetSettingsAutosaveForTest();
  stored.clear();
  const dialog = dom.document.createElement("div");
  let dialogEscapes = 0;
  dialog.addEventListener("keydown", (event) => { if ((event as unknown as { key: string }).key === "Escape") dialogEscapes++; });
  dom.document.body.append(dialog);
  const root = createRoot(dialog as unknown as HTMLElement);
  await act(async () => root.render(createElement(MemorySettings, {
    projectId: "p", project: { id: "p", name: "Test project" } as Project, mobile: true, onBack() {}, onClose() {},
  })));
  await settle(10);
  const $ = <T extends Element = HTMLElement>(selector: string) => dialog.querySelector(selector) as unknown as T | null;
  const $$ = <T extends Element = HTMLElement>(selector: string) => [...dialog.querySelectorAll(selector)] as unknown as T[];
  const byText = (selector: string, text: string) => $$(selector).find((element) => element.textContent?.trim() === text);
  return {
    $, $$, byText, escapes: () => dialogEscapes,
    async unmount() { await act(async () => root.unmount()); dialog.remove(); },
  };
}
const setValue = async (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const proto = element.tagName === "TEXTAREA" ? dom.HTMLTextAreaElement.prototype : dom.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
};
const key = async (element: Element, name: string, init: Record<string, unknown> = {}) => {
  await act(async () => { element.dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init }) as unknown as Event); });
};
const click = async (element: Element | null | undefined) => {
  assert.ok(element != null, "the control is on the page");
  await act(async () => { (element as HTMLElement).click(); });
};

const buttons = (page: Awaited<ReturnType<typeof mount>>) => page.$$("[data-memory-editor] button").map((button) => button.textContent?.trim());
const field = async (element: Element, type: "focusin" | "focusout") => {
  await act(async () => { element.dispatchEvent(new dom.FocusEvent(type, { bubbles: true }) as unknown as Event); });
};

test("a row opens at once, fills in the whole record, and an edit saves itself keeping what it did not change", async () => {
  calls.length = 0; updates.length = 0;
  const page = await mount();
  assert.equal(page.$$(".memory-row").length, 20, "a first page of twenty rows");
  assert.match(page.$(".memory-summary")?.textContent ?? "", /Records: 25/);

  let release!: () => void;
  holdGet = new Promise((resolve) => { release = resolve; });
  await click(page.$(".memory-row-main"));
  const editor = page.$("[data-memory-editor]");
  assert.ok(editor !== null, "the editor is on screen before the record arrives");
  assert.ok(page.$<HTMLDivElement>(".memory-list-view")!.hidden, "the list waits underneath, hidden");
  const title = page.$<HTMLTextAreaElement>(".memory-title-input")!;
  const body = page.$<HTMLTextAreaElement>(".memory-body-input")!;
  assert.equal(title.value, "Record 1");
  assert.equal(body.value, harvested.body.slice(0, 18), "the row's snippet stands in");
  assert.ok(body.disabled, "nothing can be typed over a record still loading");
  release(); holdGet = null;
  await settle(10);
  assert.equal(body.value, harvested.body, "the whole body replaces the snippet");
  assert.equal(body.disabled, false);
  assert.ok(!buttons(page).some((text) => /^(Save|Create|Discard)$/.test(text ?? "")), "there is no Save button");

  await field(body, "focusin");
  await setValue(body, `${harvested.body} Checked.`);
  await settle(250);
  assert.equal(updates.length, 0, "a half-typed memory never reaches an agent");
  await field(body, "focusout");
  await settle(20);
  assert.equal(updates.length, 1);
  const patch = updates[0]!.patch;
  assert.equal(updates[0]!.revision, 3, "the save names the revision it edited");
  assert.equal(patch.title, "Record 1", "the whole record is sent");
  assert.equal(patch.body, `${harvested.body} Checked.`);
  assert.deepEqual(patch.sources, [{ kind: "session", sessionId: "s-1", startSeq: 4, endSeq: 9 }], "a session source stays a session source");
  assert.deepEqual(patch.applicability, { paths: ["src/a.ts"], modules: ["web"] }, "a module stays a module");
  assert.equal(patch.userLocked, true);
  assert.ok(page.$("[data-memory-editor]") !== null, "the record stays open");

  // A discrete control goes out at once, on the revision the last save made.
  await click(page.byText('[data-memory-editor] [role="radio"]', "Gotcha"));
  await settle(250);
  assert.deepEqual([updates[1]?.revision, updates[1]?.patch.category, updates[1]?.patch.body], [4, "gotcha", `${harvested.body} Checked.`]);
  await click(page.byText("button", "Back"));
  await settle(10);
  assert.match(page.$(".memory-row")?.textContent ?? "", /Gotcha/, "the row shows what was saved");
  await page.unmount();
});

test("Escape steps back to the list without asking, and what was typed is sent", async () => {
  updates.length = 0;
  const page = await mount();
  await click(page.$(".memory-row-main"));
  await settle(10);
  await key(page.$(".memory-title-input")!, "Escape");
  assert.equal(page.$("[data-memory-editor]") === null, true);
  assert.equal(page.escapes(), 0, "the dialog never saw the key");

  await click(page.$(".memory-row-main"));
  await settle(10);
  const title = page.$<HTMLTextAreaElement>(".memory-title-input")!;
  await field(title, "focusin");
  await setValue(title, "Renamed");
  await key(title, "Escape");
  await settle(20);
  assert.equal(page.$("[data-memory-editor]") === null, true);
  assert.equal(confirms.length, 0, "nothing is dropped, so nothing asks");
  assert.equal(updates.at(-1)?.patch.title, "Renamed");

  // Ctrl+Enter sends from any field.
  await click(page.$(".memory-row-main"));
  await settle(10);
  await setValue(page.$<HTMLTextAreaElement>(".memory-title-input")!, "Renamed by keyboard");
  await key(page.$(".memory-body-input")!, "Enter", { ctrlKey: true });
  await settle(20);
  assert.equal(updates.at(-1)?.patch.title, "Renamed by keyboard");

  // A half-empty record stays on this device and says why.
  const sent = updates.length;
  await setValue(page.$<HTMLTextAreaElement>(".memory-title-input")!, "");
  await key(page.$(".memory-body-input")!, "Enter", { ctrlKey: true });
  await settle(20);
  assert.equal(updates.length, sent);
  assert.match(page.$("[data-memory-editor] [role=alert]")?.textContent ?? "", /^Title: /);
  await page.unmount();
});

test("a new memory is created by one button, and a draft left behind comes back", async () => {
  const created: unknown[] = [];
  memoryApi.create = async (input) => { created.push(input); return {} as never; };
  const page = await mount();
  await click(page.byText(".memory-list-view .memory-page-head button", "New memory"));
  await setValue(page.$<HTMLTextAreaElement>(".memory-title-input")!, "Draft title");
  await click(page.byText("button", "Back"));
  await settle(10);
  await click(page.byText(".memory-list-view .memory-page-head button", "New memory"));
  assert.equal(page.$<HTMLTextAreaElement>(".memory-title-input")!.value, "Draft title");
  assert.ok((page.byText("button", "Create") as HTMLButtonElement).disabled, "a body is needed");
  await setValue(page.$<HTMLTextAreaElement>(".memory-body-input")!, "Body");
  await settle(250);
  assert.equal(created.length, 0, "typing creates nothing");
  await click(page.byText("button", "Create"));
  await settle(10);
  assert.equal(created.length, 1);
  assert.equal(page.$("[data-memory-editor]") === null, true, "back on the list");
  await click(page.byText(".memory-list-view .memory-page-head button", "New memory"));
  assert.equal(page.$<HTMLTextAreaElement>(".memory-title-input")!.value, "", "the next one starts empty");
  await page.unmount();
});

test("search, the lifecycle chips and Show more ask the server for the right rows", async () => {
  calls.length = 0;
  const page = await mount();
  const search = page.$<HTMLInputElement>(".memory-search-input")!;
  await setValue(search, "Record 2");
  await settle(200);
  assert.equal(calls.at(-1)?.q, "Record 2");
  assert.equal(calls.at(-1)?.offset, 0);
  assert.match(page.$(".memory-summary")?.textContent ?? "", /Found: /);
  assert.ok(page.$("mark.memory-mark") !== null, "the match is marked in the row");

  await key(search, "Escape");
  await settle(200);
  assert.equal(search.value, "", "Escape clears the search first");
  assert.equal(page.escapes(), 0, "and the dialog stays open");
  assert.equal(calls.at(-1)?.q, "");

  await click(page.byText('[role="radio"]', "Archived"));
  await settle(200);
  assert.equal(calls.at(-1)?.lifecycle, "archived");
  assert.ok(page.byText(".memory-empty button", "Clear filters") !== undefined, "an empty filter offers the way back");
  await click(page.byText(".memory-empty button", "Clear filters"));
  await settle(200);
  assert.equal(calls.at(-1)?.lifecycle, "");

  assert.equal(page.$$(".memory-row").length, 20);
  await click(page.byText(".memory-more button", "Show more"));
  await settle(10);
  assert.deepEqual({ limit: calls.at(-1)?.limit, offset: calls.at(-1)?.offset }, { limit: 20, offset: 20 });
  assert.equal(page.$$(".memory-row").length, 25, "the next rows join the list");
  assert.equal(page.$(".memory-more") === null, true, "nothing more to load");
  await page.unmount();
});

test("the tags field adds on Enter and commas and gives the last chip back on Backspace", async () => {
  const page = await mount();
  await click(page.byText(".memory-list-view .memory-page-head button", "New memory"));
  const tags = page.$<HTMLInputElement>(".memory-list-input")!;
  await setValue(tags, "alpha, beta");
  const chips = () => page.$$(".memory-list-chip-text").map((chip) => chip.textContent);
  assert.deepEqual(chips(), ["alpha"], "a comma ends a value");
  assert.equal(page.$<HTMLInputElement>(".memory-list-input")!.value, "beta");
  await key(page.$(".memory-list-input")!, "Enter");
  assert.deepEqual(chips(), ["alpha", "beta"]);
  await setValue(page.$<HTMLInputElement>(".memory-list-input")!, "ALPHA");
  await key(page.$(".memory-list-input")!, "Enter");
  assert.deepEqual(chips(), ["alpha", "beta"], "a value is listed once, in any case");
  await setValue(page.$<HTMLInputElement>(".memory-list-input")!, "");
  await key(page.$(".memory-list-input")!, "Backspace");
  assert.deepEqual(chips(), ["alpha"]);
  assert.equal(page.$<HTMLInputElement>(".memory-list-input")!.value, "beta", "taken back for editing");
  await click(page.$('[aria-label="Remove alpha"]'));
  assert.deepEqual(chips(), []);
  await page.unmount();
});

test("deleting one of My notes asks first", async () => {
  const note = { ...itemOf(record(90, { title: "Standup at ten" })), layer: "person" } as MemoryListItem;
  const removed: string[] = [];
  personalMemoryApi.page = async () => ({ here: [note], aboutMe: [], proposals: [], review: [], mode: "auto" });
  personalMemoryApi.remove = async (_project, id) => { removed.push(id); return {} as never; };
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => root.render(createElement(MyNotes, { projectId: "p", project: { id: "p", name: "P", othersHere: true } as Project, translate: (key: string) => key })));
  await settle(10);
  const remove = () => [...host.querySelectorAll(".memory-menu-fallback button")].find((button) => button.textContent === "memory.mine.delete") as unknown as HTMLButtonElement;
  confirms.length = 0;
  confirmAnswer = false;
  await click(remove());
  await settle();
  assert.equal(confirms.length, 1);
  assert.deepEqual(removed, [], "declined: the note stays");
  confirmAnswer = true;
  await click(remove());
  await settle(10);
  assert.deepEqual(removed, [note.id]);
  await act(async () => root.unmount());
  host.remove();
});

test("one of My notes saves itself when a field is left; there is no Save button", async () => {
  resetSettingsAutosaveForTest();
  let note = record(91, { title: "My hours", body: "From ten.", revision: 2 });
  const sent: Array<{ revision: number; patch: { title: string; body: string } }> = [];
  const original = { page: personalMemoryApi.page, get: personalMemoryApi.get, update: personalMemoryApi.update };
  personalMemoryApi.page = async () => ({ here: [{ ...itemOf(note), layer: "person" } as MemoryListItem], aboutMe: [], proposals: [], review: [], mode: "auto" });
  personalMemoryApi.get = async () => note;
  personalMemoryApi.update = async (_project, _id, revision, patch) => { sent.push({ revision, patch }); note = { ...note, ...patch, revision: revision + 1 }; return {} as never; };
  const page = await mount();
  await click(page.$(".memory-mine-note-main"));
  await settle(10);
  const body = page.$<HTMLTextAreaElement>(".memory-mine-editor textarea")!;
  await field(body, "focusin");
  await setValue(body, "From eleven.");
  await settle(250);
  assert.equal(sent.length, 0, "a half-typed note never reaches an agent");
  await field(body, "focusout");
  await settle(20);
  assert.deepEqual(sent, [{ revision: 2, patch: { title: "My hours", body: "From eleven." } }]);
  assert.ok(!page.$$(".memory-mine button").some((button) => button.textContent === "Save"));
  await click(page.byText(".memory-mine-editor button", "Done"));
  assert.equal(page.$(".memory-mine-editor") === null, true);
  await page.unmount();
  Object.assign(personalMemoryApi, original);
});

test("a search hides My notes, which it does not cover, and keeps a draft", async () => {
  const saved = personalMemoryApi.page;
  personalMemoryApi.page = async () => ({
    here: [{ id: "note-1", title: "My hours", snippet: "From ten.", revision: 1 } as never], aboutMe: [], proposals: [], review: [], mode: "auto",
  });
  const page = await mount();
  const mine = () => page.$<HTMLElement>(".memory-mine")!;
  assert.equal(mine().hidden, false);
  await click(page.byText(".memory-mine .memory-section-head button", "Add note") ?? page.$$(".memory-mine .memory-section-head button")[0]);
  const draft = page.$<HTMLInputElement>(".memory-mine-editor input")!;
  await setValue(draft, "Unsaved note");

  const search = page.$<HTMLInputElement>(".memory-search-input")!;
  await setValue(search, "Record 2");
  assert.equal(mine().hidden, true, "unfiltered notes never read as more results");
  await setValue(search, "nothing matches this");
  await settle(200);
  assert.equal(mine().hidden, true, "also when nothing is found");
  await setValue(search, "   ");
  assert.equal(mine().hidden, false, "a blank query is no search");
  assert.equal(page.$<HTMLInputElement>(".memory-mine-editor input")!.value, "Unsaved note");
  await page.unmount();
  personalMemoryApi.page = saved;
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  await dom.happyDOM.close();
});
