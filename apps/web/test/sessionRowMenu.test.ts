// Session row actions (P2-W1), mounted through a real React root: every row
// owns one ui/Menu reachable through right-click, long-press, Shift+F10, and
// a single ellipsis trigger (hover-revealed on mouse-only pointers; on touch,
// only the open or keyboard-focused row). The menu carries delete/archive/pin/labels with correct ARIA menu
// roles and the keyboard contract (focus lands in the menu, arrows cycle,
// Escape closes back to the opener). Every menu/swipe deletion confirms, with
// additional activity context for a running session. Quick archive/delete
// buttons mount while a touch swipe is in progress or while Shift is held on
// a desktop shell (shift-quick mode); Shift-quick delete skips confirmation
// for background rows and keeps it for sessions with live agent activity or
// a package-owned isolation workspace, and Shift-quick archive likewise skips
// the soft archive preference prompt for idle rows only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type {
  SessionIsolation,
  SessionIsolationIdentity,
  SessionProjection,
  WorkspaceLabel,
} from "@polyth/contracts";
import { readFile } from "node:fs/promises";

const dom = new Window();
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "isSecureContext", { value: true, configurable: true });
// Menus restore focus through requestAnimationFrame; run it synchronously.
Object.defineProperty(globalThis, "requestAnimationFrame", {
  configurable: true,
  value: (callback: FrameRequestCallback) => { callback(0); return 1; },
});
Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => {} });

// Deterministic shell mode: responsiveShell caches these MediaQueryLists on
// first use, so the mutable `matches` flags steer wide vs compact per test.
const media = { compact: false, phone: false };
const mediaQueryList = (key: "compact" | "phone") => ({
  get matches() { return media[key]; },
  media: key,
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent: () => true,
});
Object.defineProperty(dom, "matchMedia", {
  configurable: true,
  value: (query: string) => {
    if (query.includes("hover: hover") && query.includes("pointer: fine")) {
      return {
        get matches() { return true; },
        media: query,
        onchange: null,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => true,
      };
    }
    return mediaQueryList(query.includes("960") ? "compact" : "phone");
  },
});
let copiedText = "";
Object.defineProperty(dom.navigator, "clipboard", {
  value: { writeText: async (text: string) => { copiedText = text; } },
  configurable: true,
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Deterministic API seam: record calls, answer [] / {} like an empty server.
const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
let labelFixtures: WorkspaceLabel[] = [];
let sessionListFixtures: SessionProjection[] | null = null;
let worktreeFixtures: Array<{ path: string; branch: string; isMain: boolean }> = [];
// Single-session reads by id: a fixture, or 404 when the id is listed as gone.
const sessionReadFixtures = new Map<string, SessionProjection>();
const goneSessionIds = new Set<string>();
(globalThis as { fetch?: unknown }).fetch = async (url: string, init?: { method?: string; body?: string }) => {
  const request = { url: String(url), method: init?.method ?? "GET", ...(init?.body ? { body: init.body } : {}) };
  fetchCalls.push(request);
  const readId = request.method === "GET" ? /^\/api\/sessions\/([^/?]+)$/.exec(request.url)?.[1] : undefined;
  if (readId && goneSessionIds.has(readId)) {
    const payload = { error: "not-found", message: "session not found" };
    return { ok: false, status: 404, statusText: "Not Found", json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  const payload = readId && sessionReadFixtures.has(readId)
    ? sessionReadFixtures.get(readId)
    : request.method === "GET" && request.url === "/api/labels"
    ? labelFixtures
    : request.method === "GET" && request.url === "/api/sessions/s-idle"
      ? { id: "s-idle", projectId: "p1", title: "Idle session", status: "idle", createdAt: 1, updatedAt: 1 }
    // An empty server's complete first summary page: nothing more to page in.
    : request.method === "GET" && request.url.startsWith("/api/sessions/summaries?")
      ? { sessions: [], revision: 0, complete: true }
    : request.method === "GET" && request.url.startsWith("/api/sessions?") && sessionListFixtures !== null
      ? sessionListFixtures
      : request.method === "GET" && request.url.startsWith("/api/worktrees?")
        ? worktreeFixtures
      : [];
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
};

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const {
  activateProject, activateSession, applyEvents, applyProjectUpsert, closePage, openPage, setSessions, setSidebarOpen, upsertSessions,
} = await import("../src/store.ts");
const { registerPage } = await import("../src/pages.ts");
const { default: SessionList } = await import("../src/components/sidebar/SessionList.tsx");
const { default: Sidebar } = await import("../src/components/Sidebar.tsx");
const { default: AlertDialog } = await import("../src/components/AlertDialog.tsx");
const { sessionDateInputValue } = await import("../src/sessionDates.ts");
const { setShowDateGroups } = await import("../src/sidebarPrefs.ts");

const session = (over: Partial<SessionProjection>): SessionProjection => ({
  id: "s", projectId: "p1", title: "session", status: "idle",
  createdAt: Date.now() - 60_000, updatedAt: Date.now() - 30_000,
  ...over,
});
const label = (id: string, name: string): WorkspaceLabel => ({
  id,
  name,
  color: `label-color-${id}`,
  position: Number(id.replace(/\D/g, "")) || 0,
  revision: 1,
});

const MouseEventCtor = (dom as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent;
const KeyboardEventCtor = (dom as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent;
const EventCtor = (dom as unknown as { Event: typeof Event }).Event;

/** The row menu renders through a ui/Menu portal on document.body. */
const openMenu = () => document.querySelector<HTMLElement>('[role="menu"]');
const menuItems = () =>
  [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')];

async function mountList() {
  activateProject("p1");
  setSessions("p1", [
    session({ id: "s-idle", title: "Idle session" }),
    session({ id: "s-run", title: "Running session", status: "working", lastTurnAt: Date.now() - 10_000 }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement("div", null,
      createElement(SessionList, { projectId: "p1" }),
      createElement(AlertDialog),
    ));
  });
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

function rowOf(container: HTMLElement, title: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>(".session-row")]
    .find((el) => (el.textContent ?? "").includes(title));
  assert.ok(row, `row for "${title}" rendered`);
  return row!;
}

test("while a package page owns the canvas no chat row is current, and the chat comes back with it", async () => {
  const offPage = registerPage({ id: "agents", title: "Agents", component: () => null });
  const { container, unmount } = await mountList();
  try {
    await act(async () => { activateSession("s-idle"); });
    assert.ok(rowOf(container, "Idle session").classList.contains("active"));
    await act(async () => { openPage("agents", "a1"); });
    assert.equal(container.querySelector(".session-row.active"), null, "the agent's page is what is open");
    assert.equal(rowOf(container, "Idle session").querySelector(".session-btn")?.getAttribute("aria-current"), null);
    await act(async () => { closePage(); });
    assert.ok(rowOf(container, "Idle session").classList.contains("active"), "Chat returns to the same chat");
  } finally {
    offPage();
    await unmount();
  }
});

test("subagent sessions stay collapsed under their parent until expanded", async () => {
  activateProject("p1");
  setSessions("p1", [
    session({ id: "parent", title: "Parent session" }),
    session({ id: "child", parentId: "parent", title: "Delegated review" }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(SessionList, { projectId: "p1" })));
    assert.match(container.textContent ?? "", /Parent session/);
    assert.doesNotMatch(container.textContent ?? "", /Delegated review/);
    const toggle = container.querySelector<HTMLButtonElement>(".session-subagent-toggle");
    assert.equal(toggle?.getAttribute("aria-expanded"), "false");
    await act(async () => toggle?.click());
    assert.match(container.textContent ?? "", /Delegated review/);
    assert.equal(toggle?.getAttribute("aria-expanded"), "true");
    await act(async () => toggle?.click());
    assert.doesNotMatch(container.textContent ?? "", /Delegated review/);
    assert.equal(toggle?.getAttribute("aria-expanded"), "false");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("workflow units never take a row of their own, even when they outrank their parent", async () => {
  activateProject("p1");
  const now = Date.now();
  // A workflow parent runs no turn of its own, so its units are newer than it
  // and newer than every other chat on the first page.
  setSessions("p1", [
    session({ id: "wf-parent", title: "Workflow parent", lastTurnAt: now - 3_600_000 }),
    ...Array.from({ length: 8 }, (_, index) => session({
      id: `chat-${index}`, title: `Ordinary chat ${index}`, lastTurnAt: now - 60_000 - index * 1_000,
    })),
    session({ id: "wf-builder", parentId: "wf-parent", purpose: "workflow", title: "Builder unit", lastTurnAt: now - 1_000 }),
    session({ id: "wf-reviewer", parentId: "wf-parent", purpose: "workflow", title: "Reviewer unit", lastTurnAt: now - 500 }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(SessionList, { projectId: "p1" })));
    const text = () => container.textContent ?? "";
    assert.doesNotMatch(text(), /Builder unit|Reviewer unit/, "units do not fill the first page as chats");
    assert.match(text(), /Ordinary chat 5/, "the page slots go to chats of their own");
    assert.doesNotMatch(text(), /Workflow parent/, "the older parent is past the first page");
    await act(async () => container.querySelector<HTMLButtonElement>(".show-more-sessions")?.click());
    assert.match(text(), /Workflow parent/);
    assert.doesNotMatch(text(), /Builder unit/, "units stay folded inside their parent");
    const parentRow = [...container.querySelectorAll<HTMLElement>(".session-subagent-parent")]
      .find((node) => (node.textContent ?? "").includes("Workflow parent"));
    const toggle = parentRow?.querySelector<HTMLButtonElement>(".session-subagent-toggle");
    assert.ok(toggle, "the parent offers its units behind a disclosure");
    await act(async () => toggle!.click());
    assert.match(text(), /Builder unit/);
    assert.match(text(), /Reviewer unit/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("opening a workflow unit unfolds its parent and keeps the parent in view", async () => {
  activateProject("p1");
  const now = Date.now();
  setSessions("p1", [
    session({ id: "wf-parent-2", title: "Run parent", lastTurnAt: now - 3_600_000 }),
    ...Array.from({ length: 8 }, (_, index) => session({
      id: `busy-${index}`, title: `Busy chat ${index}`, lastTurnAt: now - 60_000 - index * 1_000,
    })),
    session({ id: "wf-unit", parentId: "wf-parent-2", purpose: "workflow", title: "Opened unit", lastTurnAt: now - 1_000 }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { activateSession("wf-unit"); });
    await act(async () => root.render(createElement(SessionList, { projectId: "p1" })));
    await act(async () => { await Promise.resolve(); });
    assert.match(container.textContent ?? "", /Run parent/);
    assert.ok(rowOf(container, "Opened unit").classList.contains("active"));
  } finally {
    await act(async () => { activateSession(null); });
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a unit whose parent has not loaded waits for it, and stands alone only when the parent is gone", async () => {
  activateProject("p1");
  sessionReadFixtures.set("remote-parent", session({ id: "remote-parent", title: "Remote parent" }));
  goneSessionIds.add("deleted-parent");
  setSessions("p1", [
    session({ id: "early-unit", parentId: "remote-parent", purpose: "workflow", title: "Early unit" }),
    session({ id: "orphan-unit", parentId: "deleted-parent", purpose: "workflow", title: "Orphan unit" }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(SessionList, { projectId: "p1" })));
    for (let flush = 0; flush < 4; flush += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.ok(fetchCalls.some((call) => call.url === "/api/sessions/remote-parent"), "the missing parent is read");
    assert.match(container.textContent ?? "", /Remote parent/, "the read parent is listed");
    assert.doesNotMatch(container.textContent ?? "", /Early unit/, "its unit nests inside it");
    assert.match(container.textContent ?? "", /Orphan unit/, "a unit whose parent is gone is still reachable");
  } finally {
    sessionReadFixtures.clear();
    goneSessionIds.clear();
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a session paused on a provider limit shows a timer mark, not the failure badge", async () => {
  activateProject("p1");
  setSessions("p1", [
    session({
      id: "limited",
      title: "Limited session",
      status: "failed",
      resume: { resumeAt: Date.now() + 60_000, scope: "quota", attempt: 1, userMessageSeq: 2 },
    }),
    session({ id: "broken", title: "Broken session", status: "failed" }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(SessionList, { projectId: "p1" })));
    const limited = container.querySelector(".session-lead-mark.rate-limited");
    assert.ok(limited, "the paused row renders the rate-limited lead mark");
    assert.ok(limited.querySelector("svg"), "the mark is the Timer icon");
    assert.equal(container.querySelectorAll(".session-lead-mark.failed").length, 1, "only the real failure keeps the red badge");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a background row awaiting approval shows the shield before it is opened again", async () => {
  activateProject("p1");
  const visited = session({ id: "visited", title: "Visited earlier", attention: { questions: 0, permissions: 0, unread: 0 } });
  setSessions("p1", [visited, session({ id: "now-open", title: "Open now" })]);
  // An earlier visit cached this chat's window; opening another chat moved
  // the live subscription away, so that window misses what comes next.
  activateSession("visited");
  applyEvents([
    { id: "visited-1", sessionId: "visited", seq: 1, time: 1, type: "user/message", data: { text: "Deploy it" }, v: 1 },
    { id: "visited-2", sessionId: "visited", seq: 2, time: 2, type: "assistant/message", data: { partId: "a1", text: "On it" }, v: 1 },
  ]);
  activateSession("now-open");
  // The approval request reaches this client as the server projection alone.
  upsertSessions([{ ...visited, status: "waiting", summary: true, attention: { questions: 0, permissions: 1, unread: 0 } }]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(SessionList, { projectId: "p1" })));
    const row = rowOf(container, "Visited earlier");
    assert.ok(row.querySelector(".session-lead-mark.approval svg"), "the row marks the approval with the shield");
    assert.equal(row.querySelector(".session-lead-mark.reply"), null, "not with the question mark");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    activateSession(null);
  }
});

test("empty worktrees start compact but remain expandable", async () => {
  worktreeFixtures = [{ path: "/tmp/empty-worktree", branch: "feature/empty", isMain: false }];
  const { container, unmount } = await mountList();
  try {
    const toggle = container.querySelector<HTMLButtonElement>(".session-worktree-toggle");
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(container.querySelector(".session-worktree-group .session-worktree-sessions"), null);
    await act(async () => { toggle.click(); });
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.ok(container.querySelector(".session-worktree-group .session-worktree-sessions"));
    await act(async () => { toggle.click(); });
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
  } finally {
    worktreeFixtures = [];
    await unmount();
  }
});

test("right-click opens the row-scoped menu with delete/archive/pin and menu ARIA", async () => {
  const { container, unmount } = await mountList();
  try {
    const row = rowOf(container, "Idle session");
    await act(async () => {
      row.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    const menu = openMenu();
    assert.ok(menu, "context menu opened");
    assert.ok(row.classList.contains("menu-open"), "open row keeps its trigger revealed");
    // Scoped to the exact row that was right-clicked.
    assert.equal(menu!.getAttribute("aria-label"), "Actions for Idle session");
    const items = menuItems().map((b) => b.textContent?.trim());
    for (const expected of ["Rename", "Fork", "Copy session ID", "Pin to top", "Archive", "Delete"]) {
      assert.ok(items.some((t) => t?.startsWith(expected)), `menu offers ${expected} (got: ${items.join(", ")})`);
    }

    // Keyboard contract: focus is in the menu, arrows cycle, Escape closes.
    assert.equal(document.activeElement?.textContent?.trim(), "Rename");
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEventCtor("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    assert.equal(document.activeElement?.textContent?.trim(), "Fork");
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEventCtor("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    assert.equal(openMenu(), null, "Escape closes the menu");
    // A context-menu open returns focus to the row itself, not the ellipsis.
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Open Idle session");
  } finally {
    await unmount();
  }
});

test("the session ellipsis trigger opens the same menu and receives returned focus", async () => {
  const { container, unmount } = await mountList();
  try {
    const row = rowOf(container, "Idle session");
    const trigger = row.querySelector<HTMLButtonElement>(".session-menu-trigger");
    assert.ok(trigger, "session actions have a single discoverable trigger");
    assert.equal(trigger!.getAttribute("aria-haspopup"), "menu");
    assert.equal(
      row.querySelectorAll("button[aria-haspopup]").length,
      1,
      "exactly one menu trigger per row — no duplicated tab stop",
    );
    await act(async () => { trigger!.click(); });
    assert.ok(openMenu(), "the trigger opens the row menu");
    assert.equal(trigger!.getAttribute("aria-expanded"), "true");

    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEventCtor("keydown", {
        key: "Escape", bubbles: true, cancelable: true,
      }));
    });
    assert.equal(openMenu(), null);
    assert.equal(document.activeElement, trigger, "focus returns to the ellipsis opener");
  } finally {
    await unmount();
  }
});

test("Escape closes a session menu inside the real mobile Sidebar, not the drawer", async () => {
  media.compact = true;
  applyProjectUpsert({ id: "p1", name: "Project one", path: "/workspace", createdAt: Date.now() });
  activateProject("p1");
  setSessions("p1", [session({ id: "s-mobile", title: "Mobile session" })]);
  setSidebarOpen(true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(Sidebar)); });
    const drawer = container.querySelector<HTMLElement>("#polyth-session-drawer");
    const trigger = container.querySelector<HTMLButtonElement>(
      '.session-menu-trigger[aria-label="Actions for Mobile session"]',
    );
    assert.ok(drawer?.classList.contains("open"), "real compact Sidebar drawer is open");
    assert.ok(trigger, "session trigger is rendered in the Sidebar");

    await act(async () => { trigger!.click(); });
    assert.ok(document.querySelector('[role="menu"][aria-label="Actions for Mobile session"]'));
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEventCtor("keydown", {
        key: "Escape", bubbles: true, cancelable: true,
      }));
    });

    assert.equal(
      document.querySelector('[role="menu"][aria-label="Actions for Mobile session"]'),
      null,
      "Escape closes only the nested menu",
    );
    assert.ok(drawer!.classList.contains("open"), "Sidebar drawer remains open");
    assert.equal(document.activeElement, trigger, "focus returns to the session trigger");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    setSidebarOpen(false);
    media.compact = false;
  }
});

test("right-click Copy session ID writes the exact row id to the clipboard", async () => {
  const { container, unmount } = await mountList();
  try {
    copiedText = "";
    const row = rowOf(container, "Idle session");
    await act(async () => {
      row.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    const copy = menuItems().find((button) => button.textContent?.trim() === "Copy session ID");
    assert.ok(copy, "copy action is available in the row context menu");
    await act(async () => {
      copy!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(copiedText, "s-idle");
    assert.equal(openMenu(), null, "successful copy closes the menu");
  } finally {
    await unmount();
  }
});

test("the state column shows a resting pin, live state wins, and an empty column lets the pill hug the title", async () => {
  activateProject("p1");
  setSessions("p1", [
    session({ id: "pin-idle", title: "Pinned idle", pinned: { position: 0 } }),
    session({ id: "pin-run", title: "Pinned working", status: "working", lastTurnAt: Date.now() - 5_000, pinned: { position: 1 } }),
    session({ id: "plain-idle", title: "Plain idle" }),
    session({ id: "plain-unread", title: "Plain unread", attention: { unread: 1 } } as Partial<SessionProjection>),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(SessionList, { projectId: "p1" })); });
    const pinIdle = rowOf(container, "Pinned idle");
    const lead = pinIdle.querySelector(".session-lead");
    assert.ok(lead?.querySelector(".session-lead-pin svg"), "a pinned chat at rest shows its pin in the state column");
    assert.equal(lead?.querySelector(".session-lead-pin")?.getAttribute("aria-hidden"), "true", "the lead pin is decorative");
    assert.equal(pinIdle.querySelector(".session-pin-icon"), null, "no trailing pin");
    assert.equal(pinIdle.querySelector(".session-identity .session-lead-pin"), null);
    assert.equal(pinIdle.dataset.lead, "mark", "the pin fills the column, so the pill keeps the state-column start");
    // Pinned-ness stays in the accessible description, whatever the column shows.
    for (const row of [pinIdle, rowOf(container, "Pinned working")]) {
      const ids = row.querySelector(".session-btn")?.getAttribute("aria-describedby")?.split(" ") ?? [];
      const described = ids.map((id) => row.querySelector(`[id="${id}"]`)?.textContent ?? "").join(" ");
      assert.match(described, /Pinned/, "the row is described as pinned");
    }

    const pinRun = rowOf(container, "Pinned working");
    assert.ok(pinRun.querySelector(".session-lead .session-lead-spinner"), "working wins the state column");
    assert.equal(pinRun.querySelector(".session-lead-pin"), null, "no pin while live state shows");
    assert.equal(pinRun.dataset.lead, "mark");

    const plainIdle = rowOf(container, "Plain idle");
    assert.equal(plainIdle.dataset.lead, "empty", "an idle unpinned row leaves the column empty");
    assert.equal(plainIdle.querySelector(".session-lead")?.querySelector("[aria-hidden]"), null);

    const plainUnread = rowOf(container, "Plain unread");
    assert.ok(plainUnread.querySelector(".session-lead .session-lead-dot"));
    assert.equal(plainUnread.dataset.lead, "mark", "an unread dot is a mark");

    // The pin returns when the live state clears.
    await act(async () => {
      setSessions("p1", [
        session({ id: "pin-idle", title: "Pinned idle", pinned: { position: 0 } }),
        session({ id: "pin-run", title: "Pinned working", status: "idle", pinned: { position: 1 } }),
        session({ id: "plain-idle", title: "Plain idle" }),
      ]);
    });
    assert.ok(rowOf(container, "Pinned working").querySelector(".session-lead .session-lead-pin"), "the pin returns once the state clears");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("pinned chats are first across worktrees and their menu offers Unpin", async () => {
  activateProject("p1");
  setSessions("p1", [
    session({ id: "other", title: "Other worktree", branch: "feature/other", worktreePath: "/repo-other" }),
    session({ id: "pinned", title: "Pinned worktree", status: "working", branch: "feature/pinned", worktreePath: "/repo-pinned", pinned: { position: 0 } }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(SessionList, { projectId: "p1" })); });
    const org = container.querySelector<HTMLElement>(".session-org");
    const pinned = container.querySelector<HTMLElement>(".session-pinned");
    assert.ok(org && pinned, "pinned section is rendered");
    assert.equal(org!.firstElementChild, pinned, "pinned chats lead the worktree groups");
    assert.doesNotMatch(pinned!.textContent ?? "", /feature\/pinned/, "active state outranks the narrow worktree pill");
    // Live state wins the state column: a working pinned chat shows its
    // spinner and no pin; the trailing pin is gone for good.
    assert.ok(pinned!.querySelector(".session-lead .session-lead-spinner"), "working pinned chat shows its spinner");
    assert.equal(pinned!.querySelector(".session-lead-pin"), null, "live state hides the lead pin");
    assert.equal(pinned!.querySelector(".session-pin-icon"), null, "no trailing pin");
    // The full branch lives in the row's hover card (focus reveals it at once).
    const pinnedButton = pinned!.querySelector<HTMLButtonElement>(".session-btn");
    assert.ok(pinnedButton);
    await act(async () => { pinnedButton!.focus(); });
    assert.match(
      document.body.querySelector(".session-hover-card")?.textContent ?? "",
      /feature\/pinned/,
      "the full branch remains available on hover",
    );
    await act(async () => { pinnedButton!.blur(); });
    assert.equal(
      container.querySelectorAll('.session-worktree-sessions .session-row').length,
      1,
      "the pinned chat is not repeated inside its worktree",
    );

    const pinnedRow = rowOf(container, "Pinned worktree");
    assert.equal(pinnedRow.getAttribute("draggable"), null, "pinned chats are prioritized without drag sorting");
    assert.ok(pinnedRow.classList.contains("pinned"), "the pinned state has a themed row marker");
    assert.match(pinned.querySelector(".session-pinned-divider")?.textContent ?? "", /Pinned chats/);
    await act(async () => {
      pinnedRow.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    const items = menuItems().map((item) => item.textContent?.trim());
    assert.ok(items.includes("Unpin"), `pinned row offers Unpin (got: ${items.join(", ")})`);
    assert.ok(!items.includes("Pin to top"), "pinned row does not offer Pin to top");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("Pin to top writes a position ahead of every existing pin", async () => {
  activateProject("p1");
  setSessions("p1", [
    session({ id: "existing", title: "Existing pin", pinned: { position: 0 } }),
    session({ id: "target", title: "Pin me" }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    fetchCalls.length = 0;
    await act(async () => { root.render(createElement(SessionList, { projectId: "p1" })); });
    const target = rowOf(container, "Pin me");
    assert.equal(target.getAttribute("draggable"), null, "ordinary chats cannot be custom-sorted");
    await act(async () => {
      target.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    const pin = menuItems().find((button) => button.textContent?.trim() === "Pin to top");
    assert.ok(pin);
    await act(async () => {
      pin!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const shift = fetchCalls.find((call) => call.method === "PATCH" && call.url === "/api/sessions/existing/organize");
    const organize = fetchCalls.find((call) => call.method === "PATCH" && call.url === "/api/sessions/target/organize");
    assert.ok(shift && organize);
    assert.deepEqual(JSON.parse(shift!.body ?? "{}"), { pinned: { position: 1 } });
    assert.deepEqual(JSON.parse(organize!.body ?? "{}"), { pinned: { position: 0 } });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("session date filters and day dividers replace per-row age labels", async () => {
  const today = new Date(2026, 8, 12, 14).getTime();
  const yesterday = new Date(2026, 8, 11, 14).getTime();
  activateProject("p1");
  setSessions("p1", [
    session({ id: "today", title: "Today chat", createdAt: today, updatedAt: today }),
    session({ id: "yesterday", title: "Yesterday chat", createdAt: yesterday, updatedAt: yesterday }),
  ]);
  setShowDateGroups(true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(SessionList, {
        projectId: "p1",
        dateFilter: { mode: "date", date: sessionDateInputValue(today), from: "", to: "" },
      }));
    });
    assert.match(container.textContent ?? "", /Today chat/);
    assert.doesNotMatch(container.textContent ?? "", /Yesterday chat/);
    assert.equal(container.querySelectorAll(".session-date-divider").length, 1);
    assert.equal(container.querySelector(".session-time"), null, "chat age is not repeated on every row");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("date-group headings can be hidden without dropping chats or the pinned section", async () => {
  const now = Date.now();
  const twoDaysAgo = now - 2 * 24 * 60 * 60 * 1000;
  activateProject("p1");
  setSessions("p1", [
    session({ id: "pin", title: "Pinned chat", pinned: { position: 0 }, createdAt: now, updatedAt: now }),
    session({ id: "today", title: "Today chat", createdAt: now, updatedAt: now, lastTurnAt: now }),
    session({ id: "older", title: "Older chat", createdAt: twoDaysAgo, updatedAt: twoDaysAgo, lastTurnAt: twoDaysAgo }),
  ]);
  setShowDateGroups(true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(SessionList, { projectId: "p1" }));
    });
    assert.equal(container.querySelectorAll(".session-date-divider:not(.session-pinned-divider)").length, 1);
    assert.ok(container.querySelector(".session-pinned-divider"));
    await act(async () => { setShowDateGroups(false); });
    assert.equal(container.querySelector(".session-date-divider:not(.session-pinned-divider)"), null);
    assert.ok(container.querySelector(".session-pinned-divider"));
    assert.match(container.textContent ?? "", /Today chat/);
    assert.match(container.textContent ?? "", /Older chat/);
    assert.match(container.textContent ?? "", /Pinned chat/);
  } finally {
    setShowDateGroups(true);
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

const gitIsolation = (over: Partial<SessionIsolationIdentity> = {}): SessionIsolation => ({
  kind: "git-worktree",
  worktreePath: "/repo-isolated",
  worktreeBranch: "polyth/isolate/abc",
  targetBranch: "main",
  targetPath: "/repo",
  originPath: "/repo",
  baseCommit: "base",
  createdAt: "today",
  state: "active",
  ...over,
});

test("isolated sessions sit with main sessions, not worktree groups", async () => {
  activateProject("p1");
  setSessions("p1", [
    session({ id: "s-main", title: "Main session" }),
    session({
      id: "s-worktree",
      title: "User worktree session",
      worktreePath: "/repo-feature",
      branch: "feature/recent",
    }),
    session({
      id: "s-isolated",
      title: "Isolated session",
      worktreePath: "/repo-isolated",
      branch: "polyth/isolate/abc",
      isolation: gitIsolation(),
    }),
    session({
      id: "s-isolated-pin",
      title: "Pinned isolated",
      worktreePath: "/repo-isolated-pin",
      branch: "polyth/isolate/pin",
      isolation: gitIsolation({
        worktreePath: "/repo-isolated-pin",
        worktreeBranch: "polyth/isolate/pin",
      }),
      pinned: { position: 0 },
    }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement("div", null,
        createElement(SessionList, { projectId: "p1" }),
        createElement(AlertDialog),
      ));
    });

    const isolated = rowOf(container, "Isolated session");
    assert.equal(isolated.closest(".session-worktree-group"), null, "isolated rows are not worktree-grouped");
    assert.ok(isolated.closest(".session-worktree-sessions"), "isolated rows share the main session list");
    assert.equal(container.querySelector('[data-worktree="/repo-isolated"]'), null);
    assert.equal(
      [...container.querySelectorAll(".session-worktree-name")].some((el) =>
        (el.textContent ?? "").includes("polyth/isolate/")),
      false,
      "no isolate-branch worktree group chrome",
    );
    assert.ok(container.querySelector('[data-worktree="/repo-feature"]'), "user worktrees still group");

    await act(async () => {
      isolated.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    const items = menuItems().map((item) => item.textContent?.trim());
    assert.equal(items.includes("Delete"), true, "explicit hard-delete remains available for isolated sessions");
    assert.equal(items.includes("Fork"), false, "isolated rows omit Fork");
    const remove = menuItems().find((item) => item.textContent?.trim() === "Delete");
    await act(async () => { remove!.click(); });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Delete session"]');
    assert.ok(dialog, "isolated session deletion confirms the filesystem cleanup");
    assert.match(dialog.textContent ?? "", /isolation workspace and every file in it/i);
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>(".ui-btn--quiet")!.click();
    });

    const pinnedIsolated = rowOf(container, "Pinned isolated");
    assert.equal(pinnedIsolated.querySelector(".session-worktree-label"), null);
    assert.doesNotMatch(pinnedIsolated.textContent ?? "", /polyth\/isolate/);
    assert.doesNotMatch(
      pinnedIsolated.querySelector<HTMLButtonElement>(".session-btn")?.title ?? "",
      /polyth\/isolate/,
    );

    await act(async () => {
      root.render(createElement(SessionList, {
        projectId: "p1",
        searchMode: true,
        searchProjectName: "Acme",
      }));
    });
    const searchIsolated = rowOf(container, "Isolated session");
    const context = searchIsolated.querySelector(".session-search-context")?.textContent ?? "";
    assert.match(context, /Acme/);
    assert.doesNotMatch(context, /polyth\/isolate/);
    assert.doesNotMatch(context, /\/repo-isolated/);
    assert.match(
      rowOf(container, "User worktree session").querySelector(".session-search-context")?.textContent ?? "",
      /feature\/recent/,
    );
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("a pinned main-checkout chat shows the branch name, not the translated checkout caption", async () => {
  activateProject("p1");
  worktreeFixtures = [{ path: "/repo", branch: "master", isMain: true }];
  setSessions("p1", [
    session({ id: "s-pin-branch", title: "Pinned on branch", branch: "release", pinned: { position: 0 } }),
    session({ id: "s-pin-checkout", title: "Pinned on checkout", pinned: { position: 1 } }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(SessionList, { projectId: "p1" })); });
    const label = (title: string) => rowOf(container, title).querySelector(".session-worktree-label")?.getAttribute("title");
    assert.equal(label("Pinned on branch"), "release");
    assert.equal(label("Pinned on checkout"), "master");
  } finally {
    worktreeFixtures = [];
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("each worktree keeps its newest matching session visible before pagination", async () => {
  activateProject("p1");
  const now = Date.now();
  setSessions("p1", [
    ...Array.from({ length: 6 }, (_, index) => session({
      id: `main-${index}`,
      title: `Main session ${index}`,
      lastTurnAt: now + 6 - index,
    })),
    session({
      id: "worktree-recent",
      title: "Worktree recent",
      worktreePath: "/repo-feature",
      branch: "feature/recent",
      lastTurnAt: now - 1,
    }),
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(SessionList, { projectId: "p1" })));
    const group = container.querySelector<HTMLElement>('[data-worktree="/repo-feature"]');
    assert.ok(group, "the worktree group is present");
    assert.match(group!.textContent ?? "", /Worktree recent/);
    assert.equal(container.querySelector(".show-more-sessions"), null, "the visible worktree row is not hidden behind pagination");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("every permanent delete confirms; running sessions include activity context", async () => {
  const { container, unmount } = await mountList();
  try {
    // Idle: a declined confirmation sends nothing.
    const idleRow = rowOf(container, "Idle session");
    await act(async () => {
      idleRow.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    fetchCalls.length = 0;
    const idleDelete = menuItems().find((b) => b.textContent?.trim() === "Delete");
    assert.ok(idleDelete, "row menu offers Delete");
    await act(async () => { idleDelete!.click(); });
    const idleDialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Delete session"]');
    assert.ok(idleDialog, "idle delete opens the themed confirmation first");
    assert.match(idleDialog.textContent ?? "", /permanently removes the session and its history/i);
    await act(async () => {
      idleDialog.querySelector<HTMLButtonElement>(".ui-btn--quiet")!.click();
    });
    assert.equal(fetchCalls.filter((c) => c.method === "DELETE").length, 0, "declined idle delete changes nothing");

    // Accepting the same idle confirmation issues the delete.
    await act(async () => {
      idleRow.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    const idleDelete2 = menuItems().find((b) => b.textContent?.trim() === "Delete");
    await act(async () => { idleDelete2!.click(); });
    const idleDialog2 = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Delete session"]');
    assert.ok(idleDialog2);
    await act(async () => {
      idleDialog2.querySelector<HTMLButtonElement>(".alert-confirm")!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.ok(
      fetchCalls.some((c) => c.method === "DELETE" && c.url === "/api/sessions/s-idle"),
      `confirmed DELETE issued (got: ${JSON.stringify(fetchCalls)})`,
    );

    // The post-delete refresh answered [] through the fetch stub — re-seed the
    // store so the running row is still on screen for the second half.
    await act(async () => {
      setSessions("p1", [
        session({ id: "s-run", title: "Running session", status: "working", lastTurnAt: Date.now() - 10_000 }),
      ]);
    });

    // Running: confirmation additionally warns about active work.
    const runRow = rowOf(container, "Running session");
    await act(async () => {
      runRow.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    fetchCalls.length = 0;
    const runDelete = menuItems().find((b) => b.textContent?.trim() === "Delete");
    await act(async () => { runDelete!.click(); });
    const runDialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Delete session"]');
    assert.ok(runDialog, "running delete opens the themed confirmation first");
    assert.match(runDialog.textContent ?? "", /still running|permanently/i);
    await act(async () => {
      runDialog.querySelector<HTMLButtonElement>(".ui-btn--quiet")!.click();
    });
    assert.equal(fetchCalls.filter((c) => c.method === "DELETE").length, 0, "declined confirm deletes nothing");

    // Accepted confirm goes through.
    await act(async () => {
      runRow.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    const runDelete2 = menuItems().find((b) => b.textContent?.trim() === "Delete");
    await act(async () => { runDelete2!.click(); });
    const runDialog2 = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Delete session"]');
    assert.ok(runDialog2);
    await act(async () => {
      runDialog2.querySelector<HTMLButtonElement>(".alert-confirm")!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.ok(fetchCalls.some((c) => c.method === "DELETE" && c.url === "/api/sessions/s-run"));
  } finally {
    await unmount();
  }
});

test("quick actions absent at rest; keyboard reaches the same menu via Shift+F10", async () => {
  const { container, unmount } = await mountList();
  try {
    const row = rowOf(container, "Idle session");
    // No resting quick buttons: without a swipe or a held Shift the row has
    // exactly two interactive elements — open button and menu trigger.
    assert.equal(row.querySelector(".session-quick"), null, "quick actions absent at rest");
    assert.equal(row.getAttribute("data-swipe"), "closed");
    assert.equal(row.querySelectorAll("button").length, 2, "row = open button + menu trigger");

    // Shift+F10 on the row button opens the row menu (keyboard alternative to
    // right-click/long-press) and Escape returns focus to the row.
    const open = row.querySelector<HTMLButtonElement>(".session-btn")!;
    await act(async () => {
      open.dispatchEvent(new KeyboardEventCtor("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
    });
    assert.ok(openMenu(), "Shift+F10 opens the row menu");
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEventCtor("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    assert.equal(openMenu(), null);
    assert.equal(document.activeElement, open, "focus returns to the row button");
  } finally {
    await unmount();
  }
});

test("pointer intent wires the bounded session-tail prefetch once", async () => {
  const { container, unmount } = await mountList();
  try {
    const open = rowOf(container, "Idle session").querySelector<HTMLButtonElement>(".session-btn")!;
    const before = fetchCalls.length;
    await act(async () => {
      open.dispatchEvent(new (dom as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent(
        "pointerover",
        { bubbles: true, pointerType: "mouse" },
      ));
      open.dispatchEvent(new (dom as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent(
        "pointerover",
        { bubbles: true, pointerType: "mouse" },
      ));
      await Promise.resolve();
    });
    assert.deepEqual(
      fetchCalls.slice(before).filter((call) => call.url.includes("/api/sessions/s-idle/events")),
      [{ url: "/api/sessions/s-idle/events?afterSeq=0&limit=400&prefetch=1", method: "GET" }],
    );
  } finally {
    await unmount();
  }
});

test("holding Shift skips confirmation only for non-isolated background rows", async () => {
  const { container, unmount } = await mountList();
  const pressShift = () => act(async () => {
    (dom as unknown as EventTarget).dispatchEvent(
      new KeyboardEventCtor("keydown", { key: "Shift", shiftKey: true }) as unknown as Event,
    );
  });
  const releaseShift = () => act(async () => {
    (dom as unknown as EventTarget).dispatchEvent(
      new KeyboardEventCtor("keyup", { key: "Shift" }) as unknown as Event,
    );
  });
  try {
    const idleRow = rowOf(container, "Idle session");
    assert.equal(idleRow.querySelector(".session-quick"), null, "no quick layer before Shift");

    await pressShift();
    assert.ok(idleRow.classList.contains("shift-quick"), "held Shift arms the row");
    const quick = idleRow.querySelector<HTMLElement>(".session-quick");
    assert.ok(quick, "quick layer mounts while Shift is held");
    assert.equal(quick!.querySelectorAll(".session-quick-btn").length, 2, "archive + delete");

    // Background idle row: Shift-quick delete is immediate — no dialog.
    fetchCalls.length = 0;
    const idleDelete = quick!.querySelector<HTMLButtonElement>(".session-quick-btn.danger");
    assert.ok(idleDelete);
    await act(async () => {
      idleDelete!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(
      document.querySelector('[role="dialog"][aria-label="Delete session"]'),
      null,
      "background rows delete without a confirmation",
    );
    assert.ok(
      fetchCalls.some((c) => c.method === "DELETE" && c.url === "/api/sessions/s-idle"),
      `immediate DELETE issued (got: ${JSON.stringify(fetchCalls)})`,
    );

    // The refresh stub answered [] — re-seed so the running row stays visible.
    await act(async () => {
      setSessions("p1", [
        session({ id: "s-run", title: "Running session", status: "working", lastTurnAt: Date.now() - 10_000 }),
      ]);
    });
    await pressShift();

    // A session with live agent activity keeps its confirmation even in
    // shift-quick mode.
    const runRow = rowOf(container, "Running session");
    fetchCalls.length = 0;
    const runDelete = runRow.querySelector<HTMLButtonElement>(".session-quick .session-quick-btn.danger");
    assert.ok(runDelete, "running row also mounts the quick layer");
    await act(async () => { runDelete!.click(); });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Delete session"]');
    assert.ok(dialog, "active work keeps the delete confirmation");
    await act(async () => {
      dialog!.querySelector<HTMLButtonElement>(".ui-btn--quiet")!.click();
    });
    assert.equal(fetchCalls.filter((c) => c.method === "DELETE").length, 0, "declined confirm deletes nothing");

    // Even an idle row keeps confirmation when the action will remove its
    // complete isolation workspace.
    await releaseShift();
    await act(async () => {
      setSessions("p1", [session({
        id: "s-isolated-shift",
        title: "Idle isolated session",
        worktreePath: "/repo-isolated-shift",
        branch: "polyth/isolate/shift",
        isolation: gitIsolation({
          worktreePath: "/repo-isolated-shift",
          worktreeBranch: "polyth/isolate/shift",
        }),
      })]);
    });
    await pressShift();
    const isolatedRow = rowOf(container, "Idle isolated session");
    const isolatedDelete = isolatedRow.querySelector<HTMLButtonElement>(".session-quick .session-quick-btn.danger");
    assert.ok(isolatedDelete, "isolated row mounts the Shift quick action");
    await act(async () => { isolatedDelete!.click(); });
    const isolatedDialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Delete session"]');
    assert.ok(isolatedDialog, "filesystem deletion never bypasses confirmation");
    assert.match(isolatedDialog.textContent ?? "", /isolation workspace and every file in it/i);
    await act(async () => {
      isolatedDialog.querySelector<HTMLButtonElement>(".ui-btn--quiet")!.click();
    });

    // Releasing Shift disarms the quick layer.
    await releaseShift();
    assert.equal(isolatedRow.querySelector(".session-quick"), null, "quick layer unmounts on release");
    assert.ok(!isolatedRow.classList.contains("shift-quick"));
  } finally {
    await releaseShift();
    await unmount();
  }
});

test("Shift-quick archive skips the preference prompt but still asks for live work", async () => {
  const { setUiSettings } = await import("../src/uiPrefs.ts");
  setUiSettings({ confirmSessionArchive: true });
  const { container, unmount } = await mountList();
  const pressShift = () => act(async () => {
    (dom as unknown as EventTarget).dispatchEvent(
      new KeyboardEventCtor("keydown", { key: "Shift", shiftKey: true }) as unknown as Event,
    );
  });
  const releaseShift = () => act(async () => {
    (dom as unknown as EventTarget).dispatchEvent(
      new KeyboardEventCtor("keyup", { key: "Shift" }) as unknown as Event,
    );
  });
  try {
    await pressShift();
    // The preference prompt exists for ordinary menu clicks; a deliberate
    // Shift-hover click on an idle row skips it.
    const idleRow = rowOf(container, "Idle session");
    const idleArchive = idleRow.querySelector<HTMLButtonElement>(".session-quick .session-quick-btn:not(.danger)");
    assert.ok(idleArchive, "idle row mounts the Shift quick archive");
    fetchCalls.length = 0;
    await act(async () => {
      idleArchive!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(
      document.querySelector('[role="dialog"][aria-label="Archive session"]'),
      null,
      "idle Shift-quick archive does not ask",
    );
    assert.ok(
      fetchCalls.some((c) => c.method === "POST" && c.url === "/api/sessions/s-idle/archive"),
      `archive request issued (got: ${JSON.stringify(fetchCalls)})`,
    );

    // Live work keeps its confirmation even in shift-quick mode.
    await releaseShift();
    await act(async () => {
      setSessions("p1", [
        session({ id: "s-run", title: "Running session", status: "working", lastTurnAt: Date.now() - 10_000 }),
      ]);
    });
    await pressShift();
    const runRow = rowOf(container, "Running session");
    fetchCalls.length = 0;
    const runArchive = runRow.querySelector<HTMLButtonElement>(".session-quick .session-quick-btn:not(.danger)");
    assert.ok(runArchive, "running row mounts the Shift quick archive");
    await act(async () => { runArchive!.click(); });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Archive active session"]');
    assert.ok(dialog, "active work keeps the archive confirmation");
    await act(async () => {
      dialog!.querySelector<HTMLButtonElement>(".ui-btn--quiet")!.click();
    });
    assert.equal(
      fetchCalls.filter((c) => c.method === "POST" && c.url.endsWith("/archive")).length,
      0,
      "declined confirm archives nothing",
    );
  } finally {
    setUiSettings({ confirmSessionArchive: false });
    await releaseShift();
    await unmount();
  }
});

test("six or fewer labels stay as inline menu checkboxes", async () => {
  labelFixtures = Array.from({ length: 6 }, (_, index) =>
    label(`label-${index + 1}`, `Label ${index + 1}`));
  const { container, unmount } = await mountList();
  try {
    const row = rowOf(container, "Idle session");
    await act(async () => {
      row.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });

    assert.equal(
      document.querySelectorAll('[role="menuitemcheckbox"]').length,
      6,
      "short label lists render inline checkboxes",
    );
    assert.equal(
      menuItems().some((item) => item.textContent?.trim() === "Labels…"),
      false,
      "short label lists do not add a nested picker",
    );
  } finally {
    labelFixtures = [];
    await unmount();
  }
});

test("more than six labels open a searchable apply-immediately picker", async () => {
  const labels = [
    label("label-1", "Alpha"),
    label("label-2", "Beta"),
    label("label-3", "Build"),
    label("label-4", "Docs"),
    label("label-5", "Feature"),
    label("label-6", "Fix"),
    label("label-7", "Gamma"),
  ];
  labelFixtures = labels;
  const { container, unmount } = await mountList();
  try {
    const row = rowOf(container, "Idle session");
    await act(async () => {
      row.dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    assert.equal(document.querySelectorAll('[role="menuitemcheckbox"]').length, 0);
    const openLabels = menuItems().find((item) => item.textContent?.trim() === "Labels…");
    assert.ok(openLabels, "long label lists expose one picker row");

    await act(async () => { openLabels!.click(); });
    const picker = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Labels"]');
    assert.ok(picker, "Labels row opens the responsive picker");
    assert.equal(picker!.querySelectorAll(".session-label-option").length, 7);

    const search = picker!.querySelector<HTMLInputElement>('[aria-label="Search labels"]');
    assert.ok(search, "picker has a searchable text input");
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(
        (dom as unknown as { HTMLInputElement: typeof HTMLInputElement }).HTMLInputElement.prototype,
        "value",
      )?.set;
      setValue!.call(search, "gamma");
      search!.dispatchEvent(new EventCtor("input", { bubbles: true }));
    });
    const filtered = picker!.querySelectorAll<HTMLElement>(".session-label-option");
    assert.equal(filtered.length, 1, "search filters labels");
    assert.match(filtered[0]?.textContent ?? "", /Gamma/);

    sessionListFixtures = [
      session({ id: "s-idle", title: "Idle session" }),
      session({ id: "s-run", title: "Running session", status: "working", lastTurnAt: Date.now() - 10_000 }),
    ];
    fetchCalls.length = 0;
    const gammaCheckbox = filtered[0]!.querySelector<HTMLInputElement>('input[type="checkbox"]');
    assert.ok(gammaCheckbox);
    await act(async () => {
      gammaCheckbox!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const organize = fetchCalls.find((call) =>
      call.method === "PATCH" && call.url === "/api/sessions/s-idle/organize");
    assert.ok(organize, "toggle calls organizeSession for the selected row");
    assert.deepEqual(JSON.parse(organize!.body ?? "{}"), { labelIds: ["label-7"] });
    assert.ok(
      document.querySelector('[role="dialog"][aria-label="Labels"]'),
      "the picker stays open after applying a label",
    );
  } finally {
    labelFixtures = [];
    sessionListFixtures = null;
    await unmount();
  }
});

test("palette session verbs reuse sidebar handlers and never expose delete", async () => {
  const [palette, list, actions] = await Promise.all([
    readFile(new URL("../src/components/CommandPalette.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/components/sidebar/SessionList.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/sessionActions.ts", import.meta.url), "utf8"),
  ]);
  for (const handler of [
    "archiveSessionWithPolicy",
    "renameSessionTitle",
    "toggleSessionPin",
  ]) {
    assert.ok(palette.includes(handler), `palette calls shared ${handler}`);
    assert.ok(list.includes(handler), `sidebar calls shared ${handler}`);
    assert.ok(actions.includes(`function ${handler}`), `${handler} has one implementation`);
  }
  // The verbs sit in the row's ⋯ menu (least destructive first); Tab or the
  // inward arrow opens it for the active row and a menu entry runs the verb.
  assert.match(
    palette,
    /SESSION_PALETTE_VERBS:[\s\S]*\[\s*"pin",\s*"rename",\s*"archive",?\s*\]/,
  );
  assert.match(palette, /e\.key === "Tab" \|\| \(e\.key === inwardArrow\(/);
  assert.match(palette, /setMenuFor\(selectedSession\.id\)/);
  assert.match(palette, /onSelect: \(\) => void runSessionVerb\(entry, verb\)/);
  assert.doesNotMatch(
    palette.slice(
      palette.indexOf("const SESSION_PALETTE_VERBS"),
      palette.indexOf("function RowIcon"),
    ),
    /delete/i,
  );
});

// ---- folders: filing, pinned rows and the one Move to list ------------------

/** A package's folders, as `host.sessions.registerContainers` receives them. */
async function withFolders<T>(run: (drops: Array<[string, string, readonly string[]]>) => Promise<T>): Promise<T> {
  const { registerContainers } = await import("../src/sessionContainers.ts");
  const drops: Array<[string, string, readonly string[]]> = [];
  const release = registerContainers({
    id: "test.folders",
    containersOf: (projectId) => (projectId === "p1" ? [{ key: "f1", label: "Folder one" }] : []),
    containerOf: (row) => row.folderId,
    drop: (projectId, key, ids) => { drops.push([projectId, key, ids]); },
  });
  try {
    return await run(drops);
  } finally {
    release();
  }
}

async function renderList() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(SessionList, { projectId: "p1" })); });
  return {
    container,
    async unmount() {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

test("a pinned chat moved into a folder shows in that folder, on top of it", async () => {
  const { setContainerOpen } = await import("../src/sessionContainers.ts");
  await withFolders(async () => {
    activateProject("p1");
    setSessions("p1", [
      session({ id: "loose-pin", title: "Loose pinned", pinned: { position: 0 } }),
      session({ id: "filed-pin", title: "Filed pinned", pinned: { position: 1 }, folderId: "f1", updatedAt: Date.now() - 50_000 }),
      session({ id: "filed", title: "Filed plain", folderId: "f1", updatedAt: Date.now() - 1_000 }),
    ]);
    setContainerOpen("p1", "f1", true);
    const view = await renderList();
    try {
      const pinnedSection = view.container.querySelector<HTMLElement>(".session-pinned");
      assert.ok(pinnedSection, "the loose pinned chat keeps the Pinned section");
      assert.match(pinnedSection!.textContent ?? "", /Loose pinned/);
      assert.doesNotMatch(pinnedSection!.textContent ?? "", /Filed pinned/, "a filed chat leaves Pinned for its folder");
      const folder = view.container.querySelector<HTMLElement>('.session-container[data-container="f1"]');
      assert.ok(folder, "the folder renders");
      const titles = [...folder!.querySelectorAll<HTMLElement>(".session-container-sessions .session-row .session-btn")]
        .map((row) => row.getAttribute("aria-label") ?? "");
      assert.equal(titles.length, 2, `both filed chats are in the folder (got ${titles.join(" | ")})`);
      assert.match(titles[0]!, /Filed pinned/, "the pinned chat leads its folder though it is older");
      assert.match(titles[1]!, /Filed plain/);
      assert.equal(folder!.querySelector(".session-container-count")?.textContent, "2");
    } finally {
      await view.unmount();
      setContainerOpen("p1", "f1", false);
    }
  });
});

test("any chat row is dragged onto a folder, its heading or its rows, to file it there", async () => {
  const { setContainerOpen, containerOpenChoice } = await import("../src/sessionContainers.ts");
  // Dragging a row is a fine-pointer gesture; the row reads the global matchMedia.
  const originalMatchMedia = (dom as unknown as { matchMedia: (query: string) => MediaQueryList }).matchMedia;
  const hadGlobal = Object.prototype.hasOwnProperty.call(globalThis, "matchMedia");
  const previousGlobal = (globalThis as { matchMedia?: unknown }).matchMedia;
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => query === "(pointer: fine)"
      ? { matches: true, media: query, addEventListener() {}, removeEventListener() {} }
      : originalMatchMedia(query),
  });
  await withFolders(async (drops) => {
    activateProject("p1");
    setSessions("p1", [
      session({ id: "loose", title: "Loose chat" }),
      session({ id: "filed", title: "Filed chat", folderId: "f1" }),
    ]);
    setContainerOpen("p1", "f1", true);
    const view = await renderList();
    const data = new Map<string, string>();
    const dataTransfer = {
      get types() { return [...data.keys()]; },
      setData: (type: string, value: string) => { data.set(type, value); },
      getData: (type: string) => data.get(type) ?? "",
      effectAllowed: "all",
      dropEffect: "none",
    };
    const fire = async (target: Element, type: string) => {
      const event = new EventCtor(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
      await act(async () => { target.dispatchEvent(event); });
      return event;
    };
    try {
      const looseButton = rowOf(view.container, "Loose chat").querySelector<HTMLElement>(".session-btn")!;
      assert.equal(looseButton.getAttribute("draggable"), "true", "a row of a project with folders can be dragged");
      await fire(looseButton, "dragstart");
      assert.equal(dataTransfer.getData("application/x-polyth-session-file"), "loose");

      // Over a row already in the folder: the folder takes it, its heading lights up.
      const filedRow = rowOf(view.container, "Filed chat");
      const over = await fire(filedRow, "dragover");
      assert.equal(over.defaultPrevented, true, "the folder accepts the drop");
      const head = view.container.querySelector<HTMLElement>('.session-container[data-container="f1"] .session-container-head');
      assert.equal(head?.getAttribute("data-session-drop-over"), "true");

      setContainerOpen("p1", "f1", false);
      await fire(filedRow.isConnected ? filedRow : head!, "drop");
      assert.deepEqual(drops, [["p1", "f1", ["loose"]]]);
      assert.equal(containerOpenChoice("p1", "f1"), true, "the folder opens to show the chat");
      assert.equal(head?.getAttribute("data-session-drop-over"), null, "the heading lets go after the drop");

      // Another project's chat passes through to that project's row: dropped
      // here it moves projects, so the folder neither lights up nor takes it.
      const { setDragSessionFile, endDragSessionFile } = await import("../src/dnd.ts");
      data.clear();
      setDragSessionFile(dataTransfer, { id: "elsewhere", projectId: "p2" });
      const foreign = await fire(head!, "dragover");
      assert.equal(foreign.defaultPrevented, false, "a chat of another project is not filed here");
      assert.equal(head?.getAttribute("data-session-drop-over"), null);
      endDragSessionFile();

      // Dropping a chat on the folder it already sits in files nothing again.
      data.clear();
      await fire(rowOf(view.container, "Filed chat").querySelector<HTMLElement>(".session-btn")!, "dragstart");
      await fire(head!, "drop");
      assert.equal(drops.length, 1);
    } finally {
      await view.unmount();
      setContainerOpen("p1", "f1", false);
      if (hadGlobal) Object.defineProperty(globalThis, "matchMedia", { configurable: true, writable: true, value: previousGlobal });
      else delete (globalThis as { matchMedia?: unknown }).matchMedia;
    }
  });
});

test("the row menu gathers every move under one Move to list", async () => {
  const { registerSlot } = await import("../src/slots.ts");
  const off = registerSlot(
    "sidebar.session.move",
    "test.move-folder",
    ({ sessionId }) => createElement("button", { role: "menuitem", type: "button", className: "ui-menu-item" }, `Folder of ${String(sessionId)}`),
    10,
  );
  const view = await mountList();
  try {
    await act(async () => {
      rowOf(view.container, "Idle session").dispatchEvent(new MouseEventCtor("contextmenu", { bubbles: true, cancelable: true }));
    });
    const top = menuItems().map((item) => item.textContent?.trim() ?? "");
    assert.ok(top.includes("Move to"), `one Move to row (got: ${top.join(", ")})`);
    assert.ok(!top.some((label) => label.startsWith("Folder of")), "destinations wait inside the list");
    assert.equal(openMenu()?.classList.contains("ui-menu--flat"), true, "the chat menu is one list");
    assert.equal(openMenu()?.querySelectorAll(":scope > .ui-separator").length, 0, "no rules between its rows");
    const move = menuItems().find((item) => item.textContent?.trim() === "Move to")!;
    assert.equal(move.getAttribute("aria-haspopup"), "menu");
    await act(async () => { move.click(); });
    const side = document.body.querySelectorAll<HTMLElement>('[role="menu"]')[1]!;
    assert.equal(side.getAttribute("aria-label"), "Move to", "the list opens beside the menu");
    const inside = [...side.querySelectorAll('[role^="menuitem"]')].map((item) => item.textContent?.trim() ?? "");
    assert.ok(inside.includes("Folder of s-idle"), `the package row is in the list (got: ${inside.join(", ")})`);
    assert.ok(menuItems().some((item) => item.textContent?.trim() === "Rename"), "the rest of the menu stays");
    assert.equal(side.querySelectorAll(":scope > .ui-separator").length, 0, "no rules in the list either");
  } finally {
    off();
    await view.unmount();
  }
});
