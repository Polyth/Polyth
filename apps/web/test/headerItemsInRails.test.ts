// The bell, History and the account menu are rail items like Search and
// Settings: each can be dragged from the header into the top, right or
// Project rail, and back. Before, the bell fitted only the header and the
// status bar (on a tier rail it turned into a badge-less panel icon), History
// only the header, and the account was no rail item at all.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  location: dom.location,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { fetch?: unknown }).fetch = async () =>
  ({ ok: true, status: 200, statusText: "OK", json: async () => [], text: async () => "[]" });

register("./tsxHooks.mjs", import.meta.url);
const { currentResolvedCapabilities } = await import("../src/capabilities.ts");
const { getCapabilityPlacements } = await import("../src/capabilityLayout.ts");
const { installBuiltinMiniWidgets } = await import("../src/widgets/builtinMiniWidgets.tsx");
const { installNotificationCentre } = await import("../src/components/NotificationCentre.tsx");
const { installAccountRailWidget } = await import("../src/components/ShellDock.tsx");
const { ACCOUNT_RAIL_ITEM_ID, ACCOUNT_WIDGET_ID, markAccountInRail } = await import("../src/accountRailPresence.ts");
const { getWidgetLayout, widgetSlotOf } = await import("../src/widgets/widgetLayout.ts");
const { activateProject, applyProjectUpsert } = await import("../src/store.ts");
const placement = await import("../src/railPlacement.ts");

const PROJECT = "header-items-in-rails";
applyProjectUpsert({ id: PROJECT, path: "/work/header-items", name: "Header items", createdAt: 1 });
activateProject(PROJECT);
installBuiltinMiniWidgets();
installNotificationCentre();
installAccountRailWidget();

const BELL = "notification-centre";
const slotOf = (instanceId: string) => {
  const layout = getWidgetLayout();
  return layout.widgets[instanceId]?.visible ? widgetSlotOf(layout, instanceId) : null;
};
const homeOf = (id: string) => placement.capabilityHomes(
  currentResolvedCapabilities(), getCapabilityPlacements(), getWidgetLayout(), placement.railDestinationIds(),
).get(id);

test("the bell, History and the account fit every icon rail", () => {
  assert.equal(slotOf("notification.bell"), "app.header.actions", "the bell starts in the header");
  for (const zone of ["top", "right", "sidebar"] as const) {
    assert.equal(placement.railWidgetFits(zone, "widget:shell.history"), true, `History fits the ${zone} rail`);
    assert.equal(placement.railWidgetFits(zone, ACCOUNT_RAIL_ITEM_ID), true, `the account fits the ${zone} rail`);
  }
  assert.equal(placement.railWidgetFits("header", ACCOUNT_RAIL_ITEM_ID), true);
  assert.equal(placement.sidebarRailAcceptsCapability(BELL), true, "the bell fits the Project rail");
});

test("the bell keeps its widget, and its unread count, on a tier rail", () => {
  placement.commitRailZoneOrder("right", [BELL]);
  assert.equal(slotOf("notification.bell"), "workspace.rail", "it is still the bell, now in the right rail");
  assert.equal(homeOf(BELL), "workspace.rail", "one home");
  assert.equal(getCapabilityPlacements()[BELL]?.tier, "technical", "no second, badge-less panel icon");

  placement.commitRailZoneOrder("top", [BELL]);
  assert.equal(slotOf("notification.bell"), "app.header.center");

  placement.commitRailZoneOrder("sidebar", [BELL]);
  assert.equal(slotOf("notification.bell"), "sidebar.rail");

  placement.commitRailZoneOrder("header", [BELL]);
  assert.equal(slotOf("notification.bell"), "app.header.actions", "and back to the header");
});

test("History moves into the Project rail and back", () => {
  placement.commitRailZoneOrder("sidebar", ["widget:shell.history"]);
  assert.equal(slotOf("shell.history"), "sidebar.rail");
  placement.commitRailZoneOrder("right", ["widget:shell.history"]);
  assert.equal(slotOf("shell.history"), "workspace.rail");
  placement.commitRailZoneOrder("header", ["widget:shell.history"]);
  assert.ok(placement.HEADER_RAIL_SLOTS.includes(slotOf("shell.history") as typeof placement.HEADER_RAIL_SLOTS[number]));
});

test("the account is off every rail until it is dropped on one, and goes home when pulled off", () => {
  assert.equal(slotOf(ACCOUNT_WIDGET_ID), null, "the layout gives the account its home");
  placement.commitRailZoneOrder("right", [ACCOUNT_RAIL_ITEM_ID]);
  assert.equal(slotOf(ACCOUNT_WIDGET_ID), "workspace.rail", "dropped from its home, it shows in the rail");
  placement.commitRailZoneOrder("sidebar", [ACCOUNT_RAIL_ITEM_ID]);
  assert.equal(slotOf(ACCOUNT_WIDGET_ID), "sidebar.rail", "one account, moved");
  placement.removeRailItem("sidebar", ACCOUNT_RAIL_ITEM_ID);
  assert.equal(slotOf(ACCOUNT_WIDGET_ID), null);
});

test("the account's home stands down only while a rail draws it", async () => {
  const { createElement, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { useAccountInRail } = await import("../src/accountRailPresence.ts");
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const seen: boolean[] = [];
  function Probe() { seen.push(useAccountInRail()); return null; }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(Probe)); });
  assert.equal(seen.at(-1), false);
  const first = markAccountInRail();
  const second = markAccountInRail();
  await act(async () => {});
  assert.equal(seen.at(-1), true);
  first();
  first();
  await act(async () => {});
  assert.equal(seen.at(-1), true, "an unmark counts once");
  second();
  await act(async () => {});
  assert.equal(seen.at(-1), false);
  await act(async () => { root.unmount(); });
});
