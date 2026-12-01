// Terminal settings autosave: the shell choice leaves with its revision, a
// conflict re-reads, and the installed shells stay outside the document.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import type { ProjectService, SessionService, SpaceStorage } from "@polyth/contracts";
import type { TerminalService } from "../src/index.ts";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The page's transport keeps the fetch it was built with: tests swap `respond`.
const notFound = async () => new Response("{}", { status: 404 });
let respond: typeof fetch = notFound;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => respond(input, init)) as typeof fetch;

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { terminalRoutes } = await import("../src/serverEntry.ts");
const { writeTerminalShellSetting } = await import("../src/shellSettings.ts");
const { default: TerminalSettingsPage } = await import("../widgets/TerminalSettingsPage.tsx");

const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

test("the page saves the shell with its revision, merges a 409 and re-reads on reopening", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-terminal-shell-ui-"));
  const storage = { root, packageDir: (id: string) => join(root, id), path: (relative: string) => join(root, relative) } as SpaceStorage;
  const installed = new Set(["/bin/sh", "/bin/bash", "/usr/bin/zsh"]);
  const routes = terminalRoutes({
    projects: {} as ProjectService,
    sessions: {} as SessionService,
    terminals: { onExit: () => ({ dispose() {} }) } as unknown as TerminalService,
    spaceStorage: () => storage,
    shellDiscovery: {
      platform: "linux",
      env: { PATH: "" },
      autoShell: "/usr/bin/zsh",
      readShellsFile: async () => "/bin/sh\n/bin/bash\n/usr/bin/fish\n",
      isExecutable: async (path) => installed.has(path),
      realpath: async (path) => path,
    },
  });
  const sent: unknown[] = [];
  const statuses: number[] = [];
  respond = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    const sentBody = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (method === "PUT") sent.push(sentBody);
    let status = 404;
    let payload: unknown = {};
    try {
      await routes({ req: {}, res: {}, space: { userId: "u1" }, url: new URL(`http://x${path}`), path, method, body: async () => sentBody, json: (code: number, data: unknown) => { status = code; payload = data; } } as never);
    } catch (error) {
      const code = (error as { code?: string }).code;
      status = code === "conflict" ? 409 : 400;
      payload = { error: code, message: (error as Error).message };
    }
    if (method === "PUT") statuses.push(status);
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  let select: { value: string; disabled: boolean; options: Array<{ value: string }>; onChange(value: string): void } | undefined;
  const host = {
    ui: {
      components: { Select: (props: NonNullable<typeof select>) => { select = props; return null; } },
      locale: { translate: (key: string) => key },
    },
  } as never;
  const container = document.createElement("div");
  document.body.appendChild(container);
  let view = createRoot(container);
  const open = async () => {
    await act(async () => { view.render(createElement(TerminalSettingsPage, { host })); });
    await wait(50);
  };
  const choose = async (shell: string) => {
    await act(async () => { select!.onChange(shell); });
    await wait(400);
  };
  try {
    await open();
    assert.equal(select!.value, "auto");
    assert.deepEqual(select!.options.map((option) => option.value), ["auto", "/usr/bin/zsh", "/bin/sh", "/bin/bash"]);
    assert.equal(container.querySelectorAll("button").length, 0, "no Save button");

    await choose("/bin/bash");
    assert.deepEqual(sent, [{ shell: "/bin/bash", expectedRevision: 0 }]);
    assert.equal(select!.value, "/bin/bash");
    assert.equal(select!.disabled, false);

    // Another device saved meanwhile: 409, re-read, the new choice goes out again.
    writeTerminalShellSetting(storage, "auto");
    sent.length = 0;
    statuses.length = 0;
    await choose("/bin/sh");
    assert.deepEqual(sent, [
      { shell: "/bin/sh", expectedRevision: 1 },
      { shell: "/bin/sh", expectedRevision: 2 },
    ]);
    assert.deepEqual(statuses, [409, 200]);
    assert.equal(select!.value, "/bin/sh");

    // Reopening takes the other device's value and the newly installed shell.
    await act(async () => { view.unmount(); });
    writeTerminalShellSetting(storage, "/bin/bash");
    installed.add("/usr/bin/fish");
    sent.length = 0;
    view = createRoot(container);
    await open();
    assert.equal(select!.value, "/bin/bash");
    assert.ok(select!.options.some((option) => option.value === "/usr/bin/fish"));
    assert.deepEqual(sent, [], "reading never writes");

    // A shell the host refuses is put back.
    await choose("/usr/bin/python3");
    assert.deepEqual(sent, [{ shell: "/usr/bin/python3", expectedRevision: 4 }]);
    assert.equal(select!.value, "/bin/bash");
  } finally {
    await act(async () => { view.unmount(); });
    container.remove();
    respond = notFound;
    rmSync(root, { recursive: true, force: true });
  }
});
