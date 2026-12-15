import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  desktopBridge,
  desktopWindowBridge,
  type DesktopCaptionButton,
  type DesktopCaptionGeometry,
  type DesktopCommand,
  type DesktopInfo,
  type DesktopSecondWindowSettings,
  type DesktopSettings,
  type DesktopSystemControls,
  type DesktopTitleBarAppearance,
  type DesktopUpdateState,
  type DesktopWindowAction,
  type DesktopWindowState,
  type PolythDesktopApi,
  type PolythDesktopWindowApi,
} from "./desktopBridge.ts";
import { REPORT_BUG_COMMAND, runCommand } from "./commands.ts";
import { registerSlot } from "./slots.ts";
import { ReadonlyRow, Row, Seg, Toggle } from "./components/settings/parts.tsx";
import { Button, confirmAlert, Progress } from "./components/ui/index.ts";
import { POLYTH_MARK_SRC } from "./brandAsset.ts";
import { DesktopUpdateNotice } from "./desktopUpdateNotice.tsx";
import { installDesktopKeepAwake } from "./desktopKeepAwake.tsx";
import { installServerZones } from "./serverZones.ts";
import DesktopServerMigrationNotice from "./components/DesktopServerMigrationNotice.tsx";
import { desktopJoinsServers, joinDesktopServer } from "./nativeConnections.ts";
import { SPACES_SETTINGS_PAGE } from "./components/spaceMenu.tsx";
import { openSettingsPage } from "./store.ts";
import { getState, subscribeStore } from "./store.ts";
import { tr, type TranslationKey } from "./i18n/index.ts";

const DEFAULTS: DesktopSettings = {
  closeToTray: true,
  startMinimized: false,
  launchAtLogin: false,
  keepAwake: false,
  keepAwakeMode: "working",
  automaticUpdates: true,
  updateChannel: "stable",
  lowResourceMode: false,
  softwareRendering: false,
  reduceAnimations: false,
  controlsPosition: "right",
  controlsFollowSystem: true,
  controlsTheme: "system",
};

const UPDATE_CHANNEL_OPTIONS = (): Array<[DesktopSettings["updateChannel"], string]> => [
  ["stable", tr("desktop.settings.channelStable")],
  ["nightly", tr("desktop.settings.channelNightly")],
];
const UPDATE_CHANNEL_HINTS: Record<DesktopSettings["updateChannel"], TranslationKey> = {
  stable: "desktop.settings.channelStableHint",
  nightly: "desktop.settings.channelNightlyHint",
};

/** An older desktop shell may still report the retired test channel; it follows stable. */
const shownUpdateChannel = (channel: string): DesktopSettings["updateChannel"] =>
  channel === "nightly" ? "nightly" : "stable";

/** The desktop shell marks both <body> (most rules key on it) and <html>:
 *  rules about the document root key on `html[data-desktop-app]` instead of
 *  `html:has(body.desktop-app)`, which made <html> a `:has()` subject the
 *  engine re-matches on DOM insertions — and every <html> restyle here
 *  restyles the whole app (docs/dev/styles.md, "Motion and restyle cost"). */
const markDesktopApp = (on: boolean): void => {
  document.body.classList.toggle("desktop-app", on);
  if (on) document.documentElement.dataset.desktopApp = "true";
  else delete document.documentElement.dataset.desktopApp;
};

const CAPTION_BUTTONS = new Set<DesktopCaptionButton>(["minimize", "maximize", "close"]);
/** Polyth's own order when the side is chosen by hand: close nearest the
 *  corner, as left-handed and right-handed window managers both do. */
const MANUAL_ORDER: Readonly<Record<DesktopSystemControls["side"], DesktopCaptionButton[]>> = {
  left: ["close", "minimize", "maximize"],
  right: ["minimize", "maximize", "close"],
};

/** Linux caption buttons: the desktop environment's own layout (side, order
 *  and set — GNOME's default is Close alone) while the person follows the
 *  system and the shell could read it; otherwise the chosen side with all
 *  three buttons. */
export function desktopControlLayout(
  settings: Pick<DesktopSettings, "controlsPosition" | "controlsFollowSystem">,
  system: DesktopSystemControls | null | undefined,
): DesktopSystemControls {
  if (settings.controlsFollowSystem !== false && system && (system.side === "left" || system.side === "right")) {
    const buttons = Array.isArray(system.buttons)
      ? system.buttons.filter((button, index, all) => CAPTION_BUTTONS.has(button) && all.indexOf(button) === index)
      : [];
    if (buttons.length > 0) return { side: system.side, buttons };
  }
  const side = settings.controlsPosition === "left" ? "left" : "right";
  return { side, buttons: [...MANUAL_ORDER[side]] };
}

/** The settings the window chrome follows: a second window gets only these
 *  (DesktopSecondWindowSettings), the main window all of DesktopSettings. */
type DesktopChromeSettings = DesktopSecondWindowSettings & Partial<Pick<DesktopSettings, "closeToTray">>;

/** The last settings and system layout the chrome was applied from: window
 *  state events bring the system layout separately from settings. */
let chromeSettings: DesktopChromeSettings | null = null;
let chromeSystemControls: DesktopSystemControls | null | undefined;

const applyControlLayout = (): void => {
  if (!chromeSettings) return;
  const layout = desktopControlLayout(chromeSettings, chromeSystemControls);
  document.body.dataset.desktopControlsPosition = layout.side;
  document.body.style.setProperty("--desktop-controls-count", String(layout.buttons.length));
};

const applyDesktopChrome = (settings: DesktopChromeSettings): void => {
  markDesktopApp(true);
  chromeSettings = settings;
  applyControlLayout();
  document.body.dataset.desktopControlsTheme = settings.controlsTheme;
  document.body.dataset.desktopLowResource = String(settings.lowResourceMode);
  document.documentElement.dataset.reduceAnimations = String(settings.reduceAnimations);
  window.dispatchEvent(new CustomEvent("polyth:desktop-performance-changed", {
    detail: {
      lowResourceMode: settings.lowResourceMode,
      reduceAnimations: settings.reduceAnimations,
    },
  }));
  applyCaptionSide();
};

const applyDesktopPlatform = (platform: string): void => {
  document.body.dataset.desktopPlatform = platform;
  applyCaptionSide();
};

type DesktopCaptionSide = "left" | "right";

/** The top corner of the window the caption controls own, or none: macOS
 *  traffic lights sit on the left and hide in fullscreen; the Windows overlay
 *  takes the side its titlebar area leaves free (right, unless the system
 *  mirrors it); Polyth's Linux buttons take the side the person chose. */
export function desktopCaptionSide(input: {
  platform: string | undefined;
  controlsPosition: string | undefined;
  fullscreen: boolean;
  /** Windows: the left edge of the overlay's free titlebar area. */
  overlayLeft?: number;
}): DesktopCaptionSide | null {
  if (!input.platform) return null;
  if (input.platform === "darwin") return input.fullscreen ? null : "left";
  if (input.platform === "win32") return (input.overlayLeft ?? 0) > 0 ? "left" : "right";
  return input.controlsPosition === "left" ? "left" : "right";
}

type WindowControlsOverlayApi = EventTarget & { getTitlebarAreaRect?: () => DOMRect };
const windowControlsOverlay = (): WindowControlsOverlayApi | undefined =>
  (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayApi }).windowControlsOverlay;

/** Windows: the overlay's caption buttons as insets from each window edge, in
 *  CSS px, rounded up. At 125 % and 150 % scaling the 46 DIP buttons land on
 *  fractional CSS pixels; rounding down left a one-pixel sliver of content
 *  under the buttons' hover fill. The measured rect is the overlay itself, so
 *  it is right where the titlebar-area environment variables are missing or
 *  stale; styles.css prefers these and falls back to env(). */
export function overlayInsets(area: Pick<DOMRect, "x" | "width"> | undefined, viewportWidth: number): { left: number; right: number } | null {
  if (!area || !Number.isFinite(area.x) || !Number.isFinite(area.width) || area.width <= 0 || !(viewportWidth > 0)) return null;
  return {
    left: Math.max(0, Math.ceil(area.x - 0.01)),
    right: Math.max(0, Math.ceil(viewportWidth - (area.x + area.width) - 0.01)),
  };
}

const publishOverlayInsets = (area: DOMRect | undefined): void => {
  const { style } = document.body;
  const insets = overlayInsets(area, window.innerWidth);
  if (!insets) {
    style.removeProperty("--desktop-wco-left");
    style.removeProperty("--desktop-wco-right");
    return;
  }
  const left = `${insets.left}px`;
  const right = `${insets.right}px`;
  if (style.getPropertyValue("--desktop-wco-left") !== left) style.setProperty("--desktop-wco-left", left);
  if (style.getPropertyValue("--desktop-wco-right") !== right) style.setProperty("--desktop-wco-right", right);
};

/** Publish the caption side as data-desktop-caption: styles.css sizes the
 *  caption zone from it and the layouts keep their content out of it. */
const applyCaptionSide = (): void => {
  const { dataset } = document.body;
  let overlayLeft = 0;
  if (dataset.desktopPlatform === "win32") {
    let area: DOMRect | undefined;
    try { area = windowControlsOverlay()?.getTitlebarAreaRect?.(); } catch { /* no overlay API */ }
    overlayLeft = area?.x ?? 0;
    publishOverlayInsets(area);
  }
  const side = desktopCaptionSide({
    platform: dataset.desktopPlatform,
    controlsPosition: dataset.desktopControlsPosition,
    fullscreen: dataset.desktopFullscreen === "true",
    overlayLeft,
  });
  // Unchanged stays untouched: every write wakes the observers that re-measure
  // the bar and resample the overlay, and focus changes come through here.
  if (side === (dataset.desktopCaption ?? null)) return;
  if (side) dataset.desktopCaption = side;
  else delete dataset.desktopCaption;
};

/** Window state lives on <body> so CSS — not each component — adapts the
 *  chrome: square corners when maximized/fullscreen, no traffic-light inset
 *  in macOS fullscreen, quieter caption buttons while the window is inactive. */
const applyWindowState = (state: DesktopWindowState): void => {
  const { dataset } = document.body;
  if (state.maximized) dataset.desktopMaximized = "true";
  else delete dataset.desktopMaximized;
  if (state.fullscreen) dataset.desktopFullscreen = "true";
  else delete dataset.desktopFullscreen;
  dataset.desktopFocused = String(state.focused);
  if ("systemControls" in state) {
    chromeSystemControls = state.systemControls;
    applyControlLayout();
  }
  applyCaptionSide();
};

const clearWindowState = (): void => {
  const { dataset } = document.body;
  delete dataset.desktopMaximized;
  delete dataset.desktopFullscreen;
  delete dataset.desktopFocused;
  delete dataset.desktopCaption;
  chromeSystemControls = undefined;
  document.body.style.removeProperty("--desktop-controls-count");
  document.body.style.removeProperty("--desktop-macos-titlebar-inset");
  document.body.style.removeProperty("--desktop-wco-left");
  document.body.style.removeProperty("--desktop-wco-right");
};

const NATIVE_CONTROL_PLATFORMS = new Set(["darwin", "win32"]);

/** Hairline caption glyphs drawn on a 10×10 grid so they stay crisp at every
 *  scale factor (text glyphs varied by font and baseline). */
const CaptionGlyph = ({ kind }: { kind: "minimize" | "maximize" | "restore" | "close" }) => (
  <svg className="desktop-window-glyph" viewBox="0 0 10 10" width="10" height="10" aria-hidden="true" focusable="false">
    {kind === "minimize" && <path d="M1 5.5h8" />}
    {kind === "maximize" && <rect x="1.5" y="1.5" width="7" height="7" rx="1.25" />}
    {kind === "restore" && (
      <>
        <rect x="1.5" y="3.5" width="5" height="5" rx="1" />
        <path d="M3.5 3.5V2.75c0-.69.56-1.25 1.25-1.25h2.5c.69 0 1.25.56 1.25 1.25v2.5c0 .69-.56 1.25-1.25 1.25H6.5" />
      </>
    )}
    {kind === "close" && <path d="M1.75 1.75l6.5 6.5M8.25 1.75l-6.5 6.5" />}
  </svg>
);

const parseRgba = (value: string, context: CanvasRenderingContext2D, under: [number, number, number]): [number, number, number] => {
  context.clearRect(0, 0, 1, 1);
  context.fillStyle = `rgb(${under.join(",")})`;
  context.fillRect(0, 0, 1, 1);
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
};

const toHex = ([r, g, b]: [number, number, number]): string =>
  `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;

/** The native Windows caption overlay's appearance. Its background is fully
 *  transparent: Windows paints only the glyphs and their hover/press fills, so
 *  the buttons sit on whatever surface the layout puts in the caption zone —
 *  the header's material, a column's head, the workspace backdrop — instead
 *  of a rectangle of one sampled colour that matches none of them. The RGB
 *  under the zero alpha is the window background, the colour an older shell
 *  that refuses alpha paints instead. The glyphs take Polyth's own caption ink
 *  (--text-dim, the header's control colour), so the native overlay and the
 *  Linux buttons read the same. Canvas resolves every CSS colour syntax —
 *  hex, color-mix(), oklch — to sRGB bytes. */
const sampleTitleBarAppearance = (app: HTMLElement): DesktopTitleBarAppearance | null => {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  const appStyle = getComputedStyle(app);
  const base = parseRgba(appStyle.backgroundColor, context, [0, 0, 0]);
  // An inactive window's caption glyphs recede to the muted ink, as Windows'
  // own caption buttons and Polyth's Linux buttons do.
  const inactive = document.body.dataset.desktopFocused === "false";
  const rootStyle = getComputedStyle(document.documentElement);
  const controlInk = (inactive ? rootStyle.getPropertyValue("--muted").trim() : "") || rootStyle.getPropertyValue("--text-dim").trim();
  const symbol = parseRgba(controlInk || appStyle.color, context, base);
  // The caption band (--desktop-caption-h, resolved by the zone's own box):
  // on Windows the system's own caption height, never the header's, since
  // Electron stretches each 46 px button to the overlay's full height.
  const band = document.querySelector<HTMLElement>(".desktop-caption-zone")?.getBoundingClientRect().height
    || Number.parseFloat(getComputedStyle(document.body).getPropertyValue("--desktop-titlebar-h"));
  return {
    color: `${toHex(base)}00`,
    symbolColor: toHex(symbol),
    height: Number.isFinite(band) && band > 0 ? Math.round(band) : 52,
  };
};

/** What the caption controls need from the shell: the main window's full
 *  bridge, or a second window's own small one (secondWindowPreload.ts). */
interface CaptionControlsApi {
  load(): Promise<{ settings: DesktopChromeSettings; platform: string; state: DesktopWindowState }>;
  onSettingsChanged(listener: (settings: DesktopChromeSettings) => void): () => void;
  onWindowState(listener: (state: DesktopWindowState) => void): () => void;
  windowAction(action: DesktopWindowAction): Promise<DesktopWindowState>;
  setTitleBarAppearance(appearance: DesktopTitleBarAppearance): Promise<void>;
  syncCaptionControls?(band: number): Promise<DesktopCaptionGeometry | null>;
}

const mainWindowCaptionApi = (api: PolythDesktopApi): CaptionControlsApi => ({
  load: () => Promise.all([api.getSettings(), api.getInfo(), api.getWindowState()])
    .then(([settings, info, state]) => ({ settings, platform: info.platform, state })),
  onSettingsChanged: (listener) => api.onSettingsChanged(listener),
  onWindowState: (listener) => api.onWindowState(listener),
  windowAction: (action) => api.windowAction(action),
  setTitleBarAppearance: (appearance) => api.setTitleBarAppearance(appearance),
  // An older shell has no caption sync; the zone keeps its fixed width there.
  ...(api.syncCaptionControls ? { syncCaptionControls: (band: number) => api.syncCaptionControls!(band) } : {}),
});

const secondWindowCaptionApi = (api: PolythDesktopWindowApi): CaptionControlsApi => ({
  load: () => api.getChrome(),
  onSettingsChanged: (listener) => api.onSettingsChanged(listener),
  onWindowState: (listener) => api.onWindowState(listener),
  windowAction: (action) => api.windowAction(action),
  setTitleBarAppearance: (appearance) => api.setTitleBarAppearance(appearance),
  syncCaptionControls: (band) => api.syncCaptionControls(band),
});

/** Windows draws its own caption buttons (Window Controls Overlay). Keep its
 *  glyphs in Polyth's caption ink across theme, glass, density, and zoom
 *  changes. Renders nothing. */
function NativeTitleBarSync({ api }: { api: CaptionControlsApi }) {
  useEffect(() => {
    let frame = 0;
    let last = "";
    // A shell that predates transparent overlays rejects the colour itself
    // (main's validator accepted only #rrggbb): it gets the window background
    // instead of keeping the old colour, and once that is what took, only
    // that. Any other failure (a reload, a closing window) retries later.
    let opaqueOnly = false;
    const send = (appearance: DesktopTitleBarAppearance, key: string) => {
      const opaque = { ...appearance, color: appearance.color.slice(0, 7) };
      const sent = opaqueOnly
        ? api.setTitleBarAppearance(opaque)
        : api.setTitleBarAppearance(appearance).catch((error: unknown) => {
          if (!/Invalid title bar colors/.test(String(error))) throw error;
          return api.setTitleBarAppearance(opaque).then(() => { opaqueOnly = true; });
        });
      return sent.catch(() => { if (last === key) last = ""; });
    };
    const sync = () => {
      frame = 0;
      const app = document.querySelector<HTMLElement>(".app");
      if (!app) return;
      const appearance = sampleTitleBarAppearance(app);
      if (!appearance) return;
      const key = JSON.stringify(appearance);
      if (key === last) return;
      last = key;
      void send(appearance, key);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
    const attributes = new MutationObserver(schedule);
    attributes.observe(document.documentElement, { attributes: true });
    attributes.observe(document.body, { attributes: true });
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    window.addEventListener("polyth:theme", schedule);
    window.addEventListener("resize", schedule);
    scheme.addEventListener("change", schedule);
    schedule();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      attributes.disconnect();
      window.removeEventListener("polyth:theme", schedule);
      window.removeEventListener("resize", schedule);
      scheme.removeEventListener("change", schedule);
    };
  }, [api]);
  return null;
}

/** macOS: the traffic lights are the OS's own and do not scale with page
 *  zoom, while the header band does. Main centres them on the band in DIP and
 *  reports where they landed; the caption zone takes that real extent instead
 *  of a fixed 86 px that was wrong at any zoom but 100 %. Renders nothing. */
function MacCaptionSync({ api }: { api: CaptionControlsApi }) {
  useEffect(() => {
    const syncControls = api.syncCaptionControls;
    if (!syncControls) return undefined;
    let frame = 0;
    let last = "";
    let live = true;
    const sync = () => {
      frame = 0;
      const measured = document.querySelector<HTMLElement>(".desktop-caption-zone")?.getBoundingClientRect().height
        || Number.parseFloat(getComputedStyle(document.body).getPropertyValue("--desktop-titlebar-h"));
      // Before styles apply the band is the title bar's own 52 px.
      const band = Number.isFinite(measured) && measured > 0 ? measured : 52;
      // Zoom changes the DIP the band covers without changing its CSS height.
      const key = `${Math.round(band)}@${window.devicePixelRatio}`;
      if (key === last) return;
      last = key;
      void syncControls.call(api, Math.round(band)).then((geometry) => {
        if (live) applyMacCaptionGeometry(geometry);
      }).catch(() => { if (last === key) last = ""; });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
    const attributes = new MutationObserver(schedule);
    attributes.observe(document.body, { attributes: true, attributeFilter: ["class", "data-density", "data-desktop-fullscreen"] });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      live = false;
      if (frame) cancelAnimationFrame(frame);
      attributes.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [api]);
  return null;
}

/** The gap between the traffic lights and the first header control. */
const MAC_CAPTION_GAP = 14;

/** The caption zone's width on macOS from the lights' real extent. */
export function macCaptionInset(geometry: DesktopCaptionGeometry | null | undefined): number | null {
  if (!geometry || ![geometry.x, geometry.width].every(Number.isFinite) || geometry.width <= 0) return null;
  return Math.ceil(geometry.x + geometry.width + MAC_CAPTION_GAP);
}

const applyMacCaptionGeometry = (geometry: DesktopCaptionGeometry | null): void => {
  const inset = macCaptionInset(geometry);
  if (inset === null) document.body.style.removeProperty("--desktop-macos-titlebar-inset");
  else document.body.style.setProperty("--desktop-macos-titlebar-inset", `${inset}px`);
};

function WindowControls({ api }: { api: CaptionControlsApi }) {
  const [settings, setSettings] = useState<DesktopChromeSettings>(DEFAULTS);
  const [platform, setPlatform] = useState<string | null>(null);
  const [windowState, setWindowState] = useState<DesktopWindowState>({
    maximized: false,
    fullscreen: false,
    visible: true,
    focused: true,
  });

  useEffect(() => {
    void api.load().then(({ settings: next, platform: shellPlatform, state }) => {
      setSettings(next);
      setPlatform(shellPlatform);
      setWindowState(state);
      applyDesktopChrome(next);
      applyDesktopPlatform(shellPlatform);
    });
    const offSettings = api.onSettingsChanged((next) => {
      setSettings(next);
      applyDesktopChrome(next);
    });
    const offWindow = api.onWindowState(setWindowState);
    return () => {
      offWindow();
      offSettings();
    };
  }, [api]);

  // The caption zone's box on every platform, mounted before the platform is
  // known: styles.css sizes it once data-desktop-caption names its side.
  const zone = <div className="desktop-caption-zone" aria-hidden="true" />;
  const captionZone = typeof document === "undefined" ? zone : createPortal(zone, document.body);
  if (!platform) return captionZone;
  if (platform === "win32") return <>{captionZone}<NativeTitleBarSync api={api} /></>;
  if (platform === "darwin") return <>{captionZone}<MacCaptionSync api={api} /></>;
  if (NATIVE_CONTROL_PLATFORMS.has(platform)) return captionZone;

  const layout = desktopControlLayout(settings, windowState.systemControls);
  const minimize = (
    <button
      key="minimize"
      type="button"
      className="desktop-window-button minimize"
      aria-label={tr("desktop.window.minimizeWindow")}
      title={tr("desktop.window.minimize")}
      onClick={() => void api.windowAction("minimize")}
    >
      <CaptionGlyph kind="minimize" />
    </button>
  );
  const maximize = (
    <button
      key="maximize"
      type="button"
      className="desktop-window-button maximize"
      aria-label={windowState.maximized ? tr("desktop.window.restoreWindow") : tr("desktop.window.maximizeWindow")}
      title={windowState.maximized ? tr("desktop.window.restore") : tr("desktop.window.maximize")}
      onClick={() => void api.windowAction("toggle-maximize").then(setWindowState)}
    >
      <CaptionGlyph kind={windowState.maximized ? "restore" : "maximize"} />
    </button>
  );
  const close = (
    <button
      key="close"
      type="button"
      className="desktop-window-button close"
      aria-label={settings.closeToTray ? tr("desktop.window.hideWindowToTray") : tr("desktop.window.closeWindow")}
      title={settings.closeToTray ? tr("desktop.window.hideToTray") : tr("common.close")}
      onClick={() => void api.windowAction("close")}
    >
      <CaptionGlyph kind="close" />
    </button>
  );
  // The system's own order and set when following it; by hand, close sits
  // nearest the corner on either side.
  const byName = { minimize, maximize, close };
  const buttons = layout.buttons.map((name) => byName[name]);
  const controls = (
    <div
      className={`desktop-window-controls desktop-window-controls-${layout.side}`}
      data-controls-theme={settings.controlsTheme}
      role="group"
      aria-label={tr("desktop.window.controls")}
    >
      {buttons}
    </div>
  );
  return <>{captionZone}{typeof document === "undefined" ? controls : createPortal(controls, document.body)}</>;
}

/** The update row's own download bar: the shared Progress primitive, a narrow
 *  percent readout, and an indeterminate slide until the updater reports its
 *  first progress tick. The small update window shows the same information. */
function DownloadProgress({ percent, label }: { percent?: number; label: string }) {
  const known = typeof percent === "number" && Number.isFinite(percent);
  const clamped = known ? Math.min(100, Math.max(0, percent)) : 0;
  return (
    <div className="desktop-update-progress">
      <Progress
        className="desktop-update-progress-bar"
        value={clamped / 100}
        indeterminate={!known}
        label={label}
      />
      <span className="desktop-update-progress-percent ui-meta" aria-hidden="true">
        {known ? `${Math.floor(clamped)}%` : ""}
      </span>
    </div>
  );
}

function DesktopSettingsPage() {
  const api = desktopBridge()!;
  const [settings, setSettings] = useState(DEFAULTS);
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [update, setUpdate] = useState<DesktopUpdateState>({
    phase: "idle",
    message: tr("desktop.settings.readyToCheck"),
  });
  const [error, setError] = useState("");
  // On another server's page this computer's own choices stay out of reach
  // (apps/desktop/src/windowSurface.ts): they are in the tray menu instead.
  const remote = api.surface === "remote";
  const joins = desktopJoinsServers();

  useEffect(() => {
    void Promise.all([api.getSettings(), api.getInfo()]).then(([next, desktopInfo]) => {
      setSettings(next);
      setInfo(desktopInfo);
      applyDesktopPlatform(desktopInfo.platform);
    }).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    const offSettings = api.onSettingsChanged((next) => {
      setSettings(next);
      applyDesktopChrome(next);
    });
    let live = true;
    const offUpdate = api.onUpdateState(setUpdate);
    void api.getUpdateState?.().then((current) => { if (live) setUpdate(current); }).catch(() => {});
    return () => {
      live = false;
      offUpdate();
      offSettings();
    };
  }, [api]);

  const save = <Key extends keyof DesktopSettings>(key: Key, value: DesktopSettings[Key]) => saveMany({ [key]: value });
  const saveMany = (patch: Partial<DesktopSettings>) => {
    setError("");
    void api.setSettings(patch).then((next) => {
      setSettings(next);
      applyDesktopChrome(next);
    }).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  };

  const updateAction = () => {
    setError("");
    const work = update.phase === "available"
      ? api.downloadUpdate()
      : update.phase === "downloaded"
        ? api.installUpdate().then(() => update)
        : api.checkForUpdates();
    void work.then((next) => setUpdate(next)).catch((cause) =>
      setError(cause instanceof Error ? cause.message : String(cause)));
  };

  return (
    <div className="desktop-settings-page">
      <div className="desktop-settings-hero">
        <img className="polyth-mark" src={POLYTH_MARK_SRC} alt="" aria-hidden="true" />
        <div>
          {/* "Workstation" is the edition's name, the same in every language. */}
          <strong>{info?.edition === "workstation" ? "Polyth Desktop · Workstation" : "Polyth Desktop"}</strong>
          <span>{tr("desktop.settings.heroBody")}</span>
        </div>
        <span className="tag">{info?.platform ?? tr("desktop.settings.platformFallback")} {info?.arch ?? ""}</span>
      </div>
      {api.servers && (
        <Row
          label={tr("desktop.settings.server")}
          hint={remote ? tr("desktop.settings.serverRemoteHint") : tr("desktop.settings.serverLocalHint")}
          itemId="desktop.server"
        >
          <div className="desktop-update-action">
            <span className="tag" dir="auto">{info?.server?.kind === "local" || !info?.server ? tr("desktop.servers.thisComputer") : info.server.label}</span>
            {joins && <Button size="sm" variant="primary" onClick={() => joinDesktopServer()}>{tr("nativeconnections.joinServer")}</Button>}
            <Button size="sm" onClick={() => void api.servers?.list()}>{tr("desktop.settings.serverManage")}</Button>
          </div>
        </Row>
      )}
      <Row
        label={tr("desktop.settings.closeToTray")}
        hint={tr("desktop.settings.closeToTrayHint")}
        itemId="desktop.closeToTray"
      >
        <Toggle on={settings.closeToTray} onChange={(value) => save("closeToTray", value)} label={tr("desktop.settings.closeToTray")} />
      </Row>
      {/* macOS traffic lights and the Windows caption overlay are the
          operating system's own; only Linux draws Polyth's buttons. */}
      {info && !NATIVE_CONTROL_PLATFORMS.has(info.platform) && (
        <>
          <Row
            label={tr("desktop.settings.windowButtons")}
            hint={tr("desktop.settings.windowButtonsHint")}
            itemId="desktop.controlsPosition"
          >
            <Seg
              value={settings.controlsFollowSystem ? "system" : settings.controlsPosition}
              options={[
                // "Auto" follows the desktop's own button layout; a shell
                // older than that setting offers only the two sides.
                ...(typeof settings.controlsFollowSystem === "boolean" ? [["system", tr("settings.pages.auto")] as [string, string]] : []),
                ["left", tr("settings.pages.promptNavigatorSideLeft")],
                ["right", tr("settings.pages.promptNavigatorSideRight")],
              ]}
              onChange={(value) => {
                if (value === "system") save("controlsFollowSystem", true);
                else saveMany({ controlsPosition: value === "left" ? "left" : "right", controlsFollowSystem: false });
              }}
            />
          </Row>
          <Row
            label={tr("desktop.settings.buttonTheme")}
            hint={tr("desktop.settings.buttonThemeHint")}
            itemId="desktop.controlsTheme"
          >
            <Seg
              value={settings.controlsTheme}
              options={[["system", tr("settings.pages.auto")], ["dark", tr("settings.pages.dark")], ["light", tr("settings.pages.light")]]}
              onChange={(value) => save("controlsTheme", value)}
            />
          </Row>
        </>
      )}
      <Row label={tr("desktop.settings.startHidden")} hint={tr("desktop.settings.startHiddenHint")} itemId="desktop.startMinimized">
        <Toggle on={settings.startMinimized} onChange={(value) => save("startMinimized", value)} label={tr("desktop.settings.startHidden")} />
      </Row>
      {info?.canLaunchAtLogin && (
        <Row label={tr("desktop.settings.launchAtLogin")} hint={tr("desktop.settings.launchAtLoginHint")} itemId="desktop.launchAtLogin">
          <Toggle on={settings.launchAtLogin} onChange={(value) => save("launchAtLogin", value)} label={tr("desktop.settings.launchAtLogin")} />
        </Row>
      )}
      <Row
        label={tr("desktop.settings.keepAwake")}
        hint={tr("desktop.settings.keepAwakeHint")}
        itemId="desktop.keepAwake"
      >
        <Toggle on={settings.keepAwake} onChange={(value) => save("keepAwake", value)} label={tr("desktop.settings.keepAwake")} />
      </Row>
      {settings.keepAwake && settings.keepAwakeMode !== undefined && (
        <Row
          label={tr("desktop.settings.keepAwakeWhen")}
          hint={settings.keepAwakeMode === "working"
            ? tr("desktop.settings.keepAwakeWorkingHint")
            : tr("desktop.settings.keepAwakeAlwaysHint")}
          itemId="desktop.keepAwakeMode"
        >
          <Seg
            value={settings.keepAwakeMode}
            options={[["working", tr("desktop.settings.keepAwakeWorking")], ["always", tr("settings.pages.statusBarAlways")]]}
            onChange={(value) => save("keepAwakeMode", value)}
          />
        </Row>
      )}
      {remote ? (
        <ReadonlyRow
          label={tr("desktop.settings.automaticUpdates")}
          hint={tr("desktop.settings.remoteTrayHint")}
          value={settings.automaticUpdates ? tr("desktop.settings.valueOn") : tr("desktop.settings.valueOff")}
          itemId="desktop.automaticUpdates"
        />
      ) : (
        <Row
          label={tr("desktop.settings.automaticUpdates")}
          hint={tr("desktop.settings.automaticUpdatesHint")}
          itemId="desktop.automaticUpdates"
        >
          <Toggle on={settings.automaticUpdates} onChange={(value) => save("automaticUpdates", value)} label={tr("desktop.settings.automaticUpdates")} />
        </Row>
      )}
      {remote ? null : info?.macLegacyUpdates || info?.stableOnlyUpdates ? (
        <ReadonlyRow
          label={tr("desktop.settings.updateChannel")}
          hint={tr(info.edition === "workstation" ? "desktop.settings.updateChannelWorkstationHint" : "desktop.settings.updateChannelLegacyHint")}
          value={tr("desktop.settings.channelStable")}
          itemId="desktop.updateChannel"
        />
      ) : (
        <Row
          label={tr("desktop.settings.updateChannel")}
          hint={tr(UPDATE_CHANNEL_HINTS[shownUpdateChannel(settings.updateChannel)])}
          itemId="desktop.updateChannel"
        >
          <Seg value={shownUpdateChannel(settings.updateChannel)} options={UPDATE_CHANNEL_OPTIONS()} onChange={(value) => save("updateChannel", value)} label={tr("desktop.settings.updateChannel")} />
        </Row>
      )}
      <Row
        label={tr("desktop.settings.lowResource")}
        hint={tr("desktop.settings.lowResourceHint")}
        itemId="desktop.lowResourceMode"
      >
        <Toggle on={settings.lowResourceMode} onChange={(value) => save("lowResourceMode", value)} label={tr("desktop.settings.lowResource")} />
      </Row>
      <Row
        label={tr("desktop.settings.softwareRendering")}
        hint={tr("desktop.settings.softwareRenderingHint")}
        itemId="desktop.softwareRendering"
      >
        <Toggle on={settings.softwareRendering} onChange={(value) => save("softwareRendering", value)} label={tr("desktop.settings.softwareRendering")} />
      </Row>
      <Row
        label={tr("desktop.settings.reduceMotion")}
        hint={tr("desktop.settings.reduceMotionHint")}
        itemId="desktop.reduceAnimations"
      >
        <Toggle on={settings.reduceAnimations} onChange={(value) => save("reduceAnimations", value)} label={tr("desktop.settings.reduceMotion")} />
      </Row>
      <Row
        label={tr("desktop.settings.updateStatus")}
        hint={update.phase === "downloading"
          ? <div className="desktop-update-status"><span>{update.message}</span><DownloadProgress percent={update.percent} label={update.message || tr("desktop.settings.updateStatus")} /></div>
          : update.message}
        itemId="desktop.updates"
      >
        <div className="desktop-update-action">
          {update.phase !== "downloading" && (
            <Button
              size="sm"
              busy={update.phase === "checking" || update.phase === "installing"}
              disabled={update.phase === "checking" || update.phase === "installing" || update.phase === "disabled"}
              onClick={updateAction}
            >
              {update.phase === "available"
                ? update.version ? tr("desktop.settings.downloadVersion", { version: update.version }) : tr("desktop.settings.downloadUpdate")
                : update.phase === "downloaded"
                  ? tr("desktop.settings.restartInstall")
                  : update.phase === "checking"
                    ? tr("desktop.settings.checking")
                    : update.phase === "installing"
                      ? tr("desktop.settings.installing")
                      : tr("desktop.settings.checkNow")}
            </Button>
          )}
        </div>
      </Row>
      {!remote && (
        <>
          <Row label={tr("desktop.settings.polythData")} hint={info?.dataDir ?? tr("desktop.settings.loadingPaths")} itemId="desktop.data">
            <Button size="sm" onClick={() => void api.openDataFolder()}>{tr("desktop.settings.openFolder")}</Button>
          </Row>
          <Row label={tr("desktop.settings.desktopLog")} hint={info?.logPath ?? tr("desktop.settings.loadingLogPath")}>
            <Button
              size="sm"
              disabled={!info}
              onClick={() => { if (info) void api.revealPath(info.logPath); }}
            >
              {tr("desktop.settings.revealLog")}
            </Button>
          </Row>
        </>
      )}
      <Row label={tr("desktop.settings.versions")}>
        <span className="mono">Polyth {info?.appVersion ?? "…"} · OpenCode {info?.opencodeVersion ?? "…"}</span>
      </Row>
      <Row label={tr("desktop.settings.trayIntegration")}>
        <span className={`tag ${info?.trayAvailable ? "connected" : ""}`}>{info?.trayAvailable ? tr("desktop.settings.trayReady") : tr("desktop.settings.trayUnavailable")}</span>
      </Row>
      <Row label={tr("desktop.settings.quit")} hint={tr("desktop.settings.quitHint")} itemId="desktop.quit">
        <Button
          size="sm"
          variant="danger"
          onClick={() => void confirmAlert(tr("desktop.settings.quitBody"), {
            title: tr("desktop.settings.quitTitle"),
            confirmLabel: tr("desktop.settings.quit"),
            destructive: true,
          }).then((confirmed) => {
            if (confirmed) void api.quit();
          })}
        >
          {tr("desktop.settings.quit")}
        </Button>
      </Row>
      {error && <div className="form-error" role="alert">{error}</div>}
    </div>
  );
}

/**
 * The main process asked for the join dialog (menu, tray, hub, another server's
 * page): Settings → Spaces opens on it, prefilled when it was given an address.
 * The request is read once; main validated it and the dialog validates it again.
 */
export async function openJoinFromMain(api: PolythDesktopApi): Promise<void> {
  const take = api.servers?.takeJoinRequest;
  if (!take || api.surface !== "local") return;
  try {
    const request = await take();
    if (!request) return;
    openSettingsPage(SPACES_SETTINGS_PAGE, { sectionId: "join", ...(request.input ? { input: request.input } : {}) });
  } catch { /* an older main process has no request to take */ }
}

/** Native menu items run the same shell commands as the keymap and palette. */
const DESKTOP_COMMANDS: Readonly<Record<DesktopCommand, string>> = {
  "open-settings": "cmd.settings",
  "new-session": "cmd.new",
  "search-sessions": "cmd.search",
  "command-palette": "cmd.palette",
  "report-bug": REPORT_BUG_COMMAND,
  "join-server": "",
};

export function installDesktopIntegration(): () => void {
  const api = desktopBridge();
  if (!api) return () => {};
  const captionApi = mainWindowCaptionApi(api);
  markDesktopApp(true);
  void Promise.all([api.getSettings(), api.getInfo(), api.getWindowState()]).then(([next, desktopInfo, state]) => {
    applyDesktopChrome(next);
    applyDesktopPlatform(desktopInfo.platform);
    applyWindowState(state);
  });
  const offWindowState = api.onWindowState(applyWindowState);
  // The Windows overlay can trade sides (a mirrored system UI) or resize.
  const overlay = windowControlsOverlay();
  overlay?.addEventListener?.("geometrychange", applyCaptionSide);
  const offCommand = api.onCommand((command: DesktopCommand) => {
    if (command === "join-server") { void openJoinFromMain(api); return; }
    runCommand(DESKTOP_COMMANDS[command]);
  });
  // A request left while the window moved to this computer's shell.
  void openJoinFromMain(api);
  const unregisterMigrationNotice = registerSlot(
    "app.layers",
    "desktop.server-migration",
    () => <DesktopServerMigrationNotice />,
    1_000,
  );
  const unregisterControls = registerSlot(
    "app.window.controls",
    "desktop.window-controls",
    () => <WindowControls api={captionApi} />,
    1_000,
  );
  // Desktop chrome like the window controls: portaled into <body>, so it shows
  // in every shell mode wherever the header is mounted.
  const unregisterUpdateNotice = registerSlot(
    "app.window.controls",
    "desktop.update-notice",
    () => <DesktopUpdateNotice />,
    1_001,
  );
  const uninstallKeepAwake = installDesktopKeepAwake(api);
  const uninstallServerZones = installServerZones(api, {
    get: () => getState().projectRegistry,
    subscribe: subscribeStore,
  });
  const unregisterSettings = registerSlot(
    "settings.pages",
    "desktop",
    () => <DesktopSettingsPage />,
    90,
    {
      label: tr("desktop.settings.pageLabel"),
      group: "System",
      icon: "▣",
      pageId: "desktop",
      settingsItems: [
        ...(api.servers ? [{ id: "desktop.server", pageId: "desktop", label: tr("desktop.settings.server"), keywords: ["servers", "client", "connect", "remote", "polyth link", "switch"], focusTarget: "desktop.server" }] : []),
        { id: "desktop.closeToTray", pageId: "desktop", label: tr("desktop.settings.closeToTray"), keywords: ["background", "system tray"], focusTarget: "desktop.closeToTray" },
        { id: "desktop.controlsPosition", pageId: "desktop", label: tr("desktop.settings.windowButtonPosition"), keywords: ["titlebar", "left", "right"], focusTarget: "desktop.controlsPosition" },
        { id: "desktop.controlsTheme", pageId: "desktop", label: tr("desktop.settings.windowButtonTheme"), keywords: ["titlebar", "light", "dark", "auto"], focusTarget: "desktop.controlsTheme" },
        { id: "desktop.startMinimized", pageId: "desktop", label: tr("desktop.settings.startHidden"), keywords: ["launch", "tray", "minimize"], focusTarget: "desktop.startMinimized" },
        { id: "desktop.launchAtLogin", pageId: "desktop", label: tr("desktop.settings.launchAtLogin"), keywords: ["startup", "autostart", "boot"], focusTarget: "desktop.launchAtLogin" },
        { id: "desktop.keepAwake", pageId: "desktop", label: tr("desktop.settings.keepAwake"), keywords: ["sleep", "suspend", "background", "coffee", "caffeinate"], focusTarget: "desktop.keepAwake" },
        { id: "desktop.keepAwakeMode", pageId: "desktop", label: tr("desktop.settings.keepAwakeWhen"), keywords: ["sleep", "agents", "working", "always"], focusTarget: "desktop.keepAwakeMode" },
        { id: "desktop.lowResourceMode", pageId: "desktop", label: tr("desktop.settings.lowResource"), keywords: ["memory", "cpu", "performance", "old device"], focusTarget: "desktop.lowResourceMode" },
        { id: "desktop.softwareRendering", pageId: "desktop", label: tr("desktop.settings.softwareRendering"), keywords: ["gpu", "hardware acceleration", "graphics driver", "glitch"], focusTarget: "desktop.softwareRendering" },
        { id: "desktop.reduceAnimations", pageId: "desktop", label: tr("desktop.settings.reduceMotion"), keywords: ["motion", "animation", "accessibility"], focusTarget: "desktop.reduceAnimations" },
        { id: "desktop.updates", pageId: "desktop", label: tr("desktop.settings.desktopUpdates"), keywords: ["github", "release", "automatic"], focusTarget: "desktop.updates" },
        { id: "desktop.data", pageId: "desktop", label: tr("desktop.settings.polythDataFolder"), keywords: ["native", "file manager"], focusTarget: "desktop.data" },
        { id: "desktop.quit", pageId: "desktop", label: tr("desktop.settings.quit"), keywords: ["exit", "stop", "tray"], focusTarget: "desktop.quit" },
      ],
    },
  );
  return () => {
    uninstallKeepAwake();
    uninstallServerZones();
    offCommand();
    offWindowState();
    overlay?.removeEventListener?.("geometrychange", applyCaptionSide);
    unregisterSettings();
    unregisterUpdateNotice();
    unregisterMigrationNotice();
    unregisterControls();
    clearWindowState();
    markDesktopApp(false);
    delete document.body.dataset.desktopPlatform;
  };
}

/** A Desktop second window (`window=chat|pane`): the main window's chrome —
 *  hidden title bar, caption controls in the page's header — through the
 *  window's own small bridge. Nothing else of the desktop integration (settings
 *  page, commands, keep-awake, updates) runs here: those belong to the main
 *  window, whose bridge this window does not have. */
export function installDesktopWindowChrome(): () => void {
  const api = desktopWindowBridge();
  if (!api) return () => {};
  const captionApi = secondWindowCaptionApi(api);
  markDesktopApp(true);
  let live = true;
  void captionApi.load().then(({ settings, platform, state }) => {
    if (!live) return;
    applyDesktopChrome(settings);
    applyDesktopPlatform(platform);
    applyWindowState(state);
  }).catch(() => { /* a closing window */ });
  const offWindowState = captionApi.onWindowState(applyWindowState);
  const offSettings = captionApi.onSettingsChanged(applyDesktopChrome);
  const overlay = windowControlsOverlay();
  overlay?.addEventListener?.("geometrychange", applyCaptionSide);
  const unregisterControls = registerSlot(
    "app.window.controls",
    "desktop.window-controls",
    () => <WindowControls api={captionApi} />,
    1_000,
  );
  return () => {
    live = false;
    offWindowState();
    offSettings();
    overlay?.removeEventListener?.("geometrychange", applyCaptionSide);
    unregisterControls();
    clearWindowState();
    markDesktopApp(false);
    delete document.body.dataset.desktopPlatform;
  };
}
