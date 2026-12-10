import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement, Fragment, type ReactNode } from "react";
import { Window } from "happy-dom";
import { validLogSource, validUnit } from "../src/policy.ts";
import { isLogSource, isServiceUnit } from "../widgets/model.ts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const GiB = 1024 ** 3;
const local = { projectId: "p1", name: "Polyth", kind: "local", machineId: "local", supported: true, fileTailsAvailable: true, hostLogsAvailable: true, canEditPolicy: true, processesAvailable: true };
const other = { ...local, projectId: "p3", name: "Site" };
const ssh = { ...local, projectId: "p2", name: "hunter", kind: "ssh", machineId: "ssh-1" };
const policy = (metrics = true) => ({ revision: 1, agentAccess: { metrics, services: true, logs: true, processes: false }, serviceUnits: [], logPaths: ["journal"], memoryWarningPercent: 85, loadWarningRatio: 1, diskWarningPercent: 90 });
const metrics = { hostname: "watcher", platform: "linux", cpuCount: 4, load: [6.11, 7.82, 7.24], memoryTotal: 23.4 * GiB, memoryAvailable: 13.7 * GiB, uptimeSeconds: 9 * 86400,
  disks: [{ mount: "/", size: 45 * GiB, used: 41 * GiB, available: 4.3 * GiB }], pressure: { cpu: 59.33, io: 0.99, memory: 0.04 } };
const snapshot = (warnings: string[]) => ({ host: local, sampledAt: Date.now(), warnings, services: [], servicesAvailable: true, metrics });

interface Answers { policy?: unknown; snapshot?: unknown; incident?: unknown; hosts?: unknown[]; asks?: string[]; logs?: string; puts?: unknown[]; agent?: unknown; agentPosts?: unknown[] }

// The view's transport keeps the fetch it finds when it loads, so one stub
// answers from whichever test is running.
let current: Answers = {};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const answers = current;
  const url = new URL(String(input), "http://monitoring.test");
  const path = url.pathname;
  if (path.endsWith("/policy") && init?.method === "PUT") {
    const body = JSON.parse(String(init.body)) as { expectedRevision: number; policy: object };
    answers.puts?.push(body);
    return Response.json({ ...body.policy, revision: body.expectedRevision + 1 });
  }
  if (path.endsWith("/agent")) {
    if (init?.method === "POST") { answers.agentPosts?.push({ projectId: url.searchParams.get("projectId"), body: JSON.parse(String(init.body)) }); return Response.json({ state: "active", agentId: "a1", name: "Monitoring", projectId: "p1", projectName: "Polyth", machines: [{ projectId: "p1", name: "Polyth" }] }); }
    return Response.json(answers.agent ?? { state: "unavailable" });
  }
  if (path.endsWith("/ask")) { answers.asks?.push(String(init?.method)); return Response.json({ sessionId: "chat-1", openedAt: 1 }); }
  if (path.endsWith("/snapshot") && answers.snapshot === "fail") return Response.json({ error: "unavailable", message: "Host probe failed" }, { status: 503 });
  const body = path.endsWith("/hosts") ? { items: answers.hosts ?? [local] }
    : path.endsWith("/policy") ? answers.policy ?? policy()
      : path.endsWith("/snapshot") ? answers.snapshot ?? snapshot([])
        : path.endsWith("/incident") ? { incident: answers.incident ?? null }
          : path.endsWith("/history") ? { range: "1h", stepMs: 60_000, points: [] }
            : path.endsWith("/processes") ? { sampledAt: 1, groups: [{ name: "Node", count: 3, cpus: 1.5, memory: GiB }] }
              : path.endsWith("/logs") ? { source: "journal", sampledAt: 1, content: answers.logs ?? "", truncated: false }
                : { items: [] };
  return Response.json(body);
}) as typeof fetch;

async function mount(t: test.TestContext, answers: Answers, locale = "en", presentation: "surface" | "settings" = "surface") {
  const window = new Window({ url: "http://monitoring.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "MutationObserver", "getComputedStyle", "localStorage"] as const;
  const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  keys.forEach((key) => Object.defineProperty(globalThis, key, { value: key === "window" ? window : (window as never)[key], configurable: true }));
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });
  current = answers;
  const opened: string[] = []; const settings: string[] = []; const pages: unknown[][] = [];
  const Button = ({ children, onClick, variant, disabled, busy, iconStart: _icon, ...rest }: Record<string, unknown>) => createElement("button", { ...rest, "data-variant": variant ?? "quiet", disabled: disabled || busy, onClick }, children as ReactNode);
  const Tabs = ({ tabs, value, onChange, idBase }: { tabs: Array<{ id: string; label: string }>; value: string; onChange: (id: string) => void; idBase?: string }) =>
    createElement("div", { role: "tablist" }, tabs.map((tab) => createElement("button", { key: tab.id, role: "tab", id: idBase ? `${idBase}-tab-${tab.id}` : undefined, "aria-selected": tab.id === value, onClick: () => onChange(tab.id) }, tab.label)));
  const Menu = ({ entries, children }: { entries: Array<{ id: string; label: string; onSelect: () => void }>; children: (trigger: object) => ReactNode }) =>
    createElement(Fragment, null, children({ "data-menu": "" }), createElement("ul", null, entries.map((entry) => createElement("li", { key: entry.id }, createElement("button", { "data-entry": entry.id, onClick: entry.onSelect }, entry.label)))));
  const Select = ({ value, options, onChange, label }: { value: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void; label?: string }) =>
    createElement("select", { value, "aria-label": label, onChange: (event: { target: { value: string } }) => onChange(event.target.value) }, options.map((option) => createElement("option", { key: option.value, value: option.value }, option.label)));
  const TextInput = ({ uiSize: _size, ...rest }: Record<string, unknown>) => createElement("input", rest);
  const EmptyState = ({ title }: { title: string }) => createElement("p", null, title);
  const storeSnapshot = { activeProjectId: (answers.hosts?.[0] as { projectId?: string } | undefined)?.projectId ?? "p1" };
  const host = {
    store: { subscribe: () => () => {}, getSnapshot: () => storeSnapshot },
    ui: { locale: { get: () => locale }, icons: { chevronDown: () => null, chevronRight: () => null }, components: { Button, Tabs, Menu, Select, TextInput, EmptyState, Textarea: () => null } },
    errors: { friendly: (action: string) => action },
    conversation: { openSession: async (id: string) => { opened.push(id); } },
    navigation: { openPage: (...args: unknown[]) => { pages.push(args); }, openSettingsPage: (page: string) => { settings.push(page); } },
  };
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");
  const { MonitoringView } = await import("../widgets/MonitoringView.tsx");
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container as unknown as HTMLElement);
  const settle = async () => { for (let i = 0; i < 8; i += 1) await act(async () => { await new Promise((done) => setImmediate(done)); }); };
  await act(async () => { root.render(createElement(MonitoringView as never, { host, active: true, presentation } as never)); });
  await settle();
  const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");
  t.after(async () => {
    await act(async () => { root.unmount(); });
    resetSettingsAutosaveForTest();
    await window.happyDOM.close();
    keys.forEach((key, index) => { if (previous[index]) Object.defineProperty(globalThis, key, previous[index]!); else Reflect.deleteProperty(globalThis, key); });
  });
  const buttons = () => [...container.querySelectorAll("button")];
  const click = async (name: string) => { const target = buttons().find((item) => item.textContent === name); assert.ok(target, `no button named ${name}`); await act(async () => { (target as unknown as HTMLElement).click(); }); await settle(); };
  return { text: () => container.textContent ?? "", container, buttons, click, settle, opened, settings, pages };
}

test("a warning leads with what is wrong, in numbers, with one primary action", async (t) => {
  const asks: string[] = [];
  const view = await mount(t, { snapshot: snapshot(["load", "disk"]), asks });
  assert.match(view.text(), /2 things need a look/);
  assert.match(view.text(), /Disk is 91% full, 4\.3 GiB left\./);
  assert.match(view.text(), /Load is over its limit\. It is easing\./);
  assert.match(view.text(), /1\.96×/);
  const primary = view.buttons().filter((item) => item.getAttribute("data-variant") === "primary");
  assert.deepEqual(primary.map((item) => item.textContent), ["Ask an agent to look"], "accent goes to the action, not to a tab");
  await view.click("Ask an agent to look");
  assert.deepEqual(asks, ["POST"]);
  assert.deepEqual(view.opened, [], "starting a chat stays in Monitoring; the card follows it");
});

test("the numbers are live by default: no checkbox, Refresh or Rules tab to find", async (t) => {
  const view = await mount(t, { snapshot: snapshot([]) });
  assert.match(view.text(), /All good/);
  assert.match(view.text(), /Live/);
  assert.equal(view.container.querySelector("input[type=checkbox]"), null);
  assert.equal(view.buttons().some((item) => item.textContent === "Refresh"), false);
  assert.deepEqual([...view.container.querySelectorAll("[role=tablist]")][0]!.textContent, "OverviewLogs");
  assert.equal(view.buttons().some((item) => item.getAttribute("data-variant") === "primary"), false, "nothing to do, nothing loud");
  await view.click("What agents can readMetrics, Services, Logs");
  assert.deepEqual(view.settings, ["monitoring"]);
});

const incidentAgent = (over: Record<string, unknown> = {}) => ({
  sessionId: "chat-9", projectId: "p1", projectName: "Polyth", status: "idle", startedAt: Date.now() - 3_600_000,
  told: { at: Date.now() - 3_600_000, keys: ["load"] }, ...over,
});

test("an idle incident chat shows its answer, only what is new, and sends that instead of navigating", async (t) => {
  const asks: string[] = [];
  const incident = { sessionId: "chat-9", openedAt: Date.now() - 3_600_000, problems: [{ key: "load", kind: "load", since: Date.now() - 3_600_000 }],
    agent: incidentAgent({ reply: { at: Date.now() - 600_000, text: "Load is from the nightly backup." } }) };
  const view = await mount(t, { snapshot: snapshot(["load", "disk"]), incident, asks });
  assert.match(view.text(), /The agent answered about load/);
  assert.match(view.text(), /Load is from the nightly backup\./);
  assert.match(view.text(), /New since then:/);
  assert.match(view.text(), /disk \/ — 91%/);
  assert.equal(view.buttons().some((item) => item.textContent === "Ask an agent to look"), false);
  await view.click("Send to the agent");
  assert.deepEqual(asks, ["POST"]);
  assert.deepEqual(view.opened, [], "sending to the chat stays in Monitoring");
});

test("an incident from before stage 1 does not claim what the chat was told", async (t) => {
  const incident = { sessionId: "chat-9", openedAt: Date.now() - 3_600_000, agent: incidentAgent({ told: { at: 0, keys: [] as string[] } }) };
  const view = await mount(t, { snapshot: snapshot(["disk"]), incident });
  assert.match(view.text(), /The agent answered/);
  assert.doesNotMatch(view.text(), /The agent answered about/);
  assert.match(view.text(), /New since then:/);
});

test("opening the incident chat asks Polyth for the agent's own session", async (t) => {
  const incident = { sessionId: "chat-9", openedAt: Date.now() - 3_600_000, agent: incidentAgent({ reply: { at: Date.now() - 600_000, text: "All healthy." } }) };
  const view = await mount(t, { snapshot: snapshot(["load"]), incident });
  assert.equal(view.buttons().some((item) => item.textContent === "Send to the agent"), false, "nothing new to send");
  await view.click("Open the chat");
  assert.deepEqual(view.opened, ["chat-9"]);
});

test("a running agent says it is working and offers no send action", async (t) => {
  const view = await mount(t, { snapshot: snapshot(["load"]), incident: { sessionId: "chat-9", openedAt: Date.now(), agent: incidentAgent({ status: "running" }) } });
  assert.match(view.text(), /The agent is checking/);
  assert.equal(view.buttons().some((item) => item.textContent === "Send to the agent"), false);
  await view.click("Open the chat");
  assert.deepEqual(view.opened, ["chat-9"]);
});

test("a waiting agent says the chat needs the person", async (t) => {
  const view = await mount(t, { snapshot: snapshot(["load"]),
    incident: { sessionId: "chat-9", openedAt: Date.now(), agent: incidentAgent({ status: "waiting", reply: { at: Date.now(), text: "May I restart nginx?" } }) } });
  assert.match(view.text(), /The agent is waiting for you/);
  assert.match(view.text(), /May I restart nginx\?/);
  await view.click("Open the chat");
  assert.deepEqual(view.opened, ["chat-9"]);
});

test("without an agent the card says so and whether one starts by itself", async (t) => {
  const view = await mount(t, { snapshot: snapshot(["load"]), incident: { openedAt: Date.now() - 600_000, rules: { agent: false } } });
  assert.match(view.text(), /No agent on it/);
  assert.match(view.text(), /auto-start is off/);
  assert.ok(view.buttons().some((item) => item.textContent === "Ask an agent to look"));
});

test("a problem open since yesterday says so instead of showing a bare clock time", async (t) => {
  const since = (() => { const date = new Date(); date.setDate(date.getDate() - 1); date.setHours(6, 34, 0, 0); return date.getTime(); })();
  const view = await mount(t, { snapshot: snapshot(["disk"]),
    incident: { openedAt: since, problems: [{ key: "disk:/", kind: "disk", subject: "/", since }] } });
  assert.match(view.text(), /Over the limit since yesterday at/);
});

test("without agent access an administrator is pointed at the permission", async (t) => {
  const view = await mount(t, { snapshot: snapshot(["load"]), policy: policy(false) });
  assert.equal(view.buttons().some((item) => item.textContent === "Ask an agent to look"), false);
  await view.click("Let agents read this host");
  assert.deepEqual(view.settings, ["monitoring"]);
});

test("an unreachable host says so instead of showing nothing", async (t) => {
  const view = await mount(t, { snapshot: "fail" });
  assert.match(view.text(), /Can't reach Polyth/);
  assert.match(view.text(), /Host probe failed/);
  assert.match(view.text(), /Try again/);
  assert.match(view.text(), /Offline/);
});

test("the picker lists machines, and logs can show just the problems", async (t) => {
  const view = await mount(t, { hosts: [local, other, ssh], snapshot: snapshot([]), logs: "2026-11-04T21:00:07+0000 watcher kernel: oom-kill: task=chrome\n2026-11-04T21:00:08+0000 watcher cron[1]: finished\n" });
  assert.deepEqual([...view.container.querySelectorAll("[data-entry]")].map((item) => item.getAttribute("data-entry")), ["local", "ssh-1"], "two machines, not three projects");
  await view.click("Logs");
  assert.match(view.text(), /kernel: oom-kill/);
  assert.match(view.text(), /cron\[1\]: finished/);
  await view.click("Problems · 1");
  assert.match(view.text(), /kernel: oom-kill/);
  assert.doesNotMatch(view.text(), /cron\[1\]/);
  assert.doesNotMatch(view.text(), /2026-11-04T/, "the timestamp moved to its own column");
});

test("Ukrainian reads from the inline text, including the new phrases", async (t) => {
  const view = await mount(t, { snapshot: snapshot(["disk"]) }, "uk");
  assert.match(view.text(), /Диск майже заповнений/);
  assert.match(view.text(), /Огляд/);
});

test("the settings page offers the incident agent and autosaves the whole policy with its revision", async (t) => {
  const puts: unknown[] = [];
  const view = await mount(t, { puts }, "en", "settings");
  assert.ok(!view.buttons().some((item) => /save|discard/i.test(item.textContent ?? "")));
  assert.match(view.text(), /Open a chat for each incident/, "without the Agents package the rule opens a chat");
  const toggle = view.container.querySelector('[role="switch"][aria-label="Open a chat for each incident"]') as unknown as HTMLElement;
  assert.ok(toggle, "the incident switch exists");
  const { act } = await import("react");
  await act(async () => { toggle.click(); await new Promise((done) => setTimeout(done, 300)); });
  await view.settle();
  assert.equal(puts.length, 1);
  assert.equal((puts[0] as { locale: string }).locale, "en", "the save carries the page language");
  assert.deepEqual({ ...puts[0] as object, locale: undefined }, { expectedRevision: 1, locale: undefined, policy: { ...policy(), onIncident: { agent: true } } });
});

test("the editor refuses exactly what the server would refuse", () => {
  const values = ["journal", "kernel", "journal:nginx.service", "journal:nginx", "/var/log/syslog", "/etc/app.log", "/etc/passwd",
    "/proc/x.log", "/var/log/../x", "logs/app.log", ".env/app.log", "logs/app.txt", "a\\b.log", "", "x".repeat(241) + ".log", "nginx.service", "-x.service", "a b.service"];
  assert.deepEqual(values.map(isLogSource), values.map(validLogSource));
  assert.deepEqual(values.map(isServiceUnit), values.map(validUnit));
});

const agentOf = (state: string, extra: object = {}) => ({ state, agentId: "a1", name: "Monitoring", projectId: "p1", projectName: "Polyth", machines: [{ projectId: "p1", name: "Polyth" }, { projectId: "p3", name: "Site" }], ...extra });

test("no Monitoring agent yet: the rule hands incidents to it once one exists", async (t) => {
  const none = await mount(t, { agent: { state: "none" } }, "en", "settings");
  assert.match(none.text(), /No Monitoring agent yet/);
  assert.match(none.text(), /Hand incidents to the Monitoring agent/);
});

test("an active Monitoring agent shows where it lives and opens on the Agents page", async (t) => {
  const active = await mount(t, { agent: agentOf("active") }, "en", "settings");
  assert.match(active.text(), /Lives in Polyth\. Gets incidents from Polyth, Site\./);
  assert.match(active.text(), /set on the Agents page/);
  assert.doesNotMatch(active.text(), /Paused on the Agents page/);
  await active.click("Open agent");
  assert.deepEqual(active.pages, [["agents", "a1", { projectId: "p1" }]]);
});

test("a paused Monitoring agent says incidents are only recorded", async (t) => {
  const paused = await mount(t, { agent: agentOf("paused") }, "en", "settings");
  assert.match(paused.text(), /Paused on the Agents page: incidents are only recorded\./);
});

test("a removed Monitoring agent means incidents open chats", async (t) => {
  const removed = await mount(t, { agent: { state: "removed" } }, "en", "settings");
  assert.match(removed.text(), /The Monitoring agent was removed\. Incidents open chats instead\./);
  assert.match(removed.text(), /Open a chat for each incident/);
});

test("without the Agents package the page explains it", async (t) => {
  const off = await mount(t, { agent: { state: "unavailable" } }, "en", "settings");
  assert.match(off.text(), /The Agents package is off/);
});

test("creating the agent posts the selected project and language, and shows the new agent", async (t) => {
  const agentPosts: unknown[] = [];
  const view = await mount(t, { agent: { state: "none" }, agentPosts }, "en", "settings");
  await view.click("Create agent");
  assert.deepEqual(agentPosts, [{ projectId: "p1", body: { locale: "en" } }]);
  assert.match(view.text(), /Lives in Polyth/);
});

test("a machine the person cannot edit cannot create the agent", async (t) => {
  const view = await mount(t, { agent: { state: "none" }, hosts: [{ ...local, canEditPolicy: false }] }, "en", "settings");
  const button = view.buttons().find((item) => item.textContent === "Create agent");
  assert.ok(button?.disabled);
});

test("turning a signal off disables its limit and saves all four watch flags", async (t) => {
  const puts: unknown[] = [];
  const view = await mount(t, { puts }, "en", "settings");
  const off = view.container.querySelector('[role="switch"][aria-label="Watch memory"]') as unknown as HTMLElement | null;
  assert.ok(off, "the memory switch exists");
  const { act } = await import("react");
  await act(async () => { off.click(); await new Promise((done) => setTimeout(done, 300)); });
  await view.settle();
  const sent = puts[0] as { policy: { watch: object } };
  assert.deepEqual(sent.policy.watch, { memory: false, load: true, disk: true, service: true });
  const memory = view.container.querySelector('input[aria-label^="Memory in use"], input[aria-label*="Memory"]') as unknown as HTMLInputElement | null;
  if (memory) assert.ok(memory.disabled, "the limit is disabled while the signal is off");
});

test("the addresses editor adds, commits on blur, removes, and never sends network", async (t) => {
  const puts: Array<{ policy: { endpoints?: Array<Record<string, unknown>> } }> = [];
  const withNetwork = { ...policy(), endpoints: [{ id: "site", name: "Site", kind: "http", target: "https://a.example", enabled: true, network: "public" }] };
  const view = await mount(t, { puts, policy: withNetwork }, "en", "settings");
  assert.match(view.text(), /Addresses/);
  await view.click("Add address");
  const { act } = await import("react");
  const inputs = () => [...view.container.querySelectorAll("input")] as unknown as HTMLInputElement[];
  const name = inputs().find((input) => input.getAttribute("aria-label") === "Name" && input.value === "")!;
  const target = inputs().find((input) => input.getAttribute("aria-label") === "Address" && input.value === "")!;
  assert.ok(name && target);
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => { input.focus(); const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!; setter.call(input, value); input.dispatchEvent(new (input.ownerDocument.defaultView as never as { Event: typeof Event }).Event("input", { bubbles: true })); });
    await act(async () => { input.dispatchEvent(new (input.ownerDocument.defaultView as never as { FocusEvent: typeof FocusEvent }).FocusEvent("focusout", { bubbles: true })); await new Promise((done) => setTimeout(done, 300)); });
    await view.settle();
  };
  await type(name, "Db");
  await type(target, "db.example.com:5432");
  const last = puts.at(-1)!.policy.endpoints!;
  assert.equal(last.length, 2);
  assert.ok(last.every((check) => !("network" in check)), "the browser never sends network");
  assert.match(String(last[1]!.id), /^[a-z0-9-]{1,40}$/);
  assert.equal(last[1]!.name, "Db");
  assert.equal(last[1]!.target, "db.example.com:5432");
  const removes = view.buttons().filter((item) => item.textContent === "Remove");
  await act(async () => { (removes[0] as unknown as HTMLElement).click(); await new Promise((done) => setTimeout(done, 300)); });
  await view.settle();
  assert.equal(puts.at(-1)!.policy.endpoints!.length, 1);
});

test("the overview lists address checks, problems first", async (t) => {
  const endpoints = [
    { id: "a", name: "Docs", kind: "http", target: "https://docs.example", state: "up", latencyMs: 120 },
    { id: "b", name: "Shop", kind: "http", target: "https://shop.example", state: "down", reason: "status", status: 503 },
  ];
  const view = await mount(t, { snapshot: { ...snapshot(["endpoint"]), endpoints } });
  const text = view.text();
  assert.match(text, /Shop/);
  assert.match(text, /Down: /);
  assert.match(text, /Up · 120 ms/);
  assert.ok(text.indexOf("Shop") < text.indexOf("Docs"), "the problem comes first");
});

test("the overview shows no address rows when the snapshot has none", async (t) => {
  const plain = await mount(t, { snapshot: snapshot([]) });
  assert.doesNotMatch(plain.text(), /Up · /);
});

test("an incident handled by the Monitoring agent without a chat offers Open agent only", async (t) => {
  const agent = { ...incidentAgent({ status: "running", agentId: "a1", agentName: "Monitoring" }), sessionId: undefined };
  const view = await mount(t, { snapshot: snapshot(["load"]), incident: { openedAt: Date.now() - 600_000, agent } });
  assert.match(view.text(), /Monitoring/);
  assert.ok(view.buttons().some((item) => item.textContent === "Open agent"));
  assert.equal(view.buttons().some((item) => item.textContent === "Open chat"), false);
  await view.click("Open agent");
  assert.equal(view.pages[0]![0], "agents");
});
