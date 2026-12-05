// A Settings page registers its sub-view with the host; the phone header shows
// it (title, Back to the landing) and the registration ends with the page.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("./tsxHooks.mjs", import.meta.url);

test("useSettingsSubpage registers while mounted, reports whether the header shows it, and clears", async () => {
  const dom = new Window({ url: "http://polyth.test/" });
  Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { act, createElement, useState } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { SettingsSubpageContext, useSettingsSubpage } = await import("../src/components/settings/subpage.tsx");

  const seen: Array<{ title: string; backLabel: string; onBack(): void } | null> = [];
  let shownByHeader: boolean | undefined;
  let back = 0;
  function Page({ title }: { title: string | null }) {
    shownByHeader = useSettingsSubpage(title === null ? null : { title, backLabel: "Voice", onBack: () => { back++; } });
    return null;
  }
  function Host({ shown, mounted, title }: { shown: boolean; mounted: boolean; title: string | null }) {
    const [host] = useState(() => ({ shown, set: (sub: typeof seen[number]) => { seen.push(sub); } }));
    host.shown = shown;
    return createElement(SettingsSubpageContext.Provider, { value: host }, mounted ? createElement(Page, { title }) : null);
  }

  const root = createRoot(dom.document.body as unknown as Element);
  const render = (props: { shown: boolean; mounted: boolean; title: string | null }) =>
    act(async () => { root.render(createElement(Host, props)); });

  await render({ shown: true, mounted: true, title: "Listening" });
  assert.equal(shownByHeader, true);
  assert.deepEqual(seen.at(-1) && { title: seen.at(-1)!.title, backLabel: seen.at(-1)!.backLabel }, { title: "Listening", backLabel: "Voice" });
  seen.at(-1)!.onBack();
  assert.equal(back, 1);

  await render({ shown: true, mounted: true, title: "Voice" });
  assert.equal(seen.at(-1)?.title, "Voice");

  await render({ shown: true, mounted: true, title: null });
  assert.equal(seen.at(-1), null);
  assert.equal(shownByHeader, false);

  await render({ shown: false, mounted: true, title: "Engines" });
  assert.equal(shownByHeader, false, "desktop keeps the page's own heading");

  await render({ shown: true, mounted: false, title: "Engines" });
  assert.equal(seen.at(-1), null, "unmounting clears the registration");

  // Without a Settings host the hook is inert.
  function Bare() { shownByHeader = useSettingsSubpage({ title: "x", backLabel: "y", onBack() {} }); return null; }
  await act(async () => { root.render(createElement(Bare)); });
  assert.equal(shownByHeader, false);
  await act(async () => { root.unmount(); });
});
