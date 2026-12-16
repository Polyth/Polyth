// The app icon choice (Settings → Appearance → App icon). One setting, applied
// where this window lives:
//   desktop app  the window, taskbar/dock and tray icon (main process owns it)
//   phone app    the home-screen icon (native plugin PolythAppIcon)
//   browser      the tab icon (favicon) of a server install
// It is a property of the device, so it stays out of the synced account
// appearance. The browser keeps it in localStorage; the desktop app and the
// phone OS are the source of truth for theirs and the page adopts their answer.
import { nativeAppIcon, nativeAppIconAvailable, setNativeAppIcon } from "@polyth/mobile/native";
import { desktopBridge } from "./desktopBridge.ts";

export type AppIconChoice = "original" | "flat" | "mono";
export const APP_ICON_CHOICES: readonly AppIconChoice[] = ["original", "flat", "mono"];

const STORAGE_KEY = "polyth.appIcon.v1";

export function parseAppIcon(value: unknown): AppIconChoice | null {
  return value === "original" || value === "flat" || value === "mono" ? value : null;
}

function readStored(): AppIconChoice {
  try { return parseAppIcon(localStorage.getItem(STORAGE_KEY)) ?? "original"; } catch { return "original"; }
}

let current: AppIconChoice = readStored();
const listeners = new Set<() => void>();

export const getAppIcon = (): AppIconChoice => current;

export function subscribeAppIcon(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Where the choice takes effect, for the row's hint. */
export type AppIconSurface = "desktop" | "mobile" | "browser";
export function appIconSurface(): AppIconSurface {
  if (desktopBridge()) return "desktop";
  if (nativeAppIconAvailable()) return "mobile";
  return "browser";
}

function commit(next: AppIconChoice): void {
  if (next === current) return;
  current = next;
  try { localStorage.setItem(STORAGE_KEY, next); } catch { /* private mode: the choice lasts for this page */ }
  void applyFavicon();
  for (const listener of [...listeners]) listener();
}

export function setAppIcon(next: AppIconChoice): void {
  commit(next);
  const desktop = desktopBridge();
  if (desktop) void desktop.setSettings({ appIcon: next }).catch(() => undefined);
  if (nativeAppIconAvailable()) {
    void setNativeAppIcon(next).then((shown) => { if (shown) commit(shown); }).catch(() => undefined);
  }
}

// ---- tab icon ----

/** The page's own inline favicon (index.html), kept to restore "original". */
let originalHref: string | null = null;
let faviconRun = 0;

async function applyFavicon(): Promise<void> {
  if (typeof document === "undefined") return;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  originalHref ??= link.getAttribute("href");
  const run = ++faviconRun;
  let href = originalHref;
  if (current !== "original") {
    // The alternative artwork is only loaded for a person who picked it.
    const icons = await import("./appIconFavicons.ts");
    if (run !== faviconRun) return;
    if (current === "flat") href = icons.FLAT_FAVICON;
    else href = prefersDark() ? icons.MONO_WHITE_FAVICON : icons.MONO_INK_FAVICON;
  }
  if (href && link.getAttribute("href") !== href) link.setAttribute("href", href);
}

const prefersDark = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
  && window.matchMedia("(prefers-color-scheme: dark)").matches;

let started = false;

/** Apply the saved choice to the tab icon and adopt the desktop app's or the
 *  phone OS's own answer. Safe to call more than once. */
export function startAppIcon(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  void applyFavicon();
  // The mono tab icon follows the browser's light/dark theme.
  if (typeof window.matchMedia === "function") {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (current === "mono") void applyFavicon();
    });
  }
  const desktop = desktopBridge();
  if (desktop) {
    void desktop.getSettings().then((settings) => {
      const icon = parseAppIcon(settings.appIcon);
      if (icon) commit(icon);
    }).catch(() => undefined);
    desktop.onSettingsChanged((settings) => {
      const icon = parseAppIcon(settings.appIcon);
      if (icon) commit(icon);
    });
  }
  if (nativeAppIconAvailable()) {
    void nativeAppIcon().then((icon) => { if (icon) commit(icon); }).catch(() => undefined);
  }
}
