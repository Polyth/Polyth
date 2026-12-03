// Desktop window chrome through a real React root and a fake preload bridge:
// Linux draws Polyth's caption buttons in window-manager order, macOS/Windows
// draw none, window state reaches <body>, every platform names the corner its
// caption controls own and no layout renders under it, Windows keeps its
// native caption overlay transparent, and native menu commands run shell
// commands.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { Window } from "happy-dom";
import { offsetInLayer } from "./appearanceLayer.ts";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MutationObserver: dom.MutationObserver,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  matchMedia: dom.matchMedia.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (handle: number) => clearTimeout(handle),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: SlotHost } = await import("../src/components/slots/SlotHost.ts");
const { desktopCaptionSide, desktopControlLayout, installDesktopIntegration, installDesktopWindowChrome, macCaptionInset, overlayInsets } = await import("../src/desktop.tsx");
const { hasSlotRegistration, listSlots } = await import("../src/slots.ts");
const { registerCommand } = await import("../src/commands.ts");
type Bridge = import("../src/desktopBridge.ts").PolythDesktopApi;
type WindowState = import("../src/desktopBridge.ts").DesktopWindowState;
type Command = import("../src/desktopBridge.ts").DesktopCommand;

const settings = {
  closeToTray: true, startMinimized: false, launchAtLogin: false, keepAwake: false, automaticUpdates: true,
  updateChannel: "stable" as const, lowResourceMode: false, softwareRendering: false, reduceAnimations: false, controlsPosition: "right" as "left" | "right", controlsTheme: "system" as const,
  controlsFollowSystem: undefined as boolean | undefined,
};

function fakeBridge(platform: string, info: Record<string, unknown> = {}, extra: { state?: Partial<WindowState>; caption?: (band: number) => unknown } = {}) {
  const windowListeners = new Set<(state: WindowState) => void>();
  const commandListeners = new Set<(command: Command) => void>();
  const actions: string[] = [];
  const titlebars: unknown[] = [];
  const state: WindowState = { maximized: false, fullscreen: false, visible: true, focused: true, ...extra.state };
  const bands: number[] = [];
  const bridge = {
    getInfo: async () => ({ platform, arch: "x64", appVersion: "0", opencodeVersion: "0", dataDir: "/d", logPath: "/l", packaged: false, trayAvailable: true, canLaunchAtLogin: false, keepAwakeActive: false, lowResourceMode: false, softwareRendering: false, ...info }),
    getSettings: async () => ({ ...settings }),
    getWindowState: async () => ({ ...state }),
    windowAction: async (action: string) => { actions.push(action); return { ...state }; },
    setTitleBarAppearance: async (appearance: unknown) => { titlebars.push(appearance); },
    ...(extra.caption ? { syncCaptionControls: async (band: number) => { bands.push(band); return extra.caption!(band); } } : {}),
    onSettingsChanged: () => () => {},
    onUpdateState: () => () => {},
    onWindowState: (listener: (state: WindowState) => void) => { windowListeners.add(listener); return () => windowListeners.delete(listener); },
    onCommand: (listener: (command: Command) => void) => { commandListeners.add(listener); return () => commandListeners.delete(listener); },
  } as unknown as Bridge;
  return {
    bridge, actions, titlebars, bands,
    emitState: (next: Partial<WindowState>) => { for (const l of windowListeners) l({ ...state, ...next }); },
    emitCommand: (command: Command) => { for (const l of commandListeners) l(command); },
  };
}

async function mount(platform: string, extra: Parameters<typeof fakeBridge>[2] = {}) {
  const fake = fakeBridge(platform, {}, extra);
  (window as unknown as { polythDesktop?: Bridge }).polythDesktop = fake.bridge;
  document.body.innerHTML = `<div class="app"><header class="header"></header></div><div id="host"></div>`;
  const uninstall = installDesktopIntegration();
  const root = createRoot(document.getElementById("host")!);
  await act(async () => { root.render(createElement(SlotHost, { slot: "app.window.controls", context: {} })); });
  for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  return {
    ...fake,
    cleanup: async () => {
      await act(async () => root.unmount());
      uninstall();
      delete (window as unknown as { polythDesktop?: Bridge }).polythDesktop;
    },
  };
}

const labels = () => [...document.querySelectorAll(".desktop-window-button")].map((b) => b.getAttribute("aria-label"));

test("Linux renders vector caption buttons with close at the window corner", async () => {
  settings.controlsPosition = "right";
  const view = await mount("linux");
  try {
    assert.deepEqual(labels(), ["Minimize window", "Maximize window", "Hide window to tray"]);
    assert.equal(document.querySelectorAll(".desktop-window-button svg.desktop-window-glyph").length, 3);
    assert.equal(document.querySelector(".desktop-window-controls")?.getAttribute("role"), "group");
    (document.querySelector('[aria-label="Maximize window"]') as HTMLElement).click();
    assert.deepEqual(view.actions, ["toggle-maximize"]);
  } finally { await view.cleanup(); }

  settings.controlsPosition = "left";
  const left = await mount("linux");
  try {
    assert.deepEqual(labels(), ["Hide window to tray", "Minimize window", "Maximize window"]);
  } finally { await left.cleanup(); settings.controlsPosition = "right"; }
});

test("Linux follows the desktop's own button layout: side, order and set", async () => {
  assert.deepEqual(desktopControlLayout({ controlsPosition: "right", controlsFollowSystem: true }, { side: "left", buttons: ["close"] }), { side: "left", buttons: ["close"] });
  assert.deepEqual(desktopControlLayout({ controlsPosition: "left", controlsFollowSystem: false }, { side: "right", buttons: ["close"] }), { side: "left", buttons: ["close", "minimize", "maximize"] }, "a chosen side wins");
  assert.deepEqual(desktopControlLayout({ controlsPosition: "right", controlsFollowSystem: true }, null), { side: "right", buttons: ["minimize", "maximize", "close"] }, "an unreadable layout keeps the chosen side");
  assert.deepEqual(desktopControlLayout({ controlsPosition: "right", controlsFollowSystem: true }, { side: "left", buttons: ["close", "close", "help" as "close"] }), { side: "left", buttons: ["close"] });
  assert.deepEqual(desktopControlLayout({ controlsPosition: "right", controlsFollowSystem: true }, { side: "left", buttons: [] }).buttons.length, 3);

  settings.controlsFollowSystem = true;
  const gnome = await mount("linux", { state: { systemControls: { side: "left", buttons: ["close"] } } });
  try {
    assert.deepEqual(labels(), ["Hide window to tray"], "GNOME-style Close alone, on the system's side");
    assert.ok(document.querySelector(".desktop-window-controls-left"));
    assert.equal(document.body.dataset.desktopControlsPosition, "left");
    assert.equal(document.body.dataset.desktopCaption, "left");
    assert.equal(document.body.style.getPropertyValue("--desktop-controls-count"), "1");
    // The person changes the layout in their desktop settings: the next
    // window state carries it, no restart.
    await act(async () => gnome.emitState({ systemControls: { side: "right", buttons: ["minimize", "maximize", "close"] } }));
    assert.deepEqual(labels(), ["Minimize window", "Maximize window", "Hide window to tray"]);
    assert.equal(document.body.dataset.desktopCaption, "right");
    assert.equal(document.body.style.getPropertyValue("--desktop-controls-count"), "3");
  } finally { await gnome.cleanup(); settings.controlsFollowSystem = undefined; }

  const styles = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(styles, /\(var\(--desktop-controls-slot\) \* var\(--desktop-controls-count, 3\)\)/);
  assert.match(styles, /\(var\(--desktop-controls-gap\) \* \(var\(--desktop-controls-count, 3\) - 1\)\)/);
});

test("an inactive window's Linux buttons fall flat to a quiet glyph and come back on hover", async () => {
  const styles = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  const rule = /body\.desktop-app\[data-desktop-focused="false"\] \.desktop-window-button:not\(:hover, :focus-visible, :active\)\s*\{([^}]*)\}/s.exec(styles)?.[1] ?? "";
  assert.match(rule, /--desktop-window-button-fill:\s*transparent/);
  assert.match(rule, /--desktop-window-button-shadow:\s*none/);
  assert.match(rule, /opacity:\s*0\.55/);
  const button = /\.desktop-window-button\s*\{[^}]*\}/s.exec(styles)?.[0] ?? "";
  assert.match(button, /opacity var\(--motion-fast\)/, "the change eases rather than snaps");
  assert.match(button, /box-shadow var\(--motion-fast\)/);
  // Windows' native glyphs recede with them: the overlay samples the muted ink.
  const desktop = await readFile(new URL("../src/desktop.tsx", import.meta.url), "utf8");
  assert.match(desktop, /inactive \? rootStyle\.getPropertyValue\("--muted"\)/);
});

test("macOS takes the traffic lights' real extent from the window", async () => {
  assert.equal(macCaptionInset({ x: 18, y: 19, width: 54, height: 14 }), 86, "100 % zoom keeps the old 86 px");
  assert.equal(macCaptionInset({ x: 18, y: 17, width: 68, height: 18 }), 100, "macOS 26: the larger lights reach 86 px, the zone follows");
  assert.equal(macCaptionInset({ x: 22.5, y: 23.75, width: 67.5, height: 17.5 }), 104, "80 % zoom: the lights cover more CSS px");
  assert.equal(macCaptionInset(null), null);
  assert.equal(macCaptionInset({ x: Number.NaN, y: 0, width: 54, height: 14 }), null);

  const mac = await mount("darwin", { caption: () => ({ x: 22.5, y: 23.75, width: 67.5, height: 17.5 }) });
  try {
    assert.ok(mac.bands.length >= 1, "the renderer tells main the band it centres on");
    assert.equal(document.body.style.getPropertyValue("--desktop-macos-titlebar-inset"), "104px");
  } finally { await mac.cleanup(); }
  assert.equal(document.body.style.getPropertyValue("--desktop-macos-titlebar-inset"), "", "teardown drops the measured inset");

  const older = await mount("darwin");
  try {
    assert.equal(document.body.style.getPropertyValue("--desktop-macos-titlebar-inset"), "", "an older shell keeps the CSS default");
  } finally { await older.cleanup(); }
});

test("Windows measures the overlay's own rect and rounds it up", async () => {
  assert.deepEqual(overlayInsets({ x: 0, width: 1000 - 138 }, 1000), { left: 0, right: 138 });
  // 125 %: three 46 DIP buttons are 110.4 CSS px at a 1.25 page zoom.
  assert.deepEqual(overlayInsets({ x: 0, width: 889.6 }, 1000), { left: 0, right: 111 });
  assert.deepEqual(overlayInsets({ x: 92.0004, width: 900 }, 992), { left: 92, right: 0 }, "a mirrored UI, float noise ignored");
  assert.equal(overlayInsets(undefined, 1000), null);
  assert.equal(overlayInsets({ x: 0, width: 0 }, 1000), null, "no overlay (fullscreen)");
  const styles = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(styles, /--desktop-wco-right-edge: var\(--desktop-wco-right,\s*calc\(100vw - env\(titlebar-area-x, 0px\) - env\(titlebar-area-width/s);
  assert.match(styles, /--desktop-caption-right: calc\(var\(--desktop-wco-right-edge\) \+ min\(var\(--desktop-wco-right-edge\), var\(--space-2\)\)\)/);
});

test("window state reaches <body> for maximized, fullscreen, and inactive chrome", async () => {
  const view = await mount("darwin");
  try {
    assert.equal(document.body.dataset.desktopPlatform, "darwin");
    assert.equal(document.querySelector(".desktop-window-controls"), null, "macOS keeps its traffic lights");
    await act(async () => view.emitState({ fullscreen: true, focused: false }));
    assert.equal(document.body.dataset.desktopFullscreen, "true");
    assert.equal(document.body.dataset.desktopFocused, "false");
    await act(async () => view.emitState({ maximized: true }));
    assert.equal(document.body.dataset.desktopMaximized, "true");
    assert.equal(document.body.dataset.desktopFullscreen, undefined);
  } finally { await view.cleanup(); }
  assert.equal(document.body.dataset.desktopMaximized, undefined, "teardown clears window state");
});

test("Windows draws no renderer buttons and keeps the native overlay transparent", async () => {
  const view = await mount("win32");
  try {
    assert.equal(document.querySelector(".desktop-window-controls"), null);
    // happy-dom has no canvas, so sampling declines rather than sending junk.
    for (const appearance of view.titlebars) {
      assert.match((appearance as { color: string }).color, /^#[0-9a-f]{6}00$/);
    }
  } finally { await view.cleanup(); }
  const desktop = await readFile(new URL("../src/desktop.tsx", import.meta.url), "utf8");
  // Fully transparent background: Windows paints only the glyphs over the
  // renderer's own surface. A shell that refuses alpha gets the opaque RGB.
  assert.match(desktop, /color: `\$\{toHex\(base\)\}00`/);
  assert.match(desktop, /appearance\.color\.slice\(0, 7\)/);
  // ...only when the shell rejected the colour itself (main's validator
  // message), and once only the opaque form took, it is the only one sent.
  assert.match(desktop, /if \(!\/Invalid title bar colors\/\.test\(String\(error\)\)\) throw error;/);
  assert.match(desktop, /api\.setTitleBarAppearance\(opaque\)\.then\(\(\) => \{ opaqueOnly = true; \}\)/);
  const chrome = await readFile(new URL("../../desktop/src/windowChrome.ts", import.meta.url), "utf8");
  assert.match(chrome, /throw new Error\("Invalid title bar colors"\)/);
  // The overlay is as tall as the caption band (the zone's own box), which on
  // Windows is the system's own caption height, mirrored by main.
  assert.match(desktop, /querySelector<HTMLElement>\("\.desktop-caption-zone"\)\?\.getBoundingClientRect\(\)\.height/);
  const styles = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  const caption = /body\.desktop-app\[data-desktop-platform="win32"\]\s*\{[^}]*--desktop-caption-h:\s*(\d+)px;/s.exec(styles)?.[1];
  assert.equal(caption, /WINDOWS_CAPTION_HEIGHT = (\d+);/.exec(chrome)?.[1]);
  assert.ok(Number(caption) < 40, "Electron stretches each 46 px button to the overlay height: never the header's");
});

test("each platform names the corner its caption controls own", async () => {
  assert.equal(desktopCaptionSide({ platform: undefined, controlsPosition: "right", fullscreen: false }), null);
  assert.equal(desktopCaptionSide({ platform: "darwin", controlsPosition: "right", fullscreen: false }), "left", "traffic lights sit left whatever the Linux setting says");
  assert.equal(desktopCaptionSide({ platform: "darwin", controlsPosition: "left", fullscreen: true }), null, "fullscreen hides the traffic lights");
  assert.equal(desktopCaptionSide({ platform: "win32", controlsPosition: "left", fullscreen: false }), "right");
  assert.equal(desktopCaptionSide({ platform: "win32", controlsPosition: "right", fullscreen: true, overlayLeft: 138 }), "left", "a mirrored system UI moves the overlay");
  assert.equal(desktopCaptionSide({ platform: "linux", controlsPosition: "left", fullscreen: true }), "left", "Polyth's own buttons stay in fullscreen");
  assert.equal(desktopCaptionSide({ platform: "linux", controlsPosition: "right", fullscreen: false }), "right");

  settings.controlsPosition = "left";
  const linux = await mount("linux");
  try {
    assert.equal(document.body.dataset.desktopCaption, "left");
    assert.equal(document.querySelectorAll("body > .desktop-caption-zone").length, 1, "one zone box, in <body>");
    assert.equal(document.querySelector(".desktop-caption-zone")?.getAttribute("aria-hidden"), "true");
  } finally { await linux.cleanup(); settings.controlsPosition = "right"; }
  assert.equal(document.body.dataset.desktopCaption, undefined, "teardown clears the caption side");

  const mac = await mount("darwin");
  try {
    assert.equal(document.body.dataset.desktopCaption, "left");
    assert.equal(document.querySelectorAll(".desktop-caption-zone").length, 1);
    await act(async () => mac.emitState({ fullscreen: true }));
    assert.equal(document.body.dataset.desktopCaption, undefined);
    await act(async () => mac.emitState({ fullscreen: false }));
    assert.equal(document.body.dataset.desktopCaption, "left");
    // Focus changes leave the side as it is, so they do not wake the
    // observers that re-measure the bar and resample the overlay; a real
    // change still lands.
    const writes = async (change: () => void) => {
      const records: string[] = [];
      const watch = new MutationObserver((batch) => { for (const r of batch) records.push(String(r.attributeName)); });
      watch.observe(document.body, { attributes: true, attributeFilter: ["data-desktop-caption"] });
      await act(async () => change());
      for (const r of watch.takeRecords()) records.push(String(r.attributeName));
      watch.disconnect();
      return records.length;
    };
    assert.equal(await writes(() => { mac.emitState({ focused: false }); mac.emitState({ focused: true }); }), 0);
    assert.ok(await writes(() => mac.emitState({ fullscreen: true })) > 0);
  } finally { await mac.cleanup(); }

  const windows = await mount("win32");
  try {
    assert.equal(document.body.dataset.desktopCaption, "right");
  } finally { await windows.cleanup(); }
});

test("nothing renders under the caption zone in the full-height layouts", async () => {
  const [styles, layout, header] = await Promise.all([
    readFile(new URL("../src/styles.css", import.meta.url), "utf8"),
    readFile(new URL("../src/shellLayout.css", import.meta.url), "utf8"),
    readFile(new URL("../src/components/Header.tsx", import.meta.url), "utf8"),
  ]);
  // One geometry contract: a physical width at each top corner, a band height.
  assert.match(styles, /body\.desktop-app\s*\{[^}]*--desktop-caption-left:\s*0px;[^}]*--desktop-caption-right:\s*0px;/s);
  assert.match(styles, /body\.desktop-app\[data-desktop-caption="right"\] \.desktop-caption-zone\s*\{[^}]*width:\s*var\(--desktop-caption-right\)/s);
  assert.match(styles, /body\.desktop-app\[data-desktop-platform="win32"\]\s*\{[^}]*--desktop-caption-right:\s*calc\([^}]*--desktop-wco-right-edge/s);
  // The overlay is transparent, so the header no longer fakes a solid band.
  assert.doesNotMatch(styles, /\[data-desktop-platform="win32"\] \.app > \.header:not\(\[data-top-rail-surface="floating"\]\)\s*\{[^}]*background/s);
  // The workspace starts where the band ends, above every look: with
  // Floating columns the band reaches past the bar.
  assert.match(layout, /body\.desktop-app:is\(\[data-shell-layout="columns"\], \[data-shell-layout="bare"\]\) \.app-shell > \.workspace \{\s*margin-block-start: var\(--desktop-caption-band\);/);
  assert.ok(offsetInLayer(layout, layout.search(/body\.desktop-app:is\(\[data-shell-layout="columns"\], \[data-shell-layout="bare"\]\) \.app-shell > \.workspace \{\s*margin-block-start/), "looks"), "restated in the looks layer, where it out-ranks every look");
  // The navigator under the zone starts its content below the band; the
  // launcher column under it starts below the band entirely, in every
  // placement, above every look; the full-window layer always does.
  const caption = (side: string, dir: string, rest: string) =>
    `body.desktop-app[data-desktop-caption="${side}"]:is([data-shell-layout="columns"], [data-shell-layout="bare"])${rest.startsWith(":not") ? "" : " "}${rest.replace("DIR", dir)}`;
  for (const [side, dir] of [["left", "ltr"], ["right", "rtl"]] as const) {
    assert.ok(layout.includes(caption(side, dir, ".app-shell:dir(DIR) > .sidebar:not(.collapsed, .sidebar--rail-collapsed)")), `navigator under a ${side} zone`);
    // A collapsed navigator is narrower than the zone: the controls would
    // straddle its edge, so the whole column starts below the band.
    assert.ok(layout.includes(caption(side, dir, ".app-shell:dir(DIR) > .sidebar:is(.collapsed, .sidebar--rail-collapsed)")), `collapsed navigator under a ${side} zone`);
  }
  assert.match(layout, /> \.sidebar:is\(\.collapsed, \.sidebar--rail-collapsed\) \{\s*margin-block-start: var\(--desktop-caption-band\);/);
  assert.match(styles, /\.sidebar--animate-width \{[^}]*margin-block-start var\(--motion-normal\)/s);
  // The navigator away from the zone keeps the title bar's drag band only:
  // the taller caption band is carved out of it.
  for (const [side, dir] of [["right", "ltr"], ["left", "rtl"]] as const) {
    assert.ok(layout.includes(caption(side, dir, ".app-shell:dir(DIR) > .sidebar::after")), `navigator away from a ${side} zone`);
  }
  assert.match(layout, /> \.sidebar::after \{[^}]*top: calc\(var\(--desktop-titlebar-h\) - var\(--shell-edge\)\);\s*height: calc\(var\(--desktop-caption-h\) - var\(--desktop-titlebar-h\)\);[^}]*-webkit-app-region: no-drag;/s);
  // Its resize handle overhangs that box: an interactive splitter is carved
  // out of every drag band like the other controls.
  assert.match(styles, /body\.desktop-app :is\([^)]*\[role="separator"\]\[aria-valuenow\],[^)]*\)\s*\{\s*-webkit-app-region: no-drag;/s);
  const docks = ":not(.railbar-dock-bottom):not(.railbar-pinned-narrow)";
  // Rules that only restate geometry sit in the looks layer without an id
  // (cssLayers.ts); the rest keep theirs in base. Either form counts.
  const flat = layout.replaceAll(":not(#\\#)", "");
  for (const [side, dir] of [["right", "ltr"], ["left", "rtl"]] as const) {
    assert.ok(flat.includes(caption(side, dir, `.app-shell:dir(DIR) > .railbar:is(.railbar-open, [data-rail-motion="exiting"])${docks}:not(:has(> .rail-fullscreen))`)), `open or leaving window under a ${side} zone`);
    assert.ok(flat.includes(caption(side, dir, `.app-shell:dir(DIR) > .railbar:not(.railbar-open):not([data-rail-motion="exiting"])${docks}`)), `idle strip under a ${side} zone`);
    assert.ok(flat.includes(caption(side, dir, ".app-shell:dir(DIR) > .railbar:is(.railbar-dock-bottom, .railbar-pinned-narrow) > .rail-icon-col.plugin-strip")), `docked strip under a ${side} zone`);
    assert.ok(flat.includes(caption(side, dir, `.app-shell:dir(DIR) > .railbar[data-rail-motion="exiting"]:not(.railbar-open)${docks}:not(:has(> .rail-fullscreen))`)), `closing tablet window under a ${side} zone`);
  }
  assert.match(layout, /\.railbar:is\(\.railbar-open, \[data-rail-motion="exiting"\]\):not\(\.railbar-dock-bottom\):not\(\.railbar-pinned-narrow\):not\(:has\(> \.rail-fullscreen\)\) \{\s*margin-block-start: var\(--desktop-caption-band\);/);
  assert.match(layout, /\.railbar:not\(\.railbar-open\):not\(\[data-rail-motion="exiting"\]\):not\(\.railbar-dock-bottom\):not\(\.railbar-pinned-narrow\) \{\s*inset-block-start: var\(--desktop-caption-band\);/);
  // A bottom or narrow dock keeps its full-height host: only its strip moves.
  assert.match(layout, /> \.rail-icon-col\.plugin-strip \{\s*inset-block-start: calc\(var\(--desktop-caption-band\) - var\(--shell-edge\)\);\s*height: auto;/);
  // A tablet-band window closes into the cluster below the band, its morph
  // clamped like the cluster; a closing dock's strip there (the host at the
  // shell's top) sits at the band itself.
  assert.match(layout, /\.railbar\[data-rail-motion="exiting"\][^{]*\{\s*margin-block-start: var\(--desktop-caption-band\);/);
  assert.match(layout, /\.app-shell:dir\(ltr\) > \.railbar,[^{]*\{\s*--rail-cluster-clear: var\(--desktop-caption-band\);/);
  assert.match(layout, /:not\(\.railbar-open\) > \.rail-icon-col\.plugin-strip \{\s*inset-block-start: var\(--desktop-caption-band\);/);
  assert.match(layout, /\.app-shell > \.railbar:has\(> \.rail-fullscreen\) \{\s*--rail-layer-top: var\(--desktop-caption-band\);\s*top: var\(--desktop-caption-band\);/);
  assert.match(layout, /--desktop-caption-band: max\(var\(--shell-bar-block\), var\(--desktop-caption-h\)\)/);
  // Floating columns centre Polyth's Linux caption buttons on their first
  // row; the macOS traffic lights and the Windows caption buttons keep the
  // window's own top corner.
  assert.match(layout, /\[data-shell-floating="true"\][^{]*:not\(\[data-desktop-platform="darwin"\], \[data-desktop-platform="win32"\]\) \{\s*--desktop-caption-h: calc\(var\(--desktop-titlebar-h\) \+ 2 \* var\(--space-2\)\);/);
  // The island capsule hangs one --space-2 lower still: the band centres on
  // it, flush and floating.
  assert.match(layout, /body\.desktop-app\[data-shell-layout="columns"\]\[data-shell-bar="island"\]:not\(\[data-desktop-platform="darwin"\], \[data-desktop-platform="win32"\]\) \{\s*--desktop-caption-h: calc\(var\(--desktop-titlebar-h\) \+ 2 \* var\(--space-2\)\);/);
  assert.match(layout, /body\.desktop-app\[data-shell-floating="true"\]\[data-shell-layout="columns"\]\[data-shell-bar="island"\]:not\(\[data-desktop-platform="darwin"\], \[data-desktop-platform="win32"\]\) \{\s*--desktop-caption-h: calc\(var\(--desktop-titlebar-h\) \+ 4 \* var\(--space-2\)\);/);
  // The bar between the columns measures the zone with its other overlays.
  assert.match(header, /const CAPTION_ZONE = "\.desktop-caption-zone"/);
  assert.match(header, /\.\.\.document\.querySelectorAll<HTMLElement>\(CAPTION_ZONE\)/);
});

test("native menu commands run the shell's own commands", async () => {
  const ran: string[] = [];
  const offs = ["cmd.settings", "cmd.new", "cmd.search", "cmd.palette"].map((id) =>
    registerCommand({ id, label: id, run: () => { ran.push(id); } }));
  const view = await mount("linux");
  try {
    for (const command of ["open-settings", "new-session", "search-sessions", "command-palette"] as const) view.emitCommand(command);
    assert.deepEqual(ran, ["cmd.settings", "cmd.new", "cmd.search", "cmd.palette"]);
  } finally {
    await view.cleanup();
    for (const off of offs) off();
  }
});

test("caption controls sit below toasts/popovers and no full-window layer starts under them", async () => {
  const styles = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  const tokens = await readFile(new URL("../src/tokens.css", import.meta.url), "utf8");
  const overlay = Number(/--z-overlay:\s*(\d+)/.exec(tokens)?.[1]);
  const toast = Number(/--z-toast:\s*(\d+)/.exec(tokens)?.[1]);
  const offset = Number(/--z-window-controls:\s*calc\(var\(--z-overlay\) \+ (\d+)\)/.exec(styles)?.[1]);
  // Above scrims/drawers so the window stays closable, below toasts, popovers, tooltips.
  assert.ok(overlay + offset > overlay && overlay + offset < toast, "controls layer between overlays and toasts");
  assert.match(styles, /\.desktop-window-controls\s*\{[^}]*z-index:\s*var\(--z-window-controls\)/s);
  assert.doesNotMatch(styles, /z-index:\s*10020/);
  // The caption band (the title bar, or taller where a layout hangs its first
  // row lower) is reserved by every layer that fills the window.
  assert.match(styles, /--desktop-titlebar-reserve:\s*var\(--desktop-caption-h\)/);
  for (const rule of [
    /body\.desktop-app :is\(\.dialog-backdrop, \.sheet-backdrop\)\s*\{[^}]*var\(--desktop-titlebar-reserve\)/s,
    /body\.desktop-app \.scrim\s*\{[^}]*var\(--desktop-titlebar-reserve\)/s,
    /body\.desktop-app \.scrim\.settings-scrim\s*\{[^}]*padding:\s*var\(--desktop-titlebar-reserve\)/s,
    /body\.desktop-app \.scrim\.settings-scrim > \.settings-shell\s*\{[^}]*height:\s*100%/s,
    /body\.desktop-app \.lock-screen\s*\{[^}]*var\(--desktop-titlebar-reserve\)/s,
    /body\.desktop-app \.sidebar\s*\{[^}]*top:\s*var\(--desktop-titlebar-reserve\)/s,
    /body\.desktop-app :is\(\.module-view--main, \.rail-fullscreen, \.panel-sheet\)\s*\{[^}]*var\(--desktop-titlebar-reserve\)/s,
  ]) assert.match(styles, rule);
});

test("Linux caption buttons wear the header's control vocabulary", async () => {
  const styles = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  const desktop = await readFile(new URL("../src/desktop.tsx", import.meta.url), "utf8");
  // The cluster takes the header's own compact control geometry and fill
  // vocabulary, not a bespoke size or a hardcoded palette.
  assert.match(styles, /--desktop-controls-slot:\s*var\(--control-h-sm\)/);
  const button = /\.desktop-window-button\s*\{[^}]*\}/s.exec(styles)?.[0] ?? "";
  assert.match(button, /border-radius:\s*var\(--radius-control\)/);
  assert.match(button, /--desktop-window-button-fill:\s*var\(--surface-overlay\)/);
  assert.match(button, /--desktop-window-button-hover:\s*var\(--surface-overlay-hover\)/);
  assert.match(button, /--desktop-window-button-press:\s*var\(--surface-overlay-strong\)/);
  assert.match(button, /color:\s*var\(--desktop-window-button-ink\)/);
  assert.match(button, /background:\s*var\(--desktop-window-button-fill\)/);
  // With glass on, the cluster borrows the header's cut-glass chip material.
  assert.match(
    styles,
    /body:not\(\[data-glass="off"\]\) \.desktop-window-button\s*\{[^}]*--material-glass-border[^}]*--material-glass-readable-control-fill/s,
  );
  // Focus ring is the shared accent ring.
  assert.match(styles, /\.desktop-window-button:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\)/s);
  // Close takes the shared danger pair, not a bespoke red.
  assert.match(styles, /\.desktop-window-button\.close(?::[^,{]*)?\s*\{[^}]*color:\s*var\(--red-ink\)[^}]*background:\s*var\(--red\)/s);
  assert.doesNotMatch(styles, /#e5484d/);
  assert.doesNotMatch(styles, /#c93b40/);
  // The native Windows overlay samples the header's control ink (--text-dim),
  // not its body text, so both platforms read the same.
  assert.match(desktop, /getPropertyValue\("--text-dim"\)/);
  assert.doesNotMatch(desktop, /parseRgba\(headerStyle\.color, context, color\)/);
});

async function mountSettings(info: Record<string, unknown>) {
  const fake = fakeBridge("darwin", info);
  (window as unknown as { polythDesktop?: Bridge }).polythDesktop = fake.bridge;
  document.body.innerHTML = `<div id="host"></div>`;
  const uninstall = installDesktopIntegration();
  const root = createRoot(document.getElementById("host")!);
  await act(async () => { root.render(createElement(SlotHost, { slot: "settings.pages", context: {} })); });
  for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  return async () => {
    await act(async () => root.unmount());
    uninstall();
    delete (window as unknown as { polythDesktop?: Bridge }).polythDesktop;
  };
}

const channelRow = () => document.querySelector('[data-settings-item="desktop.updateChannel"]') ?? null;

test("the macOS 12 build shows a fixed Stable update channel instead of the picker", async () => {
  const regular = await mountSettings({});
  try {
    assert.ok(channelRow(), "the update channel row renders");
    assert.ok(channelRow()?.querySelector('[aria-label="Update channel"]'), "regular builds can pick a channel");
  } finally { await regular(); }

  const legacy = await mountSettings({ macLegacyUpdates: true });
  try {
    const row = channelRow();
    assert.equal(row?.querySelector('[aria-label="Update channel"]'), null, "no channel picker on the macOS 12 feed");
    assert.equal(row?.querySelector(".set-row-value")?.textContent, "Stable");
    assert.match(row?.textContent ?? "", /macOS 12 build updates from stable releases only/);
  } finally { await legacy(); }
});

// A second window (`window=chat|pane`) has no system title bar either: its own
// small bridge (apps/desktop/src/secondWindowPreload.ts) gives it the caption
// controls of that window and nothing else of the desktop integration.
function fakeWindowBridge(platform: string, caption?: (band: number) => unknown) {
  const actions: string[] = [];
  const bands: number[] = [];
  const windowListeners = new Set<(state: WindowState) => void>();
  const state: WindowState = { maximized: false, fullscreen: false, visible: true, focused: true };
  const bridge = {
    getChrome: async () => ({
      platform,
      settings: { controlsPosition: "right", controlsFollowSystem: false, controlsTheme: "system", lowResourceMode: false, reduceAnimations: false },
      state: { ...state },
    }),
    windowAction: async (action: string) => { actions.push(action); return { ...state }; },
    syncCaptionControls: async (band: number) => { bands.push(band); return caption ? caption(band) : null; },
    setTitleBarAppearance: async () => {},
    onSettingsChanged: () => () => {},
    onWindowState: (listener: (next: WindowState) => void) => { windowListeners.add(listener); return () => windowListeners.delete(listener); },
  };
  return { bridge, actions, bands, emitState: (next: Partial<WindowState>) => { for (const l of windowListeners) l({ ...state, ...next }); } };
}

async function mountSecondWindow(platform: string, caption?: (band: number) => unknown) {
  const fake = fakeWindowBridge(platform, caption);
  (window as unknown as { polythDesktopWindow?: unknown }).polythDesktopWindow = fake.bridge;
  document.body.innerHTML = `<div class="app" data-window-role="pane"><header class="second-window-header"></header></div><div id="host"></div>`;
  const uninstallMain = installDesktopIntegration();
  const uninstall = installDesktopWindowChrome();
  const root = createRoot(document.getElementById("host")!);
  await act(async () => { root.render(createElement(SlotHost, { slot: "app.window.controls", context: {} })); });
  for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  return {
    ...fake,
    cleanup: async () => {
      await act(async () => root.unmount());
      uninstall();
      uninstallMain();
      delete (window as unknown as { polythDesktopWindow?: unknown }).polythDesktopWindow;
    },
  };
}

test("a second window carries its own caption controls in its header, and nothing else of Desktop", async () => {
  const view = await mountSecondWindow("linux");
  try {
    assert.ok(document.body.classList.contains("desktop-app"), "the window is chromed as Desktop");
    assert.equal(document.body.dataset.desktopPlatform, "linux");
    assert.equal(document.body.dataset.desktopCaption, "right");
    // No tray here: close closes this window.
    assert.deepEqual(labels(), ["Minimize window", "Maximize window", "Close window"]);
    (document.querySelector('[aria-label="Close window"]') as HTMLElement).click();
    (document.querySelector('[aria-label="Minimize window"]') as HTMLElement).click();
    assert.deepEqual(view.actions, ["close", "minimize"], "actions go to this window's own bridge");
    await act(async () => { view.emitState({ maximized: true, focused: false }); });
    assert.equal(document.body.dataset.desktopMaximized, "true");
    assert.equal(document.body.dataset.desktopFocused, "false");
    // The main window's integration did not install: no settings page, no
    // update notice, one set of caption controls.
    assert.equal(hasSlotRegistration("settings.pages", "desktop"), false);
    assert.deepEqual(listSlots("app.window.controls").map((entry) => entry.id), ["desktop.window-controls"]);
    assert.equal(document.querySelectorAll(".desktop-window-controls").length, 1);
  } finally { await view.cleanup(); }
  assert.equal(document.body.classList.contains("desktop-app"), false, "uninstall clears the chrome");
  assert.equal(listSlots("app.window.controls").length, 0);
});

test("a second window centres the macOS traffic lights on its header and keeps their corner clear", async () => {
  const view = await mountSecondWindow("darwin", () => ({ x: 20, y: 18, width: 54, height: 16 }));
  try {
    assert.equal(document.querySelectorAll(".desktop-window-button").length, 0, "the OS draws the lights");
    assert.ok(view.bands.length > 0, "the window placed the lights on the header band");
    assert.equal(document.body.dataset.desktopCaption, "left");
    assert.equal(document.body.style.getPropertyValue("--desktop-macos-titlebar-inset"), "88px");
  } finally { await view.cleanup(); }
});

test("a browser second window installs no desktop chrome", () => {
  const uninstall = installDesktopWindowChrome();
  assert.equal(document.body.classList.contains("desktop-app"), false);
  uninstall();
});
