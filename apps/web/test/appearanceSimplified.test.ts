// Appearance leads each family of sizes with one control and opens the
// per-part rows on demand (or for a search hit on one of them); the tablet bar
// waits in the other-devices group outside tablet width; composer buttons and swipe
// navigation live on the pages that own them; the scheme row offers the
// checked schemes with the whole list behind it; the window is rows.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { Window } from "happy-dom";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost/", width: 1280, height: 900 });
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, Node: dom.Node, Event: dom.Event, getComputedStyle: dom.getComputedStyle.bind(dom),
  matchMedia: dom.matchMedia.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AppearancePage } = await import("../src/components/settings/pages.tsx");
const { SettingsTargetContext } = await import("../src/components/settings/parts.tsx");
const sizes = await import("../src/components/settings/appearanceSizes.ts");
const { getState, updateSettings } = await import("../src/store.ts");
const { TEXT_SIZE_MIN } = await import("../src/settings.ts");
const { UI_DEFAULTS, getUiSettings, setUiSettings } = await import("../src/uiPrefs.ts");
const { searchSettingsItems } = await import("../src/settings/registry.ts");
const { FEATURED_SCHEME_IDS, PRESET_THEMES } = await import("../src/theme.ts");
const { tr } = await import("../src/i18n/index.ts");

const read = (relative: string) => readFile(new URL(relative, import.meta.url), "utf8");
// Never hand a happy-dom node to assert.equal (see skinSettings.test.ts).
const present = (node: unknown) => node !== null && node !== undefined;

async function mount(props: { settingsTarget?: { itemId: string } } = {}) {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
  // The Settings window hands every page its target the same way.
  await act(async () => root.render(createElement(SettingsTargetContext.Provider, { value: props.settingsTarget }, createElement(AppearancePage))));
  await flush();
  return {
    host,
    /** A fold's own button, by its title. */
    fold: (title: string) => [...host.querySelectorAll(".settings-fold-toggle")]
      .find((button) => button.querySelector(".settings-fold-title")?.textContent === title) as unknown as HTMLButtonElement | undefined,
    item: (id: string) => host.querySelector(`[data-settings-item="${id}"]`),
    button: (label: string, scope = "") => [...host.querySelectorAll(`${scope} button`)]
      .find((button) => button.textContent?.trim() === label || button.getAttribute("aria-label") === label) as unknown as HTMLButtonElement | undefined,
    async click(element: { click(): void } | undefined) {
      assert.ok(present(element));
      await act(async () => element!.click());
      await flush();
    },
    async unmount() { await act(async () => root.unmount()); host.remove(); },
  };
}

const PER_SIZE_ROWS = [
  "appearance.chatFontSize", "appearance.fontSize", "appearance.headerFontSize",
  "appearance.subheaderFontSize", "appearance.terminalFontSize", "appearance.editorFontSize",
];

test.after(async () => { await dom.happyDOM.close(); });

test("a part's row shows and sets the size the window draws at the percentage", () => {
  const subheader = sizes.TEXT_PARTS.find((part) => part.key === "subheaderFontSize")!;
  const base = { ...sizes.DEFAULT_TEXT_SIZES };
  assert.equal(sizes.drawnTextSize(base, subheader, 100), 16);
  assert.equal(sizes.drawnTextSize(base, subheader, 150), 24);
  // Setting 30px at 150% stores 20px: the percentage stays, the part moves.
  assert.equal(sizes.storedTextSize(subheader, 30, 150), 20);
  // The row's range is the part's own range at that percentage.
  assert.deepEqual(sizes.drawnTextRange(subheader, 150), { min: TEXT_SIZE_MIN * 1.5, max: 48 });
  assert.equal(sizes.textPartsCustomized(base), false);
  assert.equal(sizes.textPartsCustomized({ ...base, subheaderFontSize: 20 }), true);
});

test("rail presets: standard is the defaults, and hand-set rails match none", () => {
  const standard = sizes.railPresetSizes("standard");
  assert.deepEqual(standard, {
    leftRailSize: UI_DEFAULTS.leftRailSize,
    rightRailSize: UI_DEFAULTS.rightRailSize,
    topRailSize: UI_DEFAULTS.topRailSize,
    railSpacing: UI_DEFAULTS.railSpacing,
  });
  for (const preset of sizes.RAIL_PRESETS) assert.equal(sizes.railPresetOf(sizes.railPresetSizes(preset)), preset);
  const compact = sizes.railPresetSizes("compact");
  const large = sizes.railPresetSizes("large");
  for (const key of ["leftRailSize", "rightRailSize", "topRailSize", "railSpacing"] as const) {
    assert.ok(compact[key] < standard[key] && standard[key] < large[key], key);
  }
  assert.equal(sizes.railPresetOf({ ...standard, rightRailSize: standard.rightRailSize + 5 }), null);
});

test("per-size rows open on demand, and a routed target opens its group", async () => {
  setUiSettings(sizes.railPresetSizes("standard"));
  const page = await mount();
  try {
    assert.ok(present(page.item("appearance.textSize")));
    for (const id of [...PER_SIZE_ROWS, "appearance.railSpacing"]) assert.equal(present(page.item(id)), false, `${id} starts closed`);
    const toggle = page.fold(tr("settings.pages.textSizesEach"));
    assert.equal(toggle?.getAttribute("aria-expanded"), "false");
    await page.click(toggle);
    assert.equal(toggle?.getAttribute("aria-expanded"), "true");
    for (const id of PER_SIZE_ROWS) assert.ok(present(page.item(id)), id);
  } finally {
    await page.unmount();
  }
  // Settings search lands on a hidden row by handing the page its target.
  const routed = await mount({ settingsTarget: { itemId: "appearance.railSpacing" } });
  try {
    assert.ok(present(routed.item("appearance.railSpacing")));
    assert.equal(present(routed.item("appearance.fontSize")), false, "only the target's group opens");
  } finally {
    await routed.unmount();
  }
});

test("Text size is a percentage over every size; it never rewrites a stored size", async () => {
  updateSettings({ fontSize: 14, chatFontSize: 15, textScale: 100 });
  setUiSettings({ headerFontSize: 22, subheaderFontSize: 16, terminalFontSize: 14, editorFontSize: 14 });
  const page = await mount();
  try {
    await page.click(page.button(tr("settings.parts.increase", { label: tr("settings.pages.textSize") })));
    assert.equal(getState().settings.textScale, 105);
    assert.deepEqual([getState().settings.fontSize, getState().settings.chatFontSize], [14, 15]);
    const ui = getUiSettings();
    assert.deepEqual([ui.headerFontSize, ui.subheaderFontSize, ui.terminalFontSize, ui.editorFontSize], [22, 16, 14, 14]);
  } finally {
    await page.unmount();
    updateSettings({ textScale: 100 });
  }
});

test("Project names is named for what it changes, and its row sets only that size", async () => {
  updateSettings({ fontSize: 14, chatFontSize: 15, textScale: 150 });
  setUiSettings({ headerFontSize: 22, subheaderFontSize: 16, terminalFontSize: 14, editorFontSize: 14 });
  const page = await mount();
  try {
    // Closed, the group names the sizes it holds, Project names first.
    const group = page.fold(tr("settings.pages.textSizesEach"));
    const summary = group?.querySelector(".settings-fold-labels")?.textContent ?? "";
    assert.ok(summary.startsWith(tr("settings.pages.subheaderSize")), summary);
    await page.click(group);
    const row = page.item("appearance.subheaderFontSize");
    assert.ok(present(row));
    assert.equal(row?.querySelector(".set-row-label")?.textContent?.trim(), tr("settings.pages.subheaderSize"));
    // The row shows the drawn 24px (16px at 150%); one step stores 25 / 1.5.
    assert.equal((row?.querySelector("input") as unknown as HTMLInputElement | null)?.value, "24");
    await page.click(page.button(tr("settings.parts.increase", { label: tr("settings.pages.subheaderSize") }), '[data-settings-item="appearance.subheaderFontSize"]'));
    assert.equal(getUiSettings().subheaderFontSize, 16.67);
    assert.equal(getState().settings.textScale, 150, "the percentage stays");
    assert.equal(getUiSettings().headerFontSize, 22, "no other size moves");
  } finally {
    await page.unmount();
    updateSettings({ textScale: 100 });
    setUiSettings({ subheaderFontSize: 16 });
  }
});

test("a click on a preview sample opens its own row", async () => {
  updateSettings({ textScale: 100 });
  setUiSettings({ ...sizes.railPresetSizes("standard"), headerFontSize: UI_DEFAULTS.headerFontSize, subheaderFontSize: UI_DEFAULTS.subheaderFontSize, terminalFontSize: UI_DEFAULTS.terminalFontSize, editorFontSize: UI_DEFAULTS.editorFontSize });
  updateSettings({ fontSize: 14, chatFontSize: 15 });
  const page = await mount();
  try {
    assert.equal(present(page.item("appearance.subheaderFontSize")), false);
    await page.click(page.host.querySelector('.settings-text-preview [data-text-part="appearance.subheaderFontSize"]') as unknown as HTMLElement);
    assert.ok(present(page.item("appearance.subheaderFontSize")));
    assert.ok(present(page.host.querySelector('.settings-text-preview [data-text-part="appearance.subheaderFontSize"].is-lit')), "the picked sample is lit");
  } finally {
    await page.unmount();
  }
});

test("a rail preset sets every rail; hand-set rails press none and show their sizes", async () => {
  setUiSettings(sizes.railPresetSizes("standard"));
  const scope = '[data-settings-item="appearance.railSizes"]';
  const page = await mount();
  try {
    assert.equal(page.button(tr("settings.pages.railSizeStandard"), scope)?.getAttribute("aria-pressed"), "true");
    await page.click(page.button(tr("settings.pages.railSizeLarge"), scope));
    const ui = getUiSettings();
    assert.deepEqual(
      { leftRailSize: ui.leftRailSize, rightRailSize: ui.rightRailSize, topRailSize: ui.topRailSize, railSpacing: ui.railSpacing },
      sizes.railPresetSizes("large"),
    );
    assert.equal(page.button(tr("settings.pages.railSizeLarge"), scope)?.getAttribute("aria-pressed"), "true");
  } finally {
    await page.unmount();
  }
  setUiSettings({ rightRailSize: 125 });
  const custom = await mount();
  try {
    assert.equal(custom.host.querySelectorAll(`${scope} button[aria-pressed="true"]`).length, 0);
    assert.ok(present(custom.item("appearance.rightRailSize")), "hand-set rails open their own sizes");
  } finally {
    await custom.unmount();
    setUiSettings(sizes.railPresetSizes("standard"));
  }
});

test("outside tablet width the tablet bar waits in the other-devices group; a link from the bar opens it", async () => {
  const page = await mount();
  try {
    assert.equal(present(page.item("appearance.compactShortcuts")), false);
    assert.equal(present(page.host.querySelector(".compact-shortcuts")), false);
    await page.click(page.host.querySelector('.settings-fold[data-device="tablet"] .settings-fold-toggle') as unknown as HTMLButtonElement);
    assert.ok(present(page.item("appearance.compactShortcuts")));
    assert.ok(present(page.host.querySelector(".compact-shortcuts")));
  } finally {
    await page.unmount();
  }
  const linked = await mount({ settingsTarget: { itemId: "appearance.compactShortcuts" } });
  try {
    assert.ok(present(linked.host.querySelector(".compact-shortcuts")));
  } finally {
    await linked.unmount();
  }
});

test("the scheme row offers the checked schemes, and All schemes lists every one", async () => {
  updateSettings({ theme: "liquid-glass", themeStyle: "liquid-glass", accentColor: "", appearanceMode: "light" });
  const page = await mount();
  const tiles = () => [...page.host.querySelectorAll(".scheme-row .scheme-tile")].map((tile) => tile.getAttribute("data-scheme"));
  const pressed = () => [...page.host.querySelectorAll('.scheme-row .scheme-tile[aria-pressed="true"]')].map((tile) => tile.getAttribute("data-scheme"));
  try {
    assert.deepEqual(tiles(), [...FEATURED_SCHEME_IDS]);
    assert.deepEqual(pressed(), ["liquid-glass"]);
    // A tile is the whole choice: one press, and the controls stay the theme's.
    await page.click(page.host.querySelector('.scheme-tile[data-scheme="nord"]') as unknown as HTMLButtonElement);
    assert.equal(getState().settings.theme, "nord");
    assert.equal(getState().settings.themeStyle, "liquid-glass");
    assert.deepEqual(pressed(), ["nord"]);
    // The whole list is one press away, the row's schemes first.
    await page.click(page.host.querySelector(".scheme-all") as unknown as HTMLButtonElement);
    const options = () => [...dom.document.querySelectorAll('.theme-picker-list [role="option"]')];
    const names = options().map((row) => row.querySelector("strong")?.textContent);
    assert.equal(names.length, PRESET_THEMES.length);
    assert.deepEqual(names.slice(0, FEATURED_SCHEME_IDS.length), FEATURED_SCHEME_IDS.map((id) => PRESET_THEMES.find((theme) => theme.id === id)!.name));
    assert.equal(options().some((row) => present(row.querySelector("small"))), false, "a scheme is one line: its colours and its name");
    // A scheme outside the row still shows as the one in use: it takes the
    // last place, so the row keeps its length and no other tile moves.
    await page.click(options().find((row) => row.querySelector("strong")?.textContent === "Midnight") as unknown as HTMLButtonElement);
    assert.equal(getState().settings.theme, "midnight");
    assert.deepEqual(tiles(), [...FEATURED_SCHEME_IDS.slice(0, -1), "midnight"]);
    assert.deepEqual(pressed(), ["midnight"]);
  } finally {
    await page.unmount();
    updateSettings({ theme: "liquid-glass", themeStyle: "liquid-glass" });
  }
});

test("the window is rows: columns, the top bar and what only one bar has", async () => {
  setUiSettings({ shellLayout: "bare", floatingColumns: false, shellToolsDock: "end", shellActionsDock: "start", shellTitle: "chat" });
  const page = await mount();
  const seg = (item: string) => [...(page.item(item)?.querySelectorAll(".seg button") ?? [])] as unknown as HTMLButtonElement[];
  const on = (item: string) => seg(item).find((button) => button.getAttribute("aria-pressed") === "true")?.textContent?.trim();
  const press = (item: string, label: string) => page.click(seg(item).find((button) => button.textContent?.trim() === label));
  try {
    assert.equal(present(page.host.querySelector(".shell-layout-card")), false, "no layout cards");
    assert.equal(on("appearance.floatingColumns"), tr("settings.shellLayout.columnsFlush"));
    assert.equal(on("appearance.windowLayout"), tr("settings.shellLayout.topBarNone"));
    // Without a bar its buttons are placed; nothing is hidden, so no note.
    for (const id of ["appearance.shellToolsDock", "appearance.shellActionsDock", "appearance.shellTitle"]) assert.ok(present(page.item(id)), id);
    assert.equal(present(page.item("appearance.shellBarStyle")), false);
    assert.equal(present(page.host.querySelector(".shell-layout-note")), false);
    await press("appearance.shellToolsDock", tr("settings.shellLayout.hide"));
    assert.ok(present(page.host.querySelector(".shell-layout-note")), "a hidden button is said to stay in the palette");
    await press("appearance.floatingColumns", tr("settings.shellLayout.columnsFloating"));
    assert.equal(getUiSettings().floatingColumns, true);
    // A bar between the columns has a shape and no placing.
    await press("appearance.windowLayout", tr("settings.shellLayout.topBarBetween"));
    assert.equal(getUiSettings().shellLayout, "columns");
    assert.ok(present(page.item("appearance.shellBarStyle")));
    assert.equal(present(page.item("appearance.shellToolsDock")), false);
    // A bar across the window keeps the columns flush: the row shows that and waits.
    await press("appearance.windowLayout", tr("settings.shellLayout.topBarAcross"));
    assert.equal(getUiSettings().shellLayout, "classic");
    assert.equal(on("appearance.floatingColumns"), tr("settings.shellLayout.columnsFlush"));
    assert.ok(seg("appearance.floatingColumns").every((button) => button.disabled));
    assert.equal(getUiSettings().floatingColumns, true, "the choice is kept for the next bar");
    assert.equal(present(page.item("appearance.shellBarStyle")), false);
  } finally {
    await page.unmount();
    setUiSettings({ ...UI_DEFAULTS });
  }
});

test("lines between panels has three strengths, and the Window reset returns the theme's columns", async () => {
  updateSettings({ theme: "fluent", themeStyle: "fluent" });
  setUiSettings({ ...UI_DEFAULTS, shellLook: "standard", panelLines: "medium", floatingColumns: true, mirrorLayout: true, statusBar: "always" });
  const page = await mount();
  const choices = () => [...(page.item("appearance.hideBorders")?.querySelectorAll(".seg button") ?? [])] as unknown as HTMLButtonElement[];
  const choice = (label: string) => choices().find((button) => button.textContent === label)!;
  try {
    assert.deepEqual(choices().map((button) => button.textContent), [
      tr("settings.pages.panelLinesStrong"), tr("settings.pages.panelLinesMedium"), tr("settings.pages.panelLinesFaint"),
    ]);
    assert.equal(choice(tr("settings.pages.panelLinesMedium")).getAttribute("aria-pressed"), "true", "the default is Medium");
    await page.click(choice(tr("settings.pages.panelLinesStrong")));
    assert.deepEqual([getUiSettings().panelLines, getUiSettings().hideBorders], ["strong", false]);
    assert.equal(document.body.dataset.hideBorders, "false");
    await page.click(choice(tr("settings.pages.panelLinesFaint")));
    // Faint is Borderless with fainter contours: an older shell reads "lines hidden".
    assert.deepEqual([getUiSettings().panelLines, getUiSettings().hideBorders], ["faint", true]);
    assert.equal(document.body.dataset.hideBorders, "true");
    assert.equal(document.body.dataset.panelLines, "faint");
    assert.equal(choice(tr("settings.pages.panelLinesFaint")).getAttribute("aria-pressed"), "true");
    // Corner rounding sits with the surfaces it rounds; the status bar with the window.
    const section = (id: string) => page.item(id)?.closest(".settings-section")?.querySelector(".settings-section-title")?.textContent;
    assert.equal(section("appearance.rounding"), tr("settings.pages.backgroundSurfaces"));
    assert.equal(section("appearance.statusBar"), tr("settings.pages.windowGroup"));
    assert.equal(section("appearance.density"), tr("settings.pages.densityRailsGroup"));
    // Polyth draws flush columns, so Reset returns them with the rest of the window.
    await page.click(page.button(tr("settings.parts.reset"), ".settings-section-action"));
    const ui = getUiSettings();
    assert.deepEqual([ui.floatingColumns, ui.mirrorLayout, ui.statusBar, ui.shellLayout], [false, false, UI_DEFAULTS.statusBar, UI_DEFAULTS.shellLayout]);
  } finally {
    await page.unmount();
    setUiSettings({ ...UI_DEFAULTS });
  }
});

test("composer buttons and swipe navigation live on the pages that own them", async () => {
  const pages = await read("../src/components/settings/pages.tsx");
  const body = (name: string) => {
    const start = pages.indexOf(`export function ${name}(`);
    assert.ok(start >= 0, name);
    const end = pages.indexOf("\nexport function ", start + 1);
    return pages.slice(start, end < 0 ? undefined : end);
  };
  assert.match(body("GeneralPage"), /itemId="general\.swipeNavigation"/);
  const chatPage = await read("../src/components/settings/ChatSettingsPage.tsx");
  assert.match(chatPage, /itemId="chat\.showDictate"/);
  assert.match(chatPage, /itemId="chat\.showQuickActions"/);
  assert.doesNotMatch(body("AppearancePage"), /swipeNavigation|showDictate|showQuickActions/);

  const labels = { general: "General", appearance: "Appearance", chat: "Chat" };
  const pageOf = (query: string, id: string) => searchSettingsItems(query, labels).find((hit) => hit.item.id === id)?.item.pageId;
  assert.equal(pageOf("dictation", "chat.showDictate"), "chat");
  assert.equal(pageOf("swipe", "general.swipeNavigation"), "general");
  assert.equal(searchSettingsItems("dictation", labels).some((hit) => hit.item.pageId === "appearance"), false);
});
