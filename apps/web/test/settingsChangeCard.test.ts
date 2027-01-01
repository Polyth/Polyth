// The card of a change an agent asks for: the person's words, what each
// setting was and becomes, and what allowing it opens up.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { SettingsChangeCard } from "@polyth/contracts";

const dom = new Window();
Object.assign(globalThis, { window: dom, document: dom.document, localStorage: dom.localStorage });
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
register("./tsxHooks.mjs", import.meta.url);

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { setLocale } = await import("../src/i18n/index.ts");
const { registerCapability } = await import("../src/capabilities.ts");
const { installSettingsPage } = await import("../src/packages/settingsPage.ts");
const { default: SettingsChange } = await import("../src/components/ui/SettingsChange.tsx");

const draw = (card: SettingsChangeCard) => {
  const holder = dom.document.createElement("div");
  holder.innerHTML = renderToStaticMarkup(createElement(SettingsChange, { card }));
  return holder;
};
const textOf = (card: Omit<SettingsChangeCard, "area">): string[] =>
  [...draw({ area: "x", ...card }).querySelectorAll("p, dt, dd")].map((one) => one.textContent);

test("a change is read in the person's words", async (t) => {
  t.after(() => setLocale("en"));
  const card = {
    page: "Packages", list: "Packages", item: "Predictive Input",
    rows: [{ title: "On", before: false, after: true, risks: ["runs"] as const, notice: { en: "It costs.", uk: "Це коштує." } }],
  };
  assert.deepEqual(textOf(card), ["Packages · Packages · Predictive Input", "On", "Off→On", "This runs code on the server.", "It costs."]);
  await setLocale("uk");
  const [, , value, , notice] = textOf(card);
  assert.deepEqual([value, notice], ["Вимкнено→Увімкнено", "Це коштує."]);
});

test("a choice and a button go by their names, not by their ids", async (t) => {
  t.after(() => setLocale("en"));
  t.after(registerCapability({
    id: "terminal", label: "Термінал", plainDescription: "", keywords: [], standardTier: "more", standardRank: 1, open: () => {}, available: () => true,
  }));
  await setLocale("uk");
  assert.deepEqual(textOf({
    page: "Interface", item: "terminal",
    rows: [
      { title: "Placement", before: "more", after: "technical", names: { more: "Right rail", technical: "Hidden" } },
      { title: "Corner rounding", before: "5", after: "2" },
    ],
  }), ["Інтерфейс · Термінал", "Розміщення", "Права панель→Приховано", "Заокруглення кутів", "5→2"]);
});

test("a page goes by the glyph it has in Settings", (t) => {
  const glyph = (area: string) => /lucide-([a-z-]+)/.exec(draw({ area, page: "P", rows: [] }).querySelector("svg")!.getAttribute("class")!)![1];
  t.after(installSettingsPage({ id: "watch-page", packageId: "watch", label: "Watch", group: "Code", icon: "activity", component: () => null }));
  assert.deepEqual(["appearance", "watch", "watch-page", "unknown"].map(glyph), ["palette", "activity", "activity", "settings"]);
});

test("lists say what comes and goes, and what has no words of its own stays as it is", () => {
  assert.deepEqual(textOf({
    page: "A page of mine", rows: [
      { title: "Text size: Code", before: 14, after: 16 },
      { title: "Sources", before: ["a", "b"], after: ["b", "c"] },
      { title: "Accent color", before: null, after: "#3b82f6" },
      { title: "Entry", before: "Old" },
      { title: "Same warning", before: false, after: true, risks: ["reads"] },
      { title: "Twice", before: false, after: true, risks: ["reads"] },
    ],
  }), [
    "A page of mine", "Text size: Code", "14→16", "Sources", "+c", "−a", "Accent color", "Not set→#3b82f6", "Entry", "−Old",
    "Same warning", "Off→On", "Twice", "Off→On", "Agents will see what is there, and it may be private.",
  ]);
});
