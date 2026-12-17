// Mounted Browser start page: quiet by default, shelves open on a click.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  location: dom.location, HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node,
  Event: dom.Event, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: clearTimeout,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("@polyth/session/web-api");
const { default: BrowserStart, siteInitial } = await import("../widgets/BrowserStart.tsx");

type History = Awaited<ReturnType<typeof api.browserStart>>["history"];

const HISTORY: History = [
  { url: "https://example.com/docs/install", title: "Install guide", visitedAt: 3, visits: 2 },
  { url: "http://localhost:4400/", title: "", visitedAt: 2, visits: 1 },
  ...Array.from({ length: 7 }, (_, index) => ({ url: `https://site${index}.example/`, title: `Site ${index}`, visitedAt: 1, visits: 1 })),
];

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function mount(start: { history: History; localServers: boolean }) {
  const original = { ...api };
  const opened: string[] = [];
  const forgotten: Array<string | undefined> = [];
  let serverScans = 0;
  let history = start.history;
  api.browserStart = async () => ({ history, localServers: start.localServers });
  api.browserForgetHistory = async (url) => {
    forgotten.push(url);
    history = url === undefined ? [] : history.filter((entry) => entry.url !== url);
    return { history };
  };
  api.browserLocalServers = async () => {
    serverScans += 1;
    return {
      servers: [
        { port: 3000, url: "http://localhost:3000/", title: "Grafana" },
        { port: 9100, url: "http://localhost:9100/", title: "" },
      ],
    };
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(BrowserStart, { onOpen: (url: string) => opened.push(url) })); });
  await settle();
  const buttons = () => [...container.querySelectorAll("button")] as unknown as HTMLButtonElement[];
  const click = async (match: (button: HTMLButtonElement) => boolean) => {
    const button = buttons().find(match);
    assert.ok(button, `no such button in: ${container.innerHTML.slice(0, 400)}`);
    await act(async () => { button.click(); });
    await settle();
  };
  const byText = (text: string) => (button: HTMLButtonElement) => (button.textContent ?? "").trim() === text;
  return {
    container, opened, forgotten, click, byText,
    scans: () => serverScans,
    rows: () => [...container.querySelectorAll(".browser-start-open")].map((row) => (row.textContent ?? "").trim()),
    unmount: async () => { await act(async () => root.unmount()); container.remove(); Object.assign(api, original); },
  };
}

test("nothing is listed until the person asks, and the host is not scanned", async () => {
  const page = await mount({ history: HISTORY, localServers: true });
  try {
    assert.equal(page.container.querySelectorAll(".browser-start-open").length, 0);
    assert.equal(page.container.querySelectorAll(".browser-start-panel").length, 0);
    assert.deepEqual(
      [...page.container.querySelectorAll(".browser-start-toggle")].map((toggle) => `${(toggle.textContent ?? "").trim()}:${toggle.getAttribute("aria-expanded")}`),
      ["Recent:false", "Local servers:false"],
    );
    assert.equal(page.scans(), 0);
  } finally { await page.unmount(); }
});

test("a first-time start page offers no empty shelves", async () => {
  const page = await mount({ history: [], localServers: false });
  try {
    assert.equal(page.container.querySelectorAll(".browser-start-toggle").length, 0);
    assert.equal(page.container.querySelectorAll(".empty-state").length, 1);
  } finally { await page.unmount(); }
});

test("Recent opens a short list; a row opens its address; rows can be forgotten", async () => {
  const page = await mount({ history: HISTORY, localServers: true });
  try {
    await page.click(page.byText("Recent"));
    assert.equal(page.rows().length, 6, "six rows before Show more");
    assert.equal(page.rows()[0], "IInstall guideexample.com/docs/install");
    assert.equal(page.rows()[1], "Llocalhost:4400", "an untitled page is named by its address, once");

    await page.click(page.byText("Show 3 more"));
    assert.equal(page.rows().length, 9);

    await page.click((button) => button.classList.contains("browser-start-open") && (button.textContent ?? "").includes("Install guide"));
    assert.deepEqual(page.opened, ["https://example.com/docs/install"]);

    await page.click((button) => button.getAttribute("aria-label") === "Remove Install guide from history");
    assert.deepEqual(page.forgotten, ["https://example.com/docs/install"]);
    assert.equal(page.rows().some((row) => row.includes("Install guide")), false);

    await page.click(page.byText("Clear history"));
    assert.deepEqual(page.forgotten, ["https://example.com/docs/install", undefined]);
    assert.equal(page.container.querySelectorAll(".browser-start-panel").length, 0, "an emptied history closes its shelf");
    assert.deepEqual(
      [...page.container.querySelectorAll(".browser-start-toggle")].map((toggle) => (toggle.textContent ?? "").trim()),
      ["Local servers"],
    );
  } finally { await page.unmount(); }
});

test("Local servers scans on open, shows one shelf at a time and opens a server here", async () => {
  const page = await mount({ history: HISTORY, localServers: true });
  try {
    await page.click(page.byText("Recent"));
    await page.click(page.byText("Local servers"));
    assert.equal(page.scans(), 1);
    assert.deepEqual(page.rows(), ["Grafanalocalhost:3000", "localhost:9100"]);
    assert.equal(page.container.querySelectorAll(".browser-start-panel").length, 1);

    await page.click((button) => button.classList.contains("browser-start-open") && (button.textContent ?? "").includes("Grafana"));
    assert.deepEqual(page.opened, ["http://localhost:3000/"]);

    await page.click((button) => button.getAttribute("aria-label") === "Check again");
    assert.equal(page.scans(), 2);

    await page.click(page.byText("Local servers"));
    assert.equal(page.container.querySelectorAll(".browser-start-panel").length, 0, "a second click closes the shelf");
  } finally { await page.unmount(); }
});

test("a site is marked by its first letter", () => {
  assert.equal(siteInitial("  grafana", "http://localhost:3000/"), "G");
  assert.equal(siteInitial("", "https://www.example.com/"), "E");
  assert.equal(siteInitial("— 123", "https://x.example/"), "1");
  assert.equal(siteInitial("", "nonsense"), "·");
});
