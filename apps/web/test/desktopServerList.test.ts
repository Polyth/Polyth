// The desktop app's server list and the switcher that says which Polyth the
// window shows. The bridge is faked: the main process's side is covered in
// apps/desktop/test, and the two meet in the live test recipe in docs/dev/desktop.md.
import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window({ url: "polyth-app://hub/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
for (const name of ["navigator", "localStorage", "sessionStorage", "location"] as const) {
  Object.defineProperty(globalThis, name, { value: dom[name], configurable: true });
}
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
});
Object.assign(globalThis, { matchMedia: (dom as unknown as { matchMedia: unknown }).matchMedia });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { register } = await import("node:module");
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { DesktopServerList, desktopLinkAdapter } = await import("../src/components/DesktopServerList.tsx");
const { default: DesktopServerSwitcher } = await import("../src/components/DesktopServerSwitcher.tsx");
const { localDesktopBridge, onRemoteDesktopSurface } = await import("../src/desktopBridge.ts");

type Call = { method: string; args: unknown[] };

function fakeServers(overrides: Partial<Record<string, (...args: unknown[]) => unknown>> = {}) {
  const calls: Call[] = [];
  const view = {
    active: { kind: "local" as const },
    runLocalServer: true,
    local: "running" as const,
    linkAvailable: true,
    addresses: [{ url: "https://polyth.example.com", lastUsedAt: 1 }],
  };
  const record = (method: string, fallback: (...args: unknown[]) => unknown) => async (...args: unknown[]) => {
    calls.push({ method, args });
    return (overrides[method] ?? fallback)(...args);
  };
  const servers = {
    menu: record("menu", () => undefined),
    list: record("list", () => undefined),
    resume: record("resume", () => undefined),
    state: record("state", () => view),
    open: record("open", () => ({ ok: true, result: undefined })),
    link: record("link", (method) => {
      if (method === "connections.list") return { ok: true, result: [] };
      return { ok: false, code: "unavailable" };
    }),
    forgetAddress: record("forgetAddress", () => view),
    setRunLocalServer: record("setRunLocalServer", () => view),
    join: record("join", () => undefined),
  };
  return { servers, calls };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

async function mount(servers: ReturnType<typeof fakeServers>["servers"], search = "") {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(DesktopServerList as never, { servers, query: new URLSearchParams(search) } as never));
  });
  await flush();
  return { host, unmount: () => act(async () => { root.unmount(); }) };
}

async function submitAdd(host: Element, value: string): Promise<void> {
  const input = host.querySelector("#desktop-servers-add-input") as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  await act(async () => {
    host.querySelector("form.desktop-servers-add")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
  });
  await flush();
}

test("the list offers this computer, saved addresses and a way to add one", async () => {
  const { servers } = fakeServers();
  const { host, unmount } = await mount(servers);
  const text = host.textContent ?? "";
  assert.match(text, /This computer/);
  assert.match(text, /Running here/);
  assert.match(text, /polyth\.example\.com/);
  assert.equal(host.querySelector("#desktop-servers-add-input") !== null, true);
  await unmount();
});

test("with a server of its own, adding an address joins it as a Space and never moves the window", async () => {
  const { servers, calls } = fakeServers();
  const { host, unmount } = await mount(servers);
  await submitAdd(host, "https://other.example.com");
  assert.deepEqual(calls.find((call) => call.method === "join")?.args, ["https://other.example.com"]);
  assert.equal(calls.some((call) => call.method === "open"), false);
  await submitAdd(host, "other.example.com");
  assert.deepEqual(calls.filter((call) => call.method === "join").at(-1)?.args, ["https://other.example.com"], "a bare host is read as https");
  await submitAdd(host, "polyth://pair?v=1&t=abc");
  assert.deepEqual(calls.filter((call) => call.method === "join").at(-1)?.args, ["polyth://pair?v=1&t=abc"]);
  assert.equal(calls.some((call) => call.method === "link" && call.args[0] === "pairing.begin"), false, "no window-mode pairing");
  await unmount();
});

test("a plain-http address cannot be joined: it opens in the window on purpose", async () => {
  const { servers, calls } = fakeServers();
  const { host, unmount } = await mount(servers);
  await submitAdd(host, "http://lan.example.com");
  assert.equal(calls.some((call) => call.method === "join"), false);
  assert.deepEqual(calls.find((call) => call.method === "open")?.args, [{ kind: "address", url: "http://lan.example.com" }]);
  await unmount();
});

test("a saved server offers Open in window in its menu; its row joins it as a Space", async () => {
  const { servers, calls } = fakeServers();
  const { host, unmount } = await mount(servers);
  const row = host.querySelector(".desktop-servers-row:nth-child(2) .desktop-servers-open") as HTMLButtonElement;
  assert.match(row.textContent ?? "", /polyth\.example\.com/);
  await act(async () => { row.click(); });
  assert.deepEqual(calls.find((call) => call.method === "join")?.args, ["https://polyth.example.com"]);
  assert.equal(calls.some((call) => call.method === "open"), false);
  await unmount();
});

test("a computer that only connects keeps the window flow: an address goes to the main process, which does the checking", async () => {
  const { servers, calls } = fakeServers({
    state: () => ({ active: { kind: "local" }, runLocalServer: false, local: "stopped", linkAvailable: true, addresses: [] }),
  });
  const { host, unmount } = await mount(servers);
  await submitAdd(host, "https://other.example.com");
  assert.deepEqual(calls.find((call) => call.method === "open")?.args, [{ kind: "address", url: "https://other.example.com" }]);
  assert.equal(calls.some((call) => call.method === "join"), false);
  await unmount();
});

test("a refused address stays on the list with its reason", async () => {
  const { servers } = fakeServers({
    open: () => ({ ok: false, code: "not-polyth" }),
    state: () => ({ active: { kind: "local" }, runLocalServer: false, local: "stopped", linkAvailable: true, addresses: [] }),
  });
  const { host, unmount } = await mount(servers);
  await submitAdd(host, "https://not-polyth.example.com");
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /isn't a Polyth server/);
  await unmount();
});

test("a build without the Link client refuses a pairing link instead of pretending", async () => {
  const { servers, calls } = fakeServers({
    state: () => ({ active: { kind: "local" }, runLocalServer: false, local: "running", linkAvailable: false, addresses: [] }),
  });
  const { host, unmount } = await mount(servers);
  await submitAdd(host, "polyth://pair?v=1&t=abc");
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /can't pair through Polyth Link/);
  assert.equal(calls.some((call) => call.method === "link" && call.args[0] === "pairing.begin"), false);
  await unmount();
});

test("an https invitation link pasted with its message pairs with the same canonical link", async () => {
  const { servers, calls } = fakeServers({
    state: () => ({ active: { kind: "local" }, runLocalServer: false, local: "stopped", linkAvailable: true, addresses: [] }),
    link: (method) => method === "pairing.parse"
      ? { ok: true, result: { hostLabel: "Team box", hostFingerprint: "ab12…cd34", expiresAt: "1" } }
      : method === "pairing.begin"
        ? { ok: true, result: { attemptId: "a1", state: "pending", safetyPhrase: ["amber", "river", "stone", "moss"] } }
        : { ok: false, code: "unavailable" },
  });
  const { host, unmount } = await mount(servers);
  await submitAdd(host, "You are invited. Join here: https://polyth.app/join#v=1&t=abc_DEF-123 It expires in 7 days.");
  const canonical = "polyth://pair?v=1&t=abc_DEF-123";
  const parse = calls.find((call) => call.method === "link" && call.args[0] === "pairing.parse");
  assert.deepEqual((parse?.args[1] as { ticket: string } | undefined)?.ticket, canonical);
  const begin = calls.find((call) => call.method === "link" && call.args[0] === "pairing.begin");
  assert.deepEqual((begin?.args[1] as { ticket: string } | undefined)?.ticket, canonical);
  await unmount();
});

test("nearby pairing is refused: the desktop app has no local discovery", async () => {
  const { servers } = fakeServers();
  await assert.rejects(desktopLinkAdapter(servers as never).beginNumericPairing({ code: "123456" } as never), { code: "unavailable" });
});

const withBridge = async (bridge: unknown, run: () => Promise<void>): Promise<void> => {
  (dom as unknown as { polythDesktop?: unknown }).polythDesktop = bridge;
  try {
    await run();
  } finally {
    delete (dom as unknown as { polythDesktop?: unknown }).polythDesktop;
  }
};

async function mountSwitcher() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(DesktopServerSwitcher)); });
  await flush();
  return { host, unmount: () => act(async () => { root.unmount(); }) };
}

test("the window says which server it shows when that server is elsewhere, and opens the native menu", async () => {
  const { servers, calls } = fakeServers();
  const getInfo = async () => ({ server: { kind: "link", label: "Studio Mac" } });
  await withBridge({ surface: "remote", servers, getInfo }, async () => {
    const { host, unmount } = await mountSwitcher();
    const chip = host.querySelector(".desktop-server-switcher") as HTMLButtonElement | null;
    assert.equal(chip !== null, true);
    assert.match(chip?.textContent ?? "", /Studio Mac/);
    assert.equal(chip?.getAttribute("aria-haspopup"), "menu");
    await act(async () => { chip?.click(); });
    assert.equal(calls.some((call) => call.method === "menu"), true);
    await unmount();
  });
});

test("this computer's own page and browsers show no switcher", async () => {
  const { servers } = fakeServers();
  await withBridge({ surface: "local", servers, getInfo: async () => ({ server: { kind: "local", label: "This computer" } }) }, async () => {
    const { host, unmount } = await mountSwitcher();
    assert.equal(host.querySelector(".desktop-server-switcher") === null, true);
    await unmount();
  });
  const { host, unmount } = await mountSwitcher();
  assert.equal(host.querySelector(".desktop-server-switcher") === null, true);
  await unmount();
});

test("this computer's authority is offered only on this computer's own page", async () => {
  const bridge = { surface: "local" };
  await withBridge(bridge, async () => {
    assert.equal(localDesktopBridge() === undefined, false);
    assert.equal(onRemoteDesktopSurface(), false);
  });
  await withBridge({ surface: "remote" }, async () => {
    assert.equal(localDesktopBridge() === undefined, true);
    assert.equal(onRemoteDesktopSurface(), true);
  });
  await withBridge({ surface: "hub" }, async () => {
    assert.equal(localDesktopBridge() === undefined, true);
  });
  // A shell older than client mode is always on this computer's server.
  await withBridge({}, async () => {
    assert.equal(localDesktopBridge() === undefined, false);
  });
  await withBridge({ surface: null }, async () => {
    assert.equal(localDesktopBridge() === undefined, true, "a page the main process does not know has no authority");
  });
});

const { default: DesktopServerMigrationNotice } = await import("../src/components/DesktopServerMigrationNotice.tsx");
const { openJoinFromMain } = await import("../src/desktop.tsx");
const { desktopJoinsServers } = await import("../src/nativeConnections.ts");
const { consumePendingSettingsNavigation } = await import("../src/store.ts");

function fakeMigration(entries: unknown[]) {
  const calls: Call[] = [];
  let left = entries;
  const servers = {
    migration: async () => left,
    resolveMigration: async (...args: unknown[]) => {
      calls.push({ method: "resolveMigration", args });
      left = left.filter((entry) => (entry as { key: string }).key !== args[0]);
      return left;
    },
    join: async (...args: unknown[]) => { calls.push({ method: "join", args }); },
  };
  return { servers, calls };
}

async function mountNotice() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(DesktopServerMigrationNotice)); });
  await flush();
  return { host, unmount: () => act(async () => { root.unmount(); }) };
}

const SAVED = [
  { key: "link:abc", kind: "link", label: "Studio Mac" },
  { key: "address:https://team.example.com", kind: "address", label: "team.example.com", url: "https://team.example.com" },
];

test("the migration notice lists saved servers, adds an address as a Space and leaves once every entry is handled", async () => {
  const { servers, calls } = fakeMigration(SAVED);
  await withBridge({ surface: "local", joinsServers: true, servers }, async () => {
    const { host, unmount } = await mountNotice();
    const text = host.textContent ?? "";
    assert.match(text, /Studio Mac/);
    assert.match(text, /team\.example\.com/);
    assert.match(text, /fresh pairing link/);
    const button = (name: RegExp) => [...host.querySelectorAll("button")].find((candidate) => name.test(candidate.textContent ?? "")) as HTMLButtonElement;
    await act(async () => { button(/Add as Space/).click(); });
    await flush();
    assert.deepEqual(calls.map((call) => [call.method, ...call.args]), [
      ["resolveMigration", "address:https://team.example.com", "added"],
      ["join", "https://team.example.com"],
    ], "the choice is saved before the dialog opens, prefilled with the origin");
    await act(async () => { button(/Pair again/).click(); });
    await flush();
    assert.deepEqual(calls.at(-1)?.args, [undefined], "a Link entry opens the dialog empty");
    assert.equal(host.querySelector(".desktop-migration"), null, "gone once nothing is left");
    await unmount();
  });
});

test("a saved server can stay Open in window or be removed, each recorded per entry", async () => {
  const { servers, calls } = fakeMigration(SAVED);
  await withBridge({ surface: "local", joinsServers: true, servers }, async () => {
    const { host, unmount } = await mountNotice();
    const buttons = (name: RegExp) => [...host.querySelectorAll("button")].filter((candidate) => name.test(candidate.textContent ?? "")) as HTMLButtonElement[];
    await act(async () => { buttons(/Open in window/)[0]!.click(); });
    await flush();
    await act(async () => { buttons(/Remove/)[0]!.click(); });
    await flush();
    assert.deepEqual(calls.map((call) => call.args), [["link:abc", "keep"], ["address:https://team.example.com", "remove"]]);
    assert.equal(host.querySelector(".desktop-migration"), null);
    await unmount();
  });
});

test("Later hides the notice for this launch only, and no other page shows it", async () => {
  const { servers } = fakeMigration(SAVED);
  await withBridge({ surface: "local", joinsServers: true, servers }, async () => {
    const { host, unmount } = await mountNotice();
    await act(async () => { (host.querySelector('button[aria-label="Later"]') as HTMLButtonElement).click(); });
    assert.equal(host.querySelector(".desktop-migration"), null);
    await unmount();
  });
  for (const bridge of [
    { surface: "remote", joinsServers: true, servers },
    { surface: "hub", joinsServers: true, servers },
    { surface: "local", joinsServers: false, servers },
  ]) {
    await withBridge(bridge, async () => {
      const { host, unmount } = await mountNotice();
      assert.equal(host.querySelector(".desktop-migration"), null, JSON.stringify({ surface: bridge.surface, joins: bridge.joinsServers }));
      await unmount();
    });
  }
});

test("a join request from the main process opens Settings → Spaces on the join dialog, prefilled once", async () => {
  consumePendingSettingsNavigation();
  const taken: unknown[] = [{ input: "https://team.example.com" }, {}, null];
  const api = { surface: "local", servers: { takeJoinRequest: async () => taken.shift() } };
  await openJoinFromMain(api as never);
  assert.deepEqual(consumePendingSettingsNavigation(), { pageId: "spaces", target: { sectionId: "join", input: "https://team.example.com" } });
  await openJoinFromMain(api as never);
  assert.deepEqual(consumePendingSettingsNavigation(), { pageId: "spaces", target: { sectionId: "join" } });
  await openJoinFromMain(api as never);
  assert.equal(consumePendingSettingsNavigation(), null, "nothing pending, nothing opens");
  await openJoinFromMain({ surface: "remote", servers: { takeJoinRequest: async () => ({}) } } as never);
  assert.equal(consumePendingSettingsNavigation(), null, "only this computer's page opens it");
});

test("a window on a server of its own joins others; a connect-only or foreign page does not", async () => {
  const join = async () => undefined;
  await withBridge({ surface: "local", joinsServers: true, servers: { join } }, async () => assert.equal(desktopJoinsServers(), true));
  await withBridge({ surface: "local", joinsServers: false, servers: { join } }, async () => assert.equal(desktopJoinsServers(), false));
  await withBridge({ surface: "remote", joinsServers: true, servers: { join } }, async () => assert.equal(desktopJoinsServers(), false));
  await withBridge({ surface: "local", joinsServers: true, servers: {} }, async () => assert.equal(desktopJoinsServers(), false));
});
