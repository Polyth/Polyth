// The navigator's Team with a disabled account in the Space: hidden until the
// list options ask for it (its direct chat with it), then a gray row tagged
// "Disabled" that reopens that chat but cannot be written to.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { Project, SessionProjection } from "@polyth/contracts";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  Event: dom.Event,
  getComputedStyle: (elt: Element, pseudo?: string | null) =>
    (dom as unknown as { getComputedStyle(el: Element, pseudo?: string | null): CSSStyleDeclaration })
      .getComputedStyle(elt, pseudo),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "location", { value: dom.location, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", {
  value: (dom as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement,
  configurable: true,
});
Object.defineProperty(globalThis, "requestAnimationFrame", {
  value: (callback: FrameRequestCallback) => { callback(0); return 0; },
  configurable: true,
});
Object.defineProperty(globalThis, "cancelAnimationFrame", { value: () => {}, configurable: true });
Object.defineProperty(dom, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {},
    dispatchEvent: () => false,
  }),
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The account a browser with nothing stored reads as.
const ME = "usr_owner";
const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.endsWith("/api/spaces")) return answer({ spaces: [{ id: "s", name: "S", role: "owner" }], joined: [], activeSpaceId: "s" });
  if (url.endsWith("/members")) {
    return answer([
      { userId: ME, spaceId: "s", role: "owner", createdAt: 0, name: "Me" },
      { userId: "u-iryna", spaceId: "s", role: "member", createdAt: 0, name: "Iryna" },
      { userId: "u-tv", spaceId: "s", role: "member", createdAt: 0, name: "Tv", disabled: true },
    ]);
  }
  if (url.endsWith("/api/auth/accounts")) return answer({ currentAccountId: ME, accounts: [] });
  return answer([]);
}) as typeof fetch;

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const store = await import("../src/store.ts");
const { setSidebarViewMode } = await import("../src/sidebarPrefs.ts");
const { setSidebarLayout } = await import("../src/sidebarLayout.ts");
const { refreshTeam } = await import("../src/team.ts");
const { TEAM_FOLDED_KEY, TEAM_SHOW_DISABLED_KEY } = await import("../src/navigatorState.ts");
const { default: Sidebar } = await import("../src/components/Sidebar.tsx");

const MouseEventCtor = (dom as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent;
const click = (el: Element) => el.dispatchEvent(new MouseEventCtor("click", { bubbles: true }));
const project = (id: string, extra: Partial<Project> = {}): Project => ({ id, path: `/work/${id}`, name: id, createdAt: 1, ...extra });
const withTv: SessionProjection = {
  id: "with-tv", projectId: "people", title: "Me, Tv", status: "idle", createdAt: 1, updatedAt: 1,
  purpose: "conversation", directPeople: [ME, "u-tv"],
} as SessionProjection;

async function render(): Promise<{ container: HTMLElement; unmount: () => Promise<void> }> {
  setSidebarViewMode("rail");
  setSidebarLayout({ collapsed: false });
  const ticket = store.beginProjectListRequest();
  store.publishProjectList(ticket, [project("alpha"), project("people", { name: "Team", people: true })]);
  store.activateProject("alpha");
  store.upsertSession(withTv);
  await refreshTeam(true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(Sidebar)); });
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

const personRows = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".team-person")]
  .map((row) => `${row.querySelector(".session-title-text")?.textContent}${row.hasAttribute("data-disabled") ? ":disabled" : ""}`);

test("a disabled account is hidden from Team until the list options show it, tagged", async () => {
  localStorage.removeItem(TEAM_SHOW_DISABLED_KEY);
  const { container, unmount } = await render();
  try {
    assert.deepEqual(personRows(container), ["Iryna"], "only people who can be written to");
    const section = () => container.querySelector<HTMLElement>("[data-team-section]")!;
    const roomChats = () => [...section().querySelectorAll<HTMLElement>(".session-row")]
      .filter((row) => !row.closest(".team-person"));
    assert.equal(roomChats().length, 0, "a hidden person takes their direct chat along");

    const filter = () => container.querySelector<HTMLElement>(".sidebar-filter button")!;
    const entry = () => [...document.querySelectorAll<HTMLElement>('.nav-list-options:not([data-exit-ghost]) [role="switch"]')]
      .find((node) => node.textContent?.trim() === "Disabled accounts");
    await act(async () => { click(filter()); });
    assert.ok(entry(), "the list options offer disabled accounts");
    assert.equal(entry()!.getAttribute("aria-checked"), "false");
    await act(async () => { click(entry()!); });
    assert.equal(localStorage.getItem(TEAM_SHOW_DISABLED_KEY), "1");

    assert.deepEqual(personRows(container), ["Iryna", "Tv:disabled"]);
    assert.equal(roomChats().length, 0, "Tv's row stands for that chat");
    const tv = container.querySelector<HTMLElement>(".team-person[data-disabled]")!;
    assert.equal(tv.querySelector(".team-person-tag")?.textContent, "Disabled");
    const press = tv.querySelector<HTMLButtonElement>(".session-btn")!;
    assert.equal(press.disabled, false, "an existing chat can still be reopened");
    assert.equal(press.getAttribute("aria-label"), "Tv (account disabled)");
  } finally {
    await unmount();
    localStorage.removeItem(TEAM_SHOW_DISABLED_KEY);
  }
});

// The wide navigator: Team is a row of the header block, a peer of Agents,
// with the Agents row's chevron; the row folds its people away.
test("Team is a header-block row beside Agents that folds its people", async () => {
  localStorage.removeItem(TEAM_FOLDED_KEY);
  const { container, unmount } = await render();
  try {
    const section = () => container.querySelector<HTMLElement>("[data-team-section]");
    assert.equal(section()?.closest(".sidebar-nav-block") != null, true,
      `Team is in the header block: ${container.innerHTML.slice(0, 300)}`);
    assert.equal(container.querySelectorAll("[data-team-section]").length, 1, "and not again in the list");
    const row = () => section()!.querySelector<HTMLButtonElement>("button.sidebar-nav-row")!;
    assert.equal(row().textContent?.trim(), "Team");
    assert.equal(row().getAttribute("aria-expanded"), "true");
    assert.equal(section()!.querySelector(".sidebar-nav-disclosure") != null, true, "the Agents row's chevron");
    assert.deepEqual(personRows(container), ["Iryna"]);

    await act(async () => { click(row()); });
    assert.equal(row().getAttribute("aria-expanded"), "false");
    assert.equal(section()!.hasAttribute("data-folded"), true);
    assert.deepEqual(personRows(container), [], "folded, the people go");
    assert.equal(localStorage.getItem(TEAM_FOLDED_KEY), "1", "the fold is kept");

    const KeyboardEventCtor = (dom as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent;
    await act(async () => { row().dispatchEvent(new KeyboardEventCtor("keydown", { key: "ArrowRight", bubbles: true })); });
    assert.equal(row().getAttribute("aria-expanded"), "true", "ArrowRight unfolds, as on the Agents chevron");
    assert.deepEqual(personRows(container), ["Iryna"]);
  } finally {
    await unmount();
    localStorage.removeItem(TEAM_FOLDED_KEY);
  }
});
