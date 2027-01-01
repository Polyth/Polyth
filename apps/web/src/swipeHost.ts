// Whether Polyth's own navigation swipes (phone shell, package Back, tablet
// drawer, phone Settings) may run at all in this host.
//
// The phone shell's edge and surface swipes exist only in the installed app.
// Opened in a phone browser, the same drag belongs to the browser first: Safari
// and Chrome claim a drag that starts at the screen edge to navigate back, and
// the app can neither see the outcome nor keep the two apart. When the host
// already owns that gesture, Polyth stands down entirely rather than fighting
// it for the touch. The installed Capacitor app owns its gestures, so swipes
// stay there.
//
// A coarse-pointer web host is a browser whose native gesture the page cannot
// pre-empt. Desktop and fine-pointer browsers keep the tablet drawer's swipe
// (there is no competing system gesture).
//
// The installed app is recognised by either of its own signals:
// `isNativeMobile()` (a live Capacitor bridge) or the `PolythMobile` token the
// app appends to every WebView request (capacitor.config.ts `appendUserAgent`).
// The bridge alone is not enough on Android: Capacitor scopes its bridge
// script and `androidBridge` to the bundled `https://localhost` origin, so the
// shell the app loads from its Polyth Link loopback (`http://127.0.0.1:<port>`)
// reports the web platform there, and every swipe was off in the Android app.
// The token is an unaudited client claim, which is enough here: it can only
// turn swipes back on, never grant anything.
import { isNativeMobile } from "@polyth/mobile/runtime";
import { shellOf } from "./clientUserAgent.ts";

/** A touch-capable host — the browser gesture layer that conflicts with ours. */
const COARSE_POINTER_QUERY = "(any-pointer: coarse)";

/**
 * Whether this host has its own touch gesture over the screen edge. True in
 * every coarse-pointer web browser, false in the installed app and on a
 * fine-pointer desktop browser.
 */
export function hostOwnsEdgeGestures(input: {
  nativeApp: boolean;
  coarsePointer: boolean;
}): boolean {
  return !input.nativeApp && input.coarsePointer;
}

/**
 * Whether the page runs inside the installed phone app: a native Capacitor
 * bridge, or the app's own user-agent token where the bridge is not exposed
 * (Android's Link loopback page).
 */
export function installedPhoneApp(input: {
  nativePlatform: boolean;
  userAgent: string;
}): boolean {
  return input.nativePlatform || shellOf(input.userAgent)?.kind === "mobile";
}

function coarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(COARSE_POINTER_QUERY).matches;
}

function userAgent(): string {
  return typeof navigator === "undefined" ? "" : navigator.userAgent ?? "";
}

/** Is this page the installed phone app, right now? */
export const inPhoneApp = (): boolean =>
  installedPhoneApp({ nativePlatform: isNativeMobile(), userAgent: userAgent() });

/** Live host capability at the moment a gesture would start. */
export function swipeGesturesAvailable(): boolean {
  return !hostOwnsEdgeGestures({ nativeApp: inPhoneApp(), coarsePointer: coarsePointer() });
}
