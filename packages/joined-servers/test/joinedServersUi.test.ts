import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  location: dom.location,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  getComputedStyle: (elt: Element) => (dom as unknown as { getComputedStyle(el: Element): CSSStyleDeclaration }).getComputedStyle(elt),
  WebSocket: class { addEventListener() {} removeEventListener() {} close() {} },
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const requests: Array<{ method: string; path: string; body: unknown }> = [];
let activeSpaceId = "s1";
let joined: { servers: Array<Record<string, unknown>>; spaces: Array<Record<string, unknown>> } = { servers: [], spaces: [] };
let beginFailure: { error: string; message: string } | null = null;
// An invitation: nobody is at the other end to compare words.
let invitation = false;
// Holds confirm open, as the other server's owner does until they approve.
let approval: Promise<void> | null = null;
// An HTTPS address: the person approves on the other server; confirm answers
// `authorization-pending` this many times before it succeeds.
let addressMode = false;
let pendingAnswers = 0;
const otherServer = { connectionId: "c1", label: "Team box", fingerprint: "ab12…cd34", online: true };
const otherSpace = {
  id: "rmt_0123456789abcdef01234567", name: "Design crew", role: "member", memberCount: 3,
  serverLabel: "Team box", connectionId: "c1", online: true,
};
const json = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init) => {
  const path = new URL(String(input), "http://127.0.0.1:4400").pathname;
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) as unknown : undefined;
  requests.push({ method, path, body });
  if (path === "/api/spaces") return json({ activeSpaceId });
  if (path === "/api/joined-servers") return json(joined);
  if (path === "/api/joined-servers/pair/parse") return json({ hostLabel: "Team box" });
  if (path === "/api/joined-servers/pair/begin") {
    if (beginFailure) return json(beginFailure, 410);
    if (addressMode) {
      return json({
        attemptId: "a1", transport: "address", step: "approve-elsewhere", expiresAt: Date.now() + 600_000,
        detail: { userCode: "ABCD-EFGH", verificationUrl: "https://team.example.com/?settings=command-line&code=ABCD-EFGH" },
      });
    }
    return json({
      attemptId: "a1",
      transport: "link",
      step: "confirm",
      detail: { words: "amber river lantern moss", fingerprint: "ab12cd34ef56", invitation: invitation ? "1" : "0" },
      expiresAt: Date.now() + 120_000,
    });
  }
  if (path === "/api/joined-servers/pair/confirm") {
    if (pendingAnswers > 0) {
      pendingAnswers -= 1;
      return json({ error: "authorization-pending", message: "Waiting for approval on the other server." }, 409);
    }
    await approval;
    joined = { servers: [otherServer], spaces: [otherSpace] };
    return json({ server: otherServer, spaces: [otherSpace] });
  }
  if (path === "/api/joined-servers/c1" && method === "PATCH") {
    return json({ server: { ...otherServer, label: (body as { label: string }).label } });
  }
  if (path === `/api/joined-servers/c1/spaces/${otherSpace.id}` && method === "PATCH") {
    const label = (body as { label: string }).label;
    const space = { ...otherSpace, displayName: label || "Team box", ...(label ? { label } : {}) };
    joined = { ...joined, spaces: [space] };
    return json({ space });
  }
  if (path === "/api/joined-servers/c1" && method === "DELETE") {
    joined = { servers: [], spaces: [] };
    activeSpaceId = "s1";
    return json({ ok: true });
  }
  return json({});
};

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

/** The other servers joined, and joining one: Settings → Spaces mounts it
 *  through `settings.spaces.sections`. */
async function mountJoinedServers(props: Record<string, unknown> = {}) {
  const { createApiTransport } = await import("@polyth/web-sdk");
  const { createTranslate } = await import("../widgets/i18n.ts");
  const { default: JoinedServers } = await import("../widgets/JoinedServers.tsx");
  const api = createApiTransport({ fetch: (url, init) => fetch(url, { credentials: "include", ...init }) });
  return mountComponent(JoinedServers as never, { api, t: createTranslate(), ...props });
}

async function mountComponent(Component: import("react").ComponentType<Record<string, unknown>>, props: Record<string, unknown>) {
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const flush = async () => { for (let i = 0; i < 12; i += 1) await act(async () => { await Promise.resolve(); }); };
  const render = async (next: Record<string, unknown>) => {
    await act(async () => { root.render(createElement(Component, next)); });
    await flush();
  };
  const buttons = () => [...document.querySelectorAll("button")] as unknown as HTMLButtonElement[];
  const button = (text: string) => buttons().find((el) => el.textContent?.trim() === text);
  const click = async (element: Element | null | undefined) => {
    assert.ok(element, "the control to click exists");
    await act(async () => { (element as HTMLElement).click(); });
    await flush();
  };
  const dialog = () => document.querySelector(".pkg-joined-servers-dialog");
  const unmount = async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  };
  await render(props);
  return { host, render, button, click, dialog, flush, unmount };
}

const joinedCalls = () => requests
  .filter((entry) => entry.method !== "GET" && entry.path.startsWith("/api/joined-servers"))
  .map((entry) => [entry.method, entry.path.slice("/api/joined-servers".length), entry.body]);

async function typeInto(input: Element | null, value: string) {
  const { act } = await import("react");
  assert.ok(input, "the field exists");
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as never);
  });
}

const TICKET = "polyth://pair?v=1&t=abc";

test("joining another server compares the safety words, then lists it with its Spaces", async () => {
  joined = { servers: [], spaces: [] };
  let approve!: () => void;
  approval = new Promise<void>((resolve) => { approve = resolve; });
  requests.length = 0;
  const page = await mountJoinedServers();
  assert.match(page.host.textContent ?? "", /Other Polyth servers/);
  assert.equal(page.button("Join")!.disabled, true, "nothing to join yet");

  await typeInto(page.host.querySelector("input[name='pairing-link']"), TICKET);
  await page.click(page.button("Join"));
  const text = () => page.dialog()?.textContent ?? "";
  assert.match(text(), /Join Team box/);
  assert.match(text(), /ab12cd34ef56/);
  assert.match(text(), /amber.*river.*lantern.*moss/);
  assert.match(text(), /shows these same words/);
  assert.deepEqual(joinedCalls(), [
    ["POST", "/pair/parse", { input: TICKET }],
    ["POST", "/pair/begin", { input: TICKET }],
  ], "nothing is confirmed before the person compares the words");

  await page.click(page.button("Words match"));
  assert.match(text(), /Waiting for the owner of Team box to approve/);
  assert.match(text(), /amber/, "the words stay up while the owner compares them");
  assert.ok(page.button("Cancel"));
  assert.deepEqual(joinedCalls().at(-1), ["POST", "/pair/confirm", { attemptId: "a1" }]);

  approve();
  await page.flush();
  assert.equal(page.dialog(), null);
  assert.match(page.host.textContent ?? "", /You joined Team box.*Space switcher/);
  assert.match(page.host.querySelector(".pkg-joined-servers-server")?.textContent ?? "", /Team box.*Design crew.*Online/);
  assert.equal((page.host.querySelector("input[name='pairing-link']") as HTMLInputElement).value, "");

  await page.click(page.button("Rename"));
  await typeInto(page.host.querySelector("input[name='server-label']"), "Studio");
  await page.click(page.button("Save"));
  assert.deepEqual(joinedCalls().at(-1), ["PATCH", "/c1", { label: "Studio" }]);
  assert.match(page.host.querySelector(".pkg-joined-servers-server")?.textContent ?? "", /Studio/);

  // One Space, no label of the person's own: the server's Rename already names it.
  assert.equal(page.host.querySelector("button[aria-label='Rename for me…']"), null, "a single unlabelled Space needs no control");
  assert.match(page.host.querySelector(".pkg-joined-servers-server")?.textContent ?? "", /Design crew/, "the line under the server is the other server's name for the Space");
  approval = null;
  joined = { servers: [], spaces: [] };
  await page.unmount();
});

test("joining by an https address shows the code, opens the other server and keeps waiting while it is pending", async () => {
  joined = { servers: [], spaces: [] };
  addressMode = true;
  pendingAnswers = 2;
  requests.length = 0;
  const opened: unknown[][] = [];
  (dom as unknown as { open: (...args: unknown[]) => void }).open = (...args) => { opened.push(args); };
  const page = await mountJoinedServers();
  assert.match(page.host.textContent ?? "", /Pairing link or server address/);
  await typeInto(page.host.querySelector("input[name='pairing-link']"), "https://team.example.com");
  await page.click(page.button("Join"));
  const text = () => page.dialog()?.textContent ?? "";
  assert.match(text(), /ABCD-EFGH/);
  assert.match(text(), /Waiting for you to approve it on Team box/);
  assert.equal(document.querySelector(".pkg-joined-servers-user-code")?.textContent, "ABCD-EFGH");
  await page.click(page.button("Open Team box"));
  assert.deepEqual(opened[0], ["https://team.example.com/?settings=command-line&code=ABCD-EFGH", "_blank", "noopener,noreferrer"]);
  // The pending answers are retried until the other server approves.
  const deadline = Date.now() + 5_000;
  while (page.dialog() && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 50)); await page.flush(); }
  assert.equal(page.dialog(), null);
  assert.equal(joinedCalls().filter((call) => call[1] === "/pair/confirm").length, 3);
  assert.match(page.host.textContent ?? "", /You joined Team box/);
  addressMode = false;
  joined = { servers: [], spaces: [] };
  await page.unmount();
});

test("a Space is renamed for the person only where it is needed", async () => {
  const second = { ...otherSpace, id: "rmt_89abcdef0123456789abcdef", name: "Research" };
  joined = { servers: [otherServer], spaces: [otherSpace, second] };
  let page = await mountJoinedServers();
  const control = () => page.host.querySelector("button[aria-label='Rename for me…']") as HTMLButtonElement | null;
  assert.equal(page.host.querySelectorAll("button[aria-label='Rename for me…']").length, 2, "two Spaces: one control each");
  await page.click(control());
  assert.match(page.host.textContent ?? "", /Leave empty to use the default name/);
  const field = () => page.host.querySelector("input[name='space-label']") as HTMLInputElement;
  assert.equal(field().value, "");
  assert.equal(field().placeholder, "Design crew", "empty means the other server's name");
  await typeInto(field(), "Crew");
  await page.click(page.button("Save"));
  assert.deepEqual(joinedCalls().at(-1), ["PATCH", `/c1/spaces/${otherSpace.id}`, { label: "Crew" }]);
  assert.match(page.host.querySelector(".pkg-joined-servers-server")?.textContent ?? "", /Crew · Design crew/, "the label first, the other server's name after");
  assert.equal(field() === null, true, "the form closes after saving");
  await page.unmount();

  // A single Space that carries a label keeps the control, so the label can be cleared.
  joined = { servers: [otherServer], spaces: [{ ...otherSpace, label: "Crew", displayName: "Crew" }] };
  page = await mountJoinedServers();
  assert.ok(control(), "a labelled single Space can be cleared");
  await page.click(control());
  assert.equal(field().value, "Crew");
  assert.equal(field().placeholder, "Team box", "a lone Space falls back to the server's label");
  await page.unmount();
  joined = { servers: [], spaces: [] };
});

test("an invitation link skips the words and asks for one confirmation", async () => {
  joined = { servers: [], spaces: [] };
  invitation = true;
  let approve!: () => void;
  approval = new Promise<void>((resolve) => { approve = resolve; });
  requests.length = 0;
  const page = await mountJoinedServers();
  const link = "https://polyth.app/join#v=1&t=abc";
  await typeInto(page.host.querySelector("input[name='pairing-link']"), link);
  await page.click(page.button("Join"));
  const text = () => page.dialog()?.textContent ?? "";
  assert.match(text(), /Join Team box/);
  assert.doesNotMatch(text(), /amber|shows these same words/);
  assert.deepEqual(joinedCalls(), [
    ["POST", "/pair/parse", { input: link }],
    ["POST", "/pair/begin", { input: link }],
  ]);
  assert.equal(page.button("Words match"), undefined);
  const confirm = [...page.dialog()!.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Join") as HTMLButtonElement;
  await page.click(confirm);
  assert.deepEqual(joinedCalls().at(-1), ["POST", "/pair/confirm", { attemptId: "a1" }]);
  approve();
  await page.flush();
  assert.match(page.host.textContent ?? "", /You joined Team box/);
  invitation = false;
  approval = null;
  joined = { servers: [], spaces: [] };
  await page.unmount();
});

test("a refused pairing link shows the server's message", async () => {
  joined = { servers: [], spaces: [] };
  beginFailure = { error: "pairing-expired", message: "That pairing link has expired." };
  requests.length = 0;
  const page = await mountJoinedServers();
  await typeInto(page.host.querySelector("input[name='pairing-link']"), TICKET);
  await page.click(page.button("Join"));
  assert.equal(page.dialog(), null);
  assert.match(page.host.textContent ?? "", /That pairing link has expired\./);
  // The page loaded; it is the join that failed.
  assert.equal(page.host.querySelector(".settings-error-title")?.textContent, "Couldn’t join that server");
  assert.equal(joinedCalls().some(([, path]) => path === "/pair/confirm"), false);
  beginFailure = null;
  await page.unmount();
});

test("cancelling a pairing, or leaving the page, drops the attempt", async () => {
  joined = { servers: [], spaces: [] };
  requests.length = 0;
  const page = await mountJoinedServers();
  await typeInto(page.host.querySelector("input[name='pairing-link']"), TICKET);
  await page.click(page.button("Join"));
  await page.click(page.button("Cancel"));
  assert.equal(page.dialog(), null);
  assert.deepEqual(joinedCalls().at(-1), ["POST", "/pair/cancel", { attemptId: "a1" }]);

  requests.length = 0;
  await page.click(page.button("Join"));
  await page.unmount();
  assert.deepEqual(joinedCalls().at(-1), ["POST", "/pair/cancel", { attemptId: "a1" }]);
});

test("leaving a server asks first, then removes it", async () => {
  const { resolveAlert } = await import("../../../apps/web/src/alerts.ts");
  const { act } = await import("react");
  joined = { servers: [otherServer], spaces: [otherSpace] };
  requests.length = 0;
  const page = await mountJoinedServers();
  const answer = async (value: boolean) => {
    await act(async () => { resolveAlert(value); });
    await page.flush();
  };
  await page.click(page.button("Leave"));
  await answer(false);
  assert.deepEqual(joinedCalls(), [], "declining keeps the server");

  await page.click(page.button("Leave"));
  assert.deepEqual(joinedCalls(), [], "nothing is removed before the answer");
  await answer(true);
  assert.deepEqual(joinedCalls(), [["DELETE", "/c1", undefined]]);
  assert.equal(page.host.querySelector(".pkg-joined-servers-server"), null);
  await page.unmount();
});

test("leaving the server whose Space is open says so and reloads", async () => {
  const { resolveAlert } = await import("../../../apps/web/src/alerts.ts");
  const { act } = await import("react");
  joined = { servers: [otherServer], spaces: [otherSpace] };
  activeSpaceId = otherSpace.id;
  let reloads = 0;
  const original = dom.location.reload;
  Object.defineProperty(dom.location, "reload", { value: () => { reloads += 1; }, configurable: true });
  const page = await mountJoinedServers();
  await page.click(page.button("Leave"));
  await act(async () => { resolveAlert(true); });
  await page.flush();
  assert.equal(reloads, 0, "the person is told first");
  await act(async () => { resolveAlert(true); });
  await page.flush();
  assert.equal(reloads, 1);
  Object.defineProperty(dom.location, "reload", { value: original, configurable: true });
  await page.unmount();
});

test("a join settings target focuses the pairing link field once", async () => {
  joined = { servers: [], spaces: [] };
  const settingsTarget = { sectionId: "join" };
  const page = await mountJoinedServers({ settingsTarget });
  const field = () => document.querySelector("input[name='pairing-link']");
  assert.equal(document.activeElement === field(), true);
  await page.unmount();
  const again = await mountJoinedServers({ settingsTarget });
  assert.equal(document.activeElement === field(), false, "a remount does not steal focus again");
  await again.unmount();
});


test("a join target prefills the field with an https address or a pairing link, once", async () => {
  joined = { servers: [], spaces: [] };
  const field = () => document.querySelector("input[name='pairing-link']") as HTMLInputElement | null;
  const first = await mountJoinedServers({ settingsTarget: { sectionId: "join", input: "https://team.example.com/some/path?x=1" } });
  assert.equal(field()?.value, "https://team.example.com", "reduced to its origin");
  await first.unmount();
  const link = "polyth://pair?v=1&t=abc_DEF-123";
  const second = await mountJoinedServers({ settingsTarget: { sectionId: "join", input: link } });
  assert.equal(field()?.value, link);
  await second.unmount();
});

test("a join target never prefills anything but https or a pairing link", async () => {
  joined = { servers: [], spaces: [] };
  const field = () => document.querySelector("input[name='pairing-link']") as HTMLInputElement | null;
  for (const input of ["http://team.example.com", "javascript:alert(1)", "https://user:pw@team.example.com", "file:///etc/passwd", "team.example.com", "polyth://pair?v=1&t=a b", ""]) {
    const page = await mountJoinedServers({ settingsTarget: { sectionId: "join", input } });
    assert.equal(field()?.value, "", input);
    await page.unmount();
  }
});
