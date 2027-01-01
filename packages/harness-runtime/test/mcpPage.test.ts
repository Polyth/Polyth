import assert from "node:assert/strict";
import { register } from "node:module";
import test, { afterEach, beforeEach } from "node:test";
import { Window } from "happy-dom";
import type { HarnessCapabilityStatusDto } from "@polyth/contracts";
import type { McpInspectionDto, McpInstallationDto, McpSignInFlowDto, McpSignInStartDto } from "@polyth/contracts/capability-installations";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  HTMLTextAreaElement: dom.HTMLTextAreaElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  },
  cancelAnimationFrame: () => {},
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---- the server ------------------------------------------------------------------

type RequestRecord = { method: string; path: string; body?: unknown; signal?: AbortSignal | null };
const requests: RequestRecord[] = [];
let servers: McpInstallationDto[] = [];
let personalServers: McpInstallationDto[] = [];
let capabilities: HarnessCapabilityStatusDto[] = [];
let probeResult: McpInspectionDto;
let signInStart: McpSignInStartDto;
let signInFlow: McpSignInFlowDto | undefined;
// Undefined answers 404, like a server from before MCP ownership.
let access: { canManageSpace: boolean; canManagePersonal: boolean } | undefined;
/** Answers a request instead of the service below. */
let respond: ((request: RequestRecord) => Promise<Response> | undefined) | undefined;

const answer = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status });
const all = (): McpInstallationDto[] => [...servers, ...personalServers];
const change = (id: string, patch: Partial<McpInstallationDto>): McpInstallationDto => {
  const apply = (row: McpInstallationDto) => row.id === id ? { ...row, ...patch } : row;
  servers = servers.map(apply);
  personalServers = personalServers.map(apply);
  return all().find((row) => row.id === id)!;
};

globalThis.fetch = (async (input, init) => {
  const url = new URL(String(input), "http://localhost:3000");
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
  const request = { method, path: `${url.pathname}${url.search}`, body, signal: init?.signal };
  requests.push(request);
  const instead = respond?.(request);
  if (instead) return instead;
  const project = url.searchParams.get("projectId") ?? undefined;
  const on = `${method} ${url.pathname}`;
  if (on === "GET /api/mcp/access" && access) return answer(access);
  if (on === "GET /api/harnesses/capabilities") return answer(capabilities);
  if (on === "GET /api/mcp/personal/servers") return answer(personalServers);
  if (on === "GET /api/mcp/servers") {
    // A project's own entry stands in for the shared one of the same name.
    const own = servers.filter((row) => project !== undefined && row.projectId === project);
    return answer([...own, ...servers.filter((row) => row.projectId === undefined && !own.some((mine) => mine.name === row.name))]);
  }
  if (on === "POST /api/mcp/personal/servers" || on === "POST /api/mcp/servers") {
    const personal = url.pathname.includes("/personal/");
    const created: McpInstallationDto = {
      id: "created", name: body!.name as string, transport: body!.transport as McpInstallationDto["transport"],
      enabled: true, status: "starting", revision: 1, scope: personal ? "person" : project ? "project" : "space", ...(project ? { projectId: project } : {}),
    };
    if (personal) personalServers = [...personalServers, created]; else servers = [...servers, created];
    return answer(created);
  }
  if (on === "POST /api/mcp/servers/import") return answer([]);
  const [, id, action] = /^\/api\/mcp\/(?:personal\/)?servers\/([^/]+)(?:\/([a-z]+))?$/.exec(url.pathname) ?? [];
  if (id && action === "override" && method === "POST") {
    const copy: McpInstallationDto = { ...all().find((row) => row.id === id)!, id: `${id}-copy`, enabled: body!.enabled as boolean, scope: "project", projectId: project! };
    servers = [...servers, copy];
    return answer(copy);
  }
  if (id && action === "probe" && method === "POST") {
    change(id, { inspection: probeResult, status: probeResult.ok ? "connected" : "error" });
    return answer(probeResult);
  }
  if (id && action === "authorize") return method === "POST" ? answer(signInStart) : answer(change(id, { signIn: undefined }));
  if (id && !action && method === "DELETE") { servers = servers.filter((row) => row.id !== id); return answer({ ok: true }); }
  if (id && !action && method === "PATCH") {
    const row = all().find((candidate) => candidate.id === id)!;
    if (body!.expectedRevision !== row.revision) return answer({ error: "conflict" }, 409);
    const { expectedRevision: _revision, secrets: _secrets, ...patch } = body!;
    return answer(change(id, { ...patch, revision: row.revision + 1 }));
  }
  if (url.pathname === "/api/mcp/sign-ins/flow-1") return signInFlow ? answer(signInFlow) : answer({ message: "not found" }, 404);
  return answer({ message: "not found" }, 404);
}) as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { beginProjectListRequest, publishProjectList, failProjectList, activateProject, enterSpace, getState } = await import("../../../apps/web/src/store.ts");
const { resolveAlert } = await import("../../../apps/web/src/alerts.ts");
const { SettingsTargetContext } = await import("../../../apps/web/src/components/settings/parts.tsx");
const { default: McpPage } = await import("../widgets/McpPage.tsx");
const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");

// ---- the page --------------------------------------------------------------------

const flush = async (rounds = 8) => {
  for (let index = 0; index < rounds; index++) await act(async () => { await Promise.resolve(); });
};
const pause = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

const server = (over: Partial<McpInstallationDto> = {}): McpInstallationDto => ({
  id: "srv-1", name: "docs", transport: { kind: "stdio", command: "npx", args: ["-y", "docs"], envKeys: ["TOKEN"] },
  enabled: true, status: "starting", revision: 1, scope: "project", projectId: "p1", ...over,
});
const shared = (over: Partial<McpInstallationDto> = {}): McpInstallationDto => {
  const { projectId: _project, ...rest } = server({ id: "space-1", name: "inherited", transport: { kind: "http", url: "https://space.test/mcp", headersSecretRefs: [] }, scope: "space", ...over });
  return rest;
};
const checked = (tools: McpInspectionDto["tools"] = []): McpInspectionDto => ({ ok: true, message: "ok", checkedAt: 1_700_000_000_000, tools });
const failed = (reason: McpInspectionDto["reason"]): McpInspectionDto => ({ ok: false, message: "raw", checkedAt: 1_700_000_000_000, tools: [], ...(reason ? { reason } : {}) });

beforeEach(() => {
  requests.length = 0;
  servers = [];
  personalServers = [];
  capabilities = [];
  probeResult = checked();
  signInStart = { state: "open", flowId: "flow-1", url: "https://service.test/authorize?x=1", service: "service.test" };
  signInFlow = { flowId: "flow-1", state: "waiting" };
  access = undefined;
  respond = undefined;
  publishProjectList(beginProjectListRequest(), [
    { id: "p1", name: "Alpha", path: "/alpha", createdAt: 1, spaceId: "space-1" },
    { id: "p2", name: "Beta", path: "/beta", createdAt: 2, spaceId: "space-1" },
    { id: "p3", name: "Other space", path: "/other", createdAt: 3, spaceId: "space-2" },
  ]);
  activateProject("p1");
});

let mounted: { container: HTMLElement; unmount(): Promise<void> } | undefined;
afterEach(async () => {
  await act(async () => { resolveAlert(false); });
  await mounted?.unmount();
  mounted = undefined;
});

const mount = async (host?: import("../widgets/McpPage.tsx").McpCatalogHost, itemId?: string): Promise<HTMLElement> => {
  await mounted?.unmount();
  resetSettingsAutosaveForTest();
  localStorage.clear();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const page = createElement(McpPage, host ? { host } : {});
  await act(async () => { root.render(itemId ? createElement(SettingsTargetContext.Provider, { value: { itemId } as never }, page) : page); });
  await flush();
  mounted = { container, unmount: async () => { await act(async () => { root.unmount(); }); container.remove(); } };
  return container;
};

const textOf = (root: ParentNode): string => (root as HTMLElement).textContent ?? "";
const button = (root: ParentNode, label: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll("button")].find((item) =>
    item.getAttribute("aria-label") === label || (item.querySelector(".ui-btn-label")?.textContent ?? item.textContent)?.trim() === label);
const click = async (root: ParentNode, label: string) => {
  const found = button(root, label);
  assert.ok(found, `missing button ${label} in: ${textOf(root)}`);
  assert.equal(found.disabled, false, `${label} is disabled`);
  await act(async () => { found.click(); });
  await flush();
};
const openServer = (root: ParentNode, name: string) => click(root, `Open ${name}`);
const back = (root: ParentNode) => click(root, "MCP");
const field = (root: ParentNode, label: string): HTMLInputElement => {
  const found = root.querySelector<HTMLInputElement>(`input[aria-label="${label}"], textarea[aria-label="${label}"]`);
  assert.ok(found, `missing field ${label}`);
  return found;
};
const typeInto = async (input: HTMLInputElement, value: string) => {
  const proto = input.tagName === "TEXTAREA" ? dom.HTMLTextAreaElement.prototype : dom.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
const row = (root: ParentNode, id: string): HTMLElement => {
  const found = root.querySelector<HTMLElement>(`[data-mcp-server="${id}"]`);
  assert.ok(found, `missing server ${id}`);
  return found;
};
const PICKER = '[aria-label="Project in this Space"]';
const pickProject = async (label: string) => {
  await act(async () => { document.querySelector<HTMLButtonElement>(PICKER)!.click(); });
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.includes(label));
  assert.ok(option, `missing project ${label}`);
  await act(async () => { option.click(); });
  await flush();
};
const pickScope = async (label: "This project" | "All projects" | "Only me") => {
  await click(document.querySelector(".pkg-mcp-scope")!, label);
  assert.equal(button(document.querySelector(".pkg-mcp-scope")!, label)?.getAttribute("aria-pressed"), "true");
};
const rowSwitch = (root: ParentNode, id: string): HTMLButtonElement => row(root, id).querySelector<HTMLButtonElement>('[role="switch"]')!;
const toggle = async (root: ParentNode, id: string) => {
  assert.equal(rowSwitch(root, id).disabled, false, `${id} switch is disabled`);
  await act(async () => { rowSwitch(root, id).click(); });
  // Past the autosave engine's coalescing pause, with its answer applied.
  await pause(250);
  await flush();
};
const sent = (method: string, part: string) => requests.filter((request) => request.method === method && request.path.includes(part));
const later = (status = 200) => {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve: async (value: unknown) => { resolve(answer(value, status)); await flush(); } };
};
const escape = async () => {
  await act(async () => { dom.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await flush();
};

// ---- which project, which Space ----------------------------------------------------

test("loading and failed project discovery never fall back to Space management", async () => {
  enterSpace("space-1", [], null);
  const ticket = beginProjectListRequest();
  const page = await mount();
  assert.match(textOf(page), /Loading projects/);
  assert.equal(button(page, "Add"), undefined);
  assert.equal(page.querySelector<HTMLButtonElement>(PICKER)!.disabled, true);
  await pickScope("All projects");
  assert.equal(requests.length, 0);
  await act(async () => { failProjectList(ticket, "project-discovery-failed"); });
  await flush();
  assert.match(textOf(page), /Projects could not be loaded/);
  assert.match(textOf(page), /project-discovery-failed/);
  assert.equal(button(page, "Add"), undefined);
  assert.equal(requests.length, 0);
});

test("MCP uses the searchable shared project picker without navigating the workspace", async () => {
  servers = [server(), server({ id: "beta", name: "beta-server", projectId: "p2" })];
  const page = await mount();
  await act(async () => { page.querySelector<HTMLButtonElement>(PICKER)!.click(); });
  const options = [...document.querySelectorAll('[role="option"]')];
  assert.equal(options.length, 2);
  assert.equal(options.some((option) => option.textContent?.includes("Other space")), false);
  const search = document.querySelector<HTMLInputElement>('[role="combobox"]');
  assert.ok(search, "project picker must have search");
  await typeInto(search, "/beta");
  const hits = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  assert.equal(hits.length, 1);
  await act(async () => { hits[0]!.click(); });
  await flush();
  assert.equal(getState().activeProjectId, "p1");
  assert.match(textOf(page.querySelector(PICKER)!), /Beta/);
  assert.ok(row(page, "beta"));
  assert.equal(page.querySelector('[data-mcp-server="srv-1"]'), null);
  assert.ok(requests.some((request) => request.path === "/api/mcp/servers?projectId=p2"));
});

test("switching Space never requests the previous Space's selected project", async () => {
  servers = [server(), server({ id: "foreign", name: "space-two-server", projectId: "p3" })];
  const page = await mount();
  await pickProject("Beta");
  const before = requests.length;
  await act(async () => { activateProject("p3"); });
  await flush();
  assert.equal(requests.slice(before).some((request) => /projectId=p[12]$/.test(request.path)), false);
  assert.ok(requests.slice(before).some((request) => request.path === "/api/mcp/servers?projectId=p3"));
  assert.match(textOf(page.querySelector(PICKER)!), /Other space/);
  await act(async () => { page.querySelector<HTMLButtonElement>(PICKER)!.click(); });
  const options = [...document.querySelectorAll('[role="option"]')];
  assert.equal(options.length, 1);
  assert.match(options[0]!.textContent ?? "", /Other space/);
});

test("a missing active Space never offers projects from ambiguous Spaces", async () => {
  activateProject(null);
  servers = [server()];
  const page = await mount();
  assert.equal(requests.some((request) => request.path.includes("projectId=")), false);
  assert.equal(button(page, "Add"), undefined);
  await act(async () => { page.querySelector<HTMLButtonElement>(PICKER)!.click(); });
  assert.equal(document.querySelectorAll('[role="option"]').length, 0);
});

test("a single Space can resolve project selection before workspace navigation", async () => {
  publishProjectList(beginProjectListRequest(), [{ id: "local", name: "", path: "/local project", createdAt: 1 }]);
  activateProject(null);
  const page = await mount();
  assert.ok(requests.some((request) => request.path === "/api/mcp/servers?projectId=local"));
  assert.match(textOf(page.querySelector(PICKER)!), /\/local project/);
  assert.ok(button(page, "Add"));
  assert.equal(getState().activeProjectId, null);
});

// ---- answers that come late --------------------------------------------------------

test("returning to a project cannot revive an earlier check or clear a newer busy state", async () => {
  servers = [server()];
  const old = later(), current = later();
  let probes = 0;
  respond = (request) => request.path.endsWith("/probe?projectId=p1") ? (++probes === 1 ? old.promise : current.promise) : undefined;
  const page = await mount();
  await click(row(page, "srv-1"), "Check");
  await pickProject("Beta");
  await pickProject("Alpha");
  await click(row(page, "srv-1"), "Check");
  const count = requests.length;
  await old.resolve(checked([{ name: "old-tool", inputSchema: {} }]));
  assert.equal(requests.length, count, "the retired check must not refresh the new selection");
  assert.match(textOf(row(page, "srv-1")), /Checking…/);
  assert.equal(button(row(page, "srv-1"), "Check"), undefined);
  assert.equal(rowSwitch(page, "srv-1").disabled, true);
  change("srv-1", { inspection: failed("unreachable"), status: "error" });
  await current.resolve(failed("unreachable"));
  assert.match(textOf(row(page, "srv-1")), /Cannot be reached/);
  assert.equal(button(row(page, "srv-1"), "Check")!.disabled, false);
  assert.equal(rowSwitch(page, "srv-1").disabled, false);
});

test("switching scope or project drops a check on its way and uses the right paths", async () => {
  servers = [server(), shared()];
  for (const leave of [() => pickScope("All projects"), () => pickProject("Beta")]) {
    const old = later();
    respond = (request) => request.path.endsWith("/srv-1/probe?projectId=p1") ? old.promise : undefined;
    const page = await mount();
    await click(row(page, "srv-1"), "Check");
    requests.length = 0;
    await leave();
    assert.equal(page.querySelector('[data-mcp-server="srv-1"]'), null);
    assert.ok(row(page, "space-1"));
    const count = requests.length;
    await old.resolve(checked([{ name: "late-tool", inputSchema: {} }]));
    assert.equal(requests.length, count);
    assert.doesNotMatch(textOf(page), /Tools: 1/);
    if (page.querySelector(PICKER)) continue;
    assert.ok(requests.some((request) => request.path === "/api/mcp/servers"));
    assert.ok(requests.some((request) => request.path === "/api/harnesses/capabilities"));
    await pickScope("This project");
    assert.match(textOf(page.querySelector(PICKER)!), /Alpha/);
  }
});

test("late list and harness responses are aborted and cannot replace the returned project's view", async () => {
  servers = [server({ name: "current-server" })];
  capabilities = [{ harnessId: "current-harness", desiredRevision: "1", records: [{
    capabilityId: "mcp.current", kind: "mcp-server", owner: "polyth", desiredRevision: "1", mode: "mcp", status: "pending",
  }] }];
  const oldList = later(), oldHarness = later();
  let lists = 0, harnesses = 0;
  respond = (request) => {
    if (request.path === "/api/mcp/servers?projectId=p1" && ++lists === 1) return oldList.promise;
    if (request.path === "/api/harnesses/capabilities?projectId=p1" && ++harnesses === 1) return oldHarness.promise;
    return undefined;
  };
  const page = await mount();
  // What the caller may manage is per Space; switching projects keeps it.
  const initial = requests.filter((request) => request.path !== "/api/mcp/access");
  await pickProject("Beta");
  assert.equal(initial.every((request) => request.signal?.aborted), true);
  await pickProject("Alpha");
  await oldList.resolve([server({ name: "obsolete-server" })]);
  await oldHarness.resolve([{ ...capabilities[0], harnessId: "obsolete-harness" }]);
  assert.match(textOf(page), /current-server/);
  await act(async () => { page.querySelector<HTMLButtonElement>(".settings-fold.is-section .settings-fold-toggle")!.click(); });
  // Provisioning rows show the harness display name ("current-harness" → "Current Harness").
  assert.match(textOf(page), /Current Harness/);
  assert.match(textOf(page), /not proof that a tool was invoked/);
  assert.doesNotMatch(textOf(page), /obsolete/i);
});

for (const status of [200, 503]) {
  test(`a superseded list response (${status}) cannot publish rows or errors in the same visit`, async () => {
    servers = [server(), server({ id: "second", name: "second" })];
    const page = await mount();
    const old = later(status);
    let lists = 0;
    respond = (request) => request.method === "GET" && request.path === "/api/mcp/servers?projectId=p1" && ++lists === 1 ? old.promise : undefined;
    await toggle(page, "srv-1");
    servers = servers.map((item) => ({ ...item, name: `fresh-${item.name}` }));
    await toggle(page, "second");
    assert.match(textOf(page), /fresh-docs/);
    await old.resolve(status === 200 ? [server({ name: "obsolete-request" })] : { message: "obsolete-request" });
    assert.match(textOf(page), /fresh-docs/);
    assert.doesNotMatch(textOf(page), /obsolete-request/);
  });
}

test("a server that is still being added cannot close a new form or replay after returning", async () => {
  const old = later();
  respond = (request) => request.method === "POST" && request.path === "/api/mcp/servers?projectId=p1" ? old.promise : undefined;
  const page = await mount();
  await click(page, "Add");
  await typeInto(field(page, "Server address"), "https://fixture.test/mcp");
  await click(page, "Add server");
  await back(page);
  await pickProject("Beta");
  await pickProject("Alpha");
  await click(page, "Add");
  await typeInto(field(page, "Server name"), "new-form");
  const count = requests.length;
  await old.resolve(server({ name: "first" }));
  assert.equal(requests.length, count);
  assert.equal(field(page, "Server name").value, "new-form");
  assert.equal(requests.filter((request) => request.method === "POST").length, 1);
});

test("an earlier remove confirmation cannot delete after leaving and returning", async () => {
  servers = [server()];
  const page = await mount();
  await openServer(page, "docs");
  await click(page, "Remove server");
  await back(page);
  await pickProject("Beta");
  await pickProject("Alpha");
  await act(async () => { resolveAlert(true); });
  await flush();
  assert.equal(sent("DELETE", "/").length, 0);
});

// ---- the list ----------------------------------------------------------------------

test("the list tells own from shared servers and never claims an unchecked one works", async () => {
  servers = [server(), shared()];
  const page = await mount();
  assert.match(textOf(page), /Only in Alpha.*docs.*Shared by all projects.*inherited/);
  assert.match(textOf(row(page, "srv-1")), /Not checked yet/);
  assert.equal(rowSwitch(page, "srv-1").getAttribute("aria-label"), "Disable docs");
  assert.equal(rowSwitch(page, "space-1").getAttribute("aria-label"), "Turn off inherited for this project");
  assert.equal(sent("POST", "/").length, 0, "looking at the page starts nothing");
});

test("harness setup waits in Advanced until a harness fails to take the servers", async () => {
  servers = [server()];
  const report = (status: "pending" | "failed"): HarnessCapabilityStatusDto[] => [{ harnessId: "codex", desiredRevision: "1", records: [{
    capabilityId: "mcp.docs", kind: "mcp-server", owner: "polyth", desiredRevision: "1", mode: "mcp", status,
  }] }];
  capabilities = report("pending");
  assert.equal((await mount()).querySelector('[data-settings-item="mcp.native"]'), null);
  capabilities = report("failed");
  assert.ok((await mount()).querySelector('[data-settings-item="mcp.native"]'), "a failure is never folded away");
});

test("a server's switch saves only itself against its revision, and a conflict re-reads and resends", async () => {
  servers = [server({ revision: 3 }), server({ id: "second", name: "second" })];
  const page = await mount();
  assert.equal(requests.filter((request) => request.path === "/api/mcp/servers?projectId=p1").length, 1, "binding the rows reads nothing of its own");
  // Something else moved this record on: the switch value itself is unchanged there.
  change("srv-1", { revision: 7 });
  await toggle(page, "srv-1");
  await pause(250);
  await flush();
  assert.deepEqual(requests.filter((request) => request.method === "PATCH").map((request) => [request.path, request.body]), [
    ["/api/mcp/servers/srv-1?projectId=p1", { enabled: false, expectedRevision: 3 }],
    ["/api/mcp/servers/srv-1?projectId=p1", { enabled: false, expectedRevision: 7 }],
  ]);
  assert.equal(rowSwitch(page, "srv-1").getAttribute("aria-checked"), "false");
  assert.equal(rowSwitch(page, "second").getAttribute("aria-checked"), "true");
  assert.equal(sent("POST", "/probe").length, 0, "a server that is off is not checked");
});

test("a refused switch goes back and says why under the server's name, not beside it", async () => {
  servers = [server()];
  respond = ({ method }) => method === "PATCH" ? answer({ error: "forbidden" }, 403) : undefined;
  const page = await mount();
  await toggle(page, "srv-1");
  await pause(50);
  const reason = row(page, "srv-1").querySelector('[role="alert"]');
  assert.ok(reason?.textContent, "the refusal is explained");
  assert.equal(reason.closest(".settings-list-trailing"), null);
  assert.equal(rowSwitch(page, "srv-1").getAttribute("aria-checked"), "true");
  await openServer(page, "docs");
  assert.equal(page.querySelector('[role="alert"]')?.textContent, reason.textContent, "the server's own page says it too");
});

test("a server that is turned on is checked at once", async () => {
  servers = [server({ enabled: false, status: "disabled" })];
  probeResult = checked([{ name: "search", inputSchema: {} }]);
  const page = await mount();
  await toggle(page, "srv-1");
  assert.equal(sent("POST", "/srv-1/probe").length, 1);
  assert.match(textOf(row(page, "srv-1")), /Tools: 1/);
});

test("turning a shared server off in a project makes the project's own entry", async () => {
  servers = [shared()];
  const page = await mount();
  assert.equal(rowSwitch(page, "space-1").getAttribute("aria-checked"), "true");
  await act(async () => { rowSwitch(page, "space-1").click(); });
  await flush();
  assert.deepEqual(sent("POST", "/override").map((request) => [request.path, request.body]), [["/api/mcp/servers/space-1/override?projectId=p1", { enabled: false }]]);
  assert.equal(rowSwitch(page, "space-1-copy").getAttribute("aria-checked"), "false");
  assert.equal(sent("PATCH", "/").length, 0, "the shared server itself stays as it is");
  assert.equal(sent("POST", "/probe").length, 0);
});

test("a project's own copy is marked, and changing a shared server edits a new copy", async () => {
  servers = [shared({ id: "space-docs", name: "docs" }), shared({ id: "space-search", name: "search" }), server()];
  const page = await mount();
  assert.match(textOf(row(page, "srv-1")), /Own copy/);
  assert.equal(page.querySelector('[data-mcp-server="space-docs"]'), null);
  assert.doesNotMatch(textOf(row(page, "space-search")), /Own copy/);
  await openServer(page, "search");
  assert.equal(button(page, "Edit"), undefined, "the shared server itself is not edited from a project");
  assert.equal(button(page, "Remove server"), undefined);
  await click(page, "Change for this project");
  assert.deepEqual(sent("POST", "/override")[0]?.body, { enabled: true });
  const form = page.querySelector<HTMLFormElement>('form[aria-label="Edit search"]');
  assert.ok(form, "the editor opens for the project's copy");
  assert.equal(field(form, "Server name").value, "search");
  await typeInto(field(form, "Server address"), "https://other.test/mcp");
  await click(form, "Save changes");
  assert.equal(sent("PATCH", "/")[0]?.path, "/api/mcp/servers/space-search-copy?projectId=p1");
});

// ---- one server ----------------------------------------------------------------------

test("opening a server asks for nothing, one press is one check, and its tools can be read", async () => {
  probeResult = { ...checked([
    { name: "search", description: "Find files", inputSchema: { type: "object", required: ["q"], properties: { q: { type: "string", description: "Words to find" } } } },
    { name: "ping", inputSchema: {} },
  ]), serverInfo: { name: "docs", version: "1" } };
  servers = [server()];
  const page = await mount();
  requests.length = 0;
  await openServer(page, "docs");
  assert.equal(requests.length, 0);
  assert.match(textOf(page), /starts the command and reads the list of tools without using them/);
  const check = button(page, "Check")!;
  await act(async () => { check.click(); check.click(); });
  await flush();
  assert.equal(sent("POST", "/probe").length, 1);
  await act(async () => { [...page.querySelectorAll<HTMLButtonElement>(".pkg-mcp-tools button")].find((item) => textOf(item).includes("search"))!.click(); });
  await flush();
  assert.match(textOf(page), /qstring · required/);
  assert.match(textOf(page), /Words to find/);
  await click(page.querySelector(".pkg-mcp-tools")!, "Full schema");
  assert.match(textOf(page), /"properties"/);
});

test("removing asks first and deletes one server", async () => {
  servers = [server({ inspection: failed("stopped"), status: "error" }), server({ id: "second", name: "second" })];
  const page = await mount();
  await openServer(page, "docs");
  await click(page, "Remove server");
  assert.equal(sent("DELETE", "/").length, 0);
  await act(async () => { resolveAlert(true); });
  await flush();
  assert.deepEqual(sent("DELETE", "/").map((request) => request.path), ["/api/mcp/servers/srv-1?projectId=p1"]);
  assert.equal(page.querySelector('[data-mcp-server="srv-1"]'), null);
  assert.ok(row(page, "second"));
});

test("Esc steps back to the list and the row that was open, and leaves a question over the page alone", async () => {
  servers = [server(), shared()];
  const page = await mount();
  await openServer(page, "inherited");
  assert.equal(document.activeElement, page.querySelector(".pkg-mcp-view"), "the keyboard goes on from the new view");
  await escape();
  assert.equal(document.activeElement?.getAttribute("aria-label"), "Open inherited");
  await openServer(page, "docs");
  await click(page, "Remove server");
  await escape();
  assert.ok(button(page, "Remove server"), "the page under the question stays");
  await act(async () => { resolveAlert(false); });
  await flush();
  await click(page, "Edit");
  await escape();
  assert.ok(button(page, "Remove server"), "from the form back to the server");
  await escape();
  assert.ok(button(page, "Add"));
});

// ---- adding ----------------------------------------------------------------------------

test("a command is added with its words kept and checked at once", async () => {
  const page = await mount();
  await click(page, "Add");
  await click(page, "Command");
  await typeInto(field(page, "Command"), 'npx -y @scope/server-files "path with spaces"');
  assert.equal(field(page, "Server name").value, "files", "the name suggests itself");
  await click(page, "Add server");
  assert.deepEqual(sent("POST", "/api/mcp/servers?")[0]?.body, {
    name: "files", transport: { kind: "stdio", command: "npx", args: ["-y", "@scope/server-files", "path with spaces"], envKeys: [] },
  });
  assert.equal(sent("POST", "/created/probe").length, 1);
  assert.equal(row(page, "created").className.includes("pkg-mcp-view"), true, "its own page opens");
});

test("a wrong command or address never leaves the form", async () => {
  servers = [server()];
  const page = await mount();
  await click(page, "Add");
  const tries: Array<[string, RegExp]> = [["ftp://x.test/mcp", /https:\/\/ or http/], ["not an address", /full web address/], ["https://user:pass@x.test/mcp", /password/]];
  await typeInto(field(page, "Server name"), "fine");
  for (const [address, problem] of tries) {
    await typeInto(field(page, "Server address"), address);
    await click(page, "Add server");
    assert.match(textOf(page.querySelector('[role="alert"]')!), problem);
  }
  await typeInto(field(page, "Server address"), "https://x.test/mcp");
  await typeInto(field(page, "Server name"), "docs");
  await click(page, "Add server");
  assert.match(textOf(page.querySelector('[role="alert"]')!), /already a server named “docs”/);
  assert.equal(sent("POST", "/").length, 0);
});

test("pasted JSON shows what it adds without its secrets, and goes in as one request", async () => {
  const page = await mount();
  await click(page, "Add");
  await click(page, "JSON");
  await typeInto(field(page, "MCP import JSON"), JSON.stringify({
    mcp_servers: { imported: { command: "npx", args: ["tool"], env: { TOKEN: "super-secret-value" } } },
  }));
  const preview = textOf(page.querySelector(".pkg-mcp-preview")!);
  assert.equal(preview.includes("super-secret-value"), false);
  assert.match(preview, /Secrets: TOKEN/);
  await click(page, "Import servers (1)");
  assert.deepEqual(sent("POST", "/import").map((request) => [request.path, request.body]), [["/api/mcp/servers/import?projectId=p1", {
    servers: [{ name: "imported", transport: { kind: "stdio", command: "npx", args: ["tool"], envKeys: ["TOKEN"] }, secrets: { TOKEN: "super-secret-value" } }],
  }]]);
});

test("a typed key is gone after Cancel, and never moves to another way to connect", async () => {
  const page = await mount();
  await click(page, "Add");
  await click(page, "Add an access key or header");
  await typeInto(field(page, "Secret value"), "typed-secret");
  assert.match(textOf(page), /Bearer and a space/);
  await click(page, "Command");
  assert.equal(page.querySelector('[aria-label="Secret value"]'), null, "a header is no variable");
  await click(page, "Cancel");
  await click(page, "Add");
  assert.equal(page.querySelector('[aria-label="Secret value"]'), null);
  assert.equal(page.innerHTML.includes("typed-secret"), false);
});

test("a server that wants a key opens its form with the field ready", async () => {
  servers = [server({ transport: { kind: "http", url: "https://key.test/mcp", headersSecretRefs: [] }, status: "error", inspection: failed("key") })];
  const page = await mount();
  await click(row(page, "srv-1"), "Add a key");
  assert.equal(field(page, "Header name").value, "Authorization");
  await typeInto(field(page, "Secret value"), "Bearer k");
  await click(page, "Save changes");
  assert.deepEqual(sent("PATCH", "/")[0]?.body, {
    name: "docs", transport: { kind: "http", url: "https://key.test/mcp", headersSecretRefs: ["Authorization"] }, secrets: { Authorization: "Bearer k" }, expectedRevision: 1,
  });
  assert.equal(sent("POST", "/srv-1/probe").length, 1, "a changed server is checked again");
});

test("an empty list leads to the form, and the chosen scope decides where a server goes", async () => {
  const page = await mount();
  assert.match(textOf(page), /No servers yet/);
  await click(page, "Add a server");
  assert.match(textOf(page), /Only in Alpha/);
  await click(page, "Cancel");
  await pickScope("All projects");
  await click(page, "Add a server");
  assert.match(textOf(page), /In every project of this Space/);
  await typeInto(field(page, "Server address"), "https://x.test/mcp");
  await click(page, "Add server");
  assert.equal(sent("POST", "/api/mcp/servers")[0]?.path, "/api/mcp/servers");
  assert.equal(requests.some((item) => item.path.includes("projectId=") && item.method !== "GET"), false);
});

test("a search result in Settings opens the form once", async () => {
  servers = [server()];
  const page = await mount(undefined, "mcp.import");
  assert.ok(field(page, "MCP import JSON"));
  await click(page, "Cancel");
  await pickScope("All projects");
  assert.equal(page.querySelector("form"), null);
});

test("the catalog is offered only while its window exists, and opens it in front of the person", async () => {
  const went: unknown[] = [];
  const host = (exists: boolean) => ({
    surfaces: { has: (surfaceId: string) => exists && surfaceId === "integration-catalog" },
    navigation: {
      setOverlay: (overlay: string | null) => { went.push(overlay); },
      openWorkspacePane: (surfaceId: string) => { went.push(surfaceId); return true; },
    },
  });
  // A disabled catalog, or a host that cannot say, leaves no dead control.
  for (const without of [host(false), { navigation: { openWorkspacePane: () => true } }]) {
    const page = await mount(without);
    await click(page, "Add");
    assert.ok(field(page, "Server address"));
    assert.equal(button(page, "Choose from the catalog"), undefined);
  }
  const page = await mount(host(true));
  await click(page, "Add");
  await click(page, "Choose from the catalog");
  assert.deepEqual(went, [null, "integration-catalog"], "Settings closes, then the workspace window opens: behind Settings nobody would see it");
  assert.equal(requests.some((request) => request.path.includes("integration-catalog")), false, "this package never calls the catalog's routes itself");
});

// ---- who may do what -------------------------------------------------------------------

test("a member sees Space servers read-only: no add, edit, switch, check or sign-in", async () => {
  access = { canManageSpace: false, canManagePersonal: true };
  servers = [shared({
    id: "space-docs", name: "docs", owner: "space", canManage: false, redacted: true, status: "error", inspection: failed("sign-in"),
    transport: { kind: "http", url: "https://docs.example/", headersSecretRefs: ["Authorization"] },
  })];
  const page = await mount();
  await pickScope("All projects");
  assert.ok(page.querySelector('[data-mcp-readonly="true"]'));
  assert.equal(button(page, "Add"), undefined);
  assert.equal(row(page, "space-docs").querySelector('[role="switch"]'), null);
  assert.equal(button(row(page, "space-docs"), "Sign in"), undefined);
  await openServer(page, "docs");
  for (const label of ["Sign in", "Check", "Check again", "Edit", "Remove server"]) assert.equal(button(page, label), undefined, label);
  assert.match(textOf(page), /docs\.example/);
  await back(page);
  await pickScope("Only me");
  assert.ok(button(page, "Add"), "members may keep their own servers");
});

test("personal servers live on their own routes, without JSON import", async () => {
  access = { canManageSpace: false, canManagePersonal: true };
  personalServers = [server({ id: "mine", name: "notes", scope: "person", projectId: undefined, owner: "person", canManage: true })];
  const page = await mount();
  await pickScope("Only me");
  assert.ok(sent("GET", "/api/mcp/personal/servers").length > 0);
  await openServer(page, "notes");
  assert.match(textOf(page), /Only for you, in your private chats/);
  assert.ok(button(page, "Edit"), "the owner manages their own server");
  await click(page, "Check");
  assert.equal(sent("POST", "/probe")[0]?.path, "/api/mcp/personal/servers/mine/probe");
  await back(page);
  await click(page, "Add");
  assert.equal(button(page, "JSON"), undefined);
  await typeInto(field(page, "Server address"), "https://cal.example/mcp");
  await click(page, "Add server");
  assert.deepEqual(requests.filter((request) => request.method === "POST").slice(1).map((request) => request.path), ["/api/mcp/personal/servers", "/api/mcp/personal/servers/created/probe"]);
});

// ---- signing in --------------------------------------------------------------------------

const online = (over: Partial<McpInstallationDto> = {}) => server({
  name: "cloud", transport: { kind: "http", url: "https://cloud.test/mcp", headersSecretRefs: [] }, status: "error", inspection: failed("sign-in"), ...over,
});
/** The browser tab the page opens: where it was sent, and whether it was closed. */
const browserTab = () => {
  const tab = { location: { href: "" }, opener: {} as unknown, closed: false, close() { tab.closed = true; } };
  const tabs: string[] = [];
  Object.assign(dom, { open: (address: string) => { tabs.push(address); return tab; } });
  return { tab, tabs };
};
/** The person comes back to Polyth: the page asks at once instead of waiting for its turn. */
const comeBack = async () => {
  await act(async () => { dom.dispatchEvent(new dom.Event("focus")); });
  await flush();
};

test("a sign-in opens in the click itself, is noticed when done, and ends with a check", async () => {
  servers = [online()];
  const { tab, tabs } = browserTab();
  const page = await mount();
  const start = later();
  respond = (request) => request.path.includes("/authorize") ? start.promise : undefined;
  await click(row(page, "srv-1"), "Sign in");
  assert.deepEqual(tabs, ["about:blank"], "a phone browser opens a tab only during the click");
  assert.deepEqual(sent("POST", "/authorize").map((request) => [request.path, request.body]), [["/api/mcp/servers/srv-1/authorize?projectId=p1", { locale: "en" }]]);
  await start.resolve(signInStart);
  assert.equal(tab.location.href, "https://service.test/authorize?x=1");
  assert.equal(tab.opener, null, "the service's page cannot reach back into Polyth");
  assert.match(textOf(page), /Finish in the browser.*service\.test/);
  await comeBack();
  assert.match(textOf(page), /Finish in the browser/);
  assert.equal(sent("POST", "/probe").length, 0);
  signInFlow = { flowId: "flow-1", state: "done" };
  change("srv-1", { signIn: { state: "active", signedInAt: 1 } });
  probeResult = checked([{ name: "whoami", inputSchema: {} }]);
  await comeBack();
  assert.equal(sent("POST", "/srv-1/probe").length, 1);
  assert.doesNotMatch(textOf(page), /Finish in the browser/);
  assert.match(textOf(page), /whoami/);
  assert.ok(button(page, "Sign out"));
});

test("an address pasted by hand finishes a sign-in the browser could not", async () => {
  servers = [online()];
  browserTab();
  const page = await mount();
  await click(row(page, "srv-1"), "Sign in");
  await click(page, "The browser shows an error at the end?");
  await typeInto(field(page, "Address of the last page"), "https://elsewhere.test/");
  respond = (request) => request.method === "POST" && request.path === "/api/mcp/sign-ins/flow-1" ? Promise.resolve(answer({ message: "Paste the whole address" }, 400)) : undefined;
  await click(page, "Finish");
  assert.match(textOf(page.querySelector('[role="alert"]')!), /Paste the whole address/);
  respond = undefined;
  await typeInto(field(page, "Address of the last page"), " http://127.0.0.1:4/callback?code=c&state=s ");
  signInFlow = { flowId: "flow-1", state: "done" };
  await click(page, "Finish");
  assert.deepEqual(sent("POST", "/sign-ins/").at(-1)?.body, { address: "http://127.0.0.1:4/callback?code=c&state=s" });
  assert.equal(sent("POST", "/srv-1/probe").length, 1);
});

test("a cancelled sign-in is dropped on the server too, and its late answer changes nothing", async () => {
  servers = [online()];
  const { tab } = browserTab();
  const page = await mount();
  await click(row(page, "srv-1"), "Sign in");
  const poll = later();
  respond = (request) => request.method === "GET" && request.path.includes("/sign-ins/") ? poll.promise : undefined;
  await comeBack();
  await click(page, "Cancel");
  assert.equal(sent("DELETE", "/api/mcp/sign-ins/flow-1").length, 1);
  await poll.resolve({ flowId: "flow-1", state: "done" });
  assert.equal(sent("POST", "/probe").length, 0);
  assert.ok(button(page, "Sign in"));
  // Cancelled before the service's address is known: the empty tab goes too.
  const start = later();
  respond = (request) => request.path.includes("/authorize") ? start.promise : undefined;
  tab.location.href = "";
  await click(page, "Sign in");
  await back(page);
  await pickProject("Beta");
  await start.resolve({ state: "client-needed", service: "service.test", redirectUri: "https://polyth.test/cb" });
  assert.equal(tab.closed, true);
});

test("a service that wants an app of one's own asks for its client ID", async () => {
  servers = [online()];
  const { tab } = browserTab();
  signInStart = { state: "client-needed", service: "service.test", redirectUri: "https://polyth.test/api/mcp/oauth/callback" };
  const page = await mount();
  await click(row(page, "srv-1"), "Sign in");
  assert.equal(tab.closed, true, "no empty tab stays behind");
  assert.match(textOf(page), /service\.test needs an app of your own/);
  assert.match(textOf(page), /https:\/\/polyth\.test\/api\/mcp\/oauth\/callback/);
  const [id, secret] = page.querySelectorAll<HTMLInputElement>(".pkg-mcp-notice form input");
  await typeInto(id!, " my-app ");
  await typeInto(secret!, "my-secret");
  signInStart = { state: "open", flowId: "flow-1", url: "https://service.test/authorize?x=2", service: "service.test" };
  await click(page, "Continue");
  assert.deepEqual(sent("POST", "/authorize").at(-1)?.body, { locale: "en", client: { id: "my-app", secret: "my-secret" } });
  assert.match(textOf(page), /Finish in the browser/);
});

test("a sign-in that ended without the person says so and can start again", async () => {
  servers = [online()];
  browserTab();
  const page = await mount();
  await click(row(page, "srv-1"), "Sign in");
  // Gone with a restart of the server.
  signInFlow = undefined;
  await comeBack();
  assert.match(textOf(page), /The sign-in did not finish.*took too long/);
  signInFlow = { flowId: "flow-1", state: "failed", message: "access_denied" };
  await click(page, "Try again");
  assert.equal(sent("POST", "/authorize").length, 2);
  await comeBack();
  assert.match(textOf(page), /access_denied/);
  await click(page, "Close");
  assert.ok(button(page, "Sign in"));
  assert.equal(sent("POST", "/probe").length, 0);
});

test("a sign-in finished after moving on checks nothing in the new place", async () => {
  servers = [online()];
  browserTab();
  const page = await mount();
  await click(row(page, "srv-1"), "Sign in");
  await back(page);
  await pickProject("Beta");
  signInFlow = { flowId: "flow-1", state: "done" };
  const count = requests.length;
  await comeBack();
  assert.deepEqual(requests.slice(count).map((request) => request.path), ["/api/mcp/sign-ins/flow-1"]);
});

test("signing out asks first, then shows what is left without the account", async () => {
  servers = [online({ status: "connected", inspection: checked(), signIn: { state: "active", signedInAt: 1_700_000_000_000 } })];
  const page = await mount();
  await openServer(page, "cloud");
  await click(page, "Sign out");
  assert.equal(sent("DELETE", "/").length, 0);
  probeResult = failed("sign-in");
  await act(async () => { resolveAlert(true); });
  await flush();
  assert.deepEqual(sent("DELETE", "/").map((request) => request.path), ["/api/mcp/servers/srv-1/authorize?projectId=p1"]);
  assert.match(textOf(page), /Needs a sign-in/);
});

test("a project's copy that uses the shared sign-in cannot sign it out", async () => {
  servers = [online({ status: "connected", inspection: checked(), signIn: { state: "active", signedInAt: 1, inherited: true } })];
  const page = await mount();
  await openServer(page, "cloud");
  assert.match(textOf(page), /Signed in for all projects/);
  assert.equal(button(page, "Sign out"), undefined);
});
