// Copy image (imageClipboard.ts): what reaches the system clipboard, and the
// two places a person finds it: a chat's link to an image file and the viewer.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "isSecureContext", { value: true, configurable: true, writable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A clipboard that, like a browser's, settles once the item's data has. */
const written: Blob[] = [];
let refuseWrite = false;
class FakeClipboardItem {
  readonly data: Record<string, Promise<Blob>>;
  constructor(data: Record<string, Promise<Blob>>) { this.data = data; }
}
const clipboard = {
  text: [] as string[],
  async writeText(text: string) { this.text.push(text); },
  async write(items: FakeClipboardItem[]) {
    if (refuseWrite) throw new Error("NotAllowedError");
    written.push(await items[0]!.data["image/png"]!);
  },
};
Object.defineProperty(dom.navigator, "clipboard", { value: clipboard, configurable: true });
(globalThis as { ClipboardItem?: unknown }).ClipboardItem = FakeClipboardItem;

const requests: string[] = [];
const PNG = new Uint8Array([137, 80, 78, 71]);
(globalThis as { fetch?: unknown }).fetch = async (input: string) => {
  const url = new URL(String(input), "http://127.0.0.1:4400");
  requests.push(`${url.pathname}?${url.searchParams.get("path") ?? ""}`);
  if (url.pathname === "/api/files/stat") {
    const found = url.searchParams.get("path") !== "out/gone.png";
    return { ok: found, status: found ? 200 : 404, statusText: "", json: async () => ({ kind: "file" }), text: async () => "" };
  }
  if (url.pathname === "/api/files/raw") {
    return { ok: true, status: 200, statusText: "", blob: async () => new Blob([PNG], { type: "image/png" }) };
  }
  return { ok: false, status: 404, statusText: "", json: async () => ({}), text: async () => "" };
};

register("./tsxHooks.mjs", import.meta.url);
const { canCopyImage, copyImage } = await import("../src/imageClipboard.ts");
const { MarkdownDoc } = await import("../src/markdown/render.tsx");
const { default: AttachmentPreview } = await import("../src/components/AttachmentPreview.tsx");
const { applyProjectUpsert, getState } = await import("../src/store.ts");
const { registerMediaViewerMode } = await import("../src/mediaViewerModes.ts");
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

applyProjectUpsert({ id: "copy-project", path: "/work/site", name: "Site", createdAt: 0 } as never);

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const fire = (target: Element, type: string) => act(async () => {
  target.dispatchEvent(new dom.MouseEvent(type, { bubbles: true, cancelable: true }) as unknown as Event);
});
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const menuItem = (label: string) => menuItems().find((item) => item.textContent?.trim() === label);

async function mount(node: unknown) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(node as never); });
  return { host, unmount: async () => { await act(async () => { root.unmount(); }); host.remove(); } };
}
const answer = (text: string) => mount(createElement(MarkdownDoc, {
  text, keyBase: "copy", resourceContext: { projectId: "copy-project", sessionId: null },
}));

test("copyImage writes the picture itself, as PNG", async () => {
  written.length = 0;
  assert.equal(await copyImage("/api/files/raw?path=a.png"), true);
  assert.equal(written.length, 1);
  assert.equal(written[0]!.type, "image/png");
  assert.deepEqual(new Uint8Array(await written[0]!.arrayBuffer()), PNG);
});

test("copyImage says no instead of throwing: refused, unreadable, or no clipboard here", async () => {
  refuseWrite = true;
  assert.equal(await copyImage("/api/files/raw?path=a.png"), false);
  refuseWrite = false;
  assert.equal(await copyImage("/nothing-here.png"), false);
  assert.equal(await copyImage(async () => { throw new Error("no such file"); }), false);
  (globalThis as { isSecureContext?: boolean }).isSecureContext = false;
  try {
    assert.equal(canCopyImage(), false, "a page without a secure origin has no clipboard to write to");
    assert.equal(await copyImage("/api/files/raw?path=a.png"), false);
  } finally {
    (globalThis as { isSecureContext?: boolean }).isSecureContext = true;
  }
});

test("a chat's link to an image file offers Copy image and copies that file", async () => {
  written.length = 0;
  requests.length = 0;
  const view = await answer("Saved to `out/flow.png`");
  try {
    await fire(view.host.querySelector(".file-ref")!, "contextmenu");
    assert.deepEqual(menuItems().map((item) => item.textContent?.trim()), ["Open file", "Copy image", "Copy path"]);
    await fire(menuItem("Copy image")!, "click");
    await settle();
    assert.equal(written.length, 1);
    assert.ok(requests.includes("/api/files/raw?out/flow.png"));
    assert.match(getState().uiError ?? "", /Image copied/);
    assert.equal(menuItems().length, 0, "the menu closes");

    await fire(view.host.querySelector(".file-ref")!, "contextmenu");
    await fire(menuItem("Copy path")!, "click");
    assert.deepEqual(clipboard.text, ["out/flow.png"]);
  } finally {
    await view.unmount();
  }
});

test("a linked image that is gone says it was not copied", async () => {
  written.length = 0;
  const view = await answer("Saved to `out/gone.png`");
  try {
    await fire(view.host.querySelector(".file-ref")!, "contextmenu");
    await fire(menuItem("Copy image")!, "click");
    await settle();
    assert.equal(written.length, 0);
    assert.match(getState().uiError ?? "", /Couldn.t copy the image/);
  } finally {
    await view.unmount();
  }
});

test("other file links keep the browser's own menu", async () => {
  const view = await answer("See `src/index.ts`");
  try {
    const event = new dom.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => { view.host.querySelector(".file-ref")!.dispatchEvent(event as unknown as Event); });
    assert.equal(event.defaultPrevented, false);
    assert.equal(menuItems().length, 0);
  } finally {
    await view.unmount();
  }
});

test("the viewer copies the picture it shows", async () => {
  written.length = 0;
  const attachments = [{ id: "a", kind: "image", name: "a.png", mime: "image/png", url: "/api/files/raw?path=a.png" }] as never[];
  const view = await mount(createElement(AttachmentPreview, { attachments, start: 0, onClose: () => {} }));
  try {
    const button = () => document.querySelector<HTMLButtonElement>('.attachment-preview-tools [data-action="copy"]')!;
    assert.equal(button().getAttribute("aria-label"), "Copy image");
    await fire(button(), "click");
    await settle();
    assert.equal(written.length, 1);
    assert.equal(button().getAttribute("aria-label"), "Image copied");
    refuseWrite = true;
    await fire(button(), "click");
    await settle();
    assert.match(button().getAttribute("aria-label") ?? "", /Couldn.t copy the image/);
  } finally {
    refuseWrite = false;
    await view.unmount();
  }
});

test("nothing lies over an idle picture in the viewer, so a right-click finds the picture", async () => {
  // A package mode (Comment) frames the picture even while the mode is off.
  const Nothing = () => null;
  const off = registerMediaViewerMode({ id: "probe", icon: Nothing, label: () => "Probe", Overlay: Nothing } as never);
  const attachments = [{ id: "a", kind: "image", name: "a.png", mime: "image/png", url: "/api/files/raw?path=a.png" }] as never[];
  const view = await mount(createElement(AttachmentPreview, { attachments, start: 0, onClose: () => {} }));
  try {
    assert.equal(document.querySelectorAll(".attachment-preview-frame-image").length, 1, "the picture is framed");
    assert.equal(document.querySelectorAll(".attachment-preview-overlay").length, 0);
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    const rule = /\.attachment-preview-frame-image \{([^}]*)\}/.exec(css)?.[1] ?? "";
    assert.ok(rule.includes("object-fit"), "the picture's rule is where this test looks");
    assert.doesNotMatch(rule, /pointer-events/, "the picture takes the pointer itself");
  } finally {
    await view.unmount();
    off();
  }
});
