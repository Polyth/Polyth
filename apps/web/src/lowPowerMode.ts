// Battery saving on the phone (iOS Low Power Mode, Android Battery Saver), as
// reported by the native app shell (apps/mobile nativeBridge.ts). Browsers
// expose no such signal, so nothing changes there.
//
// While it is on, <html> carries data-low-power="true" and the entrances that
// stutter under a throttled CPU appear at once instead of animating in. The
// phone Navigator is the first: its toolbar and list arrive on staggered
// delays, and on a battery-saving phone the toolbar showed alone for a moment
// before the list followed. This is narrower than reduced motion: exits,
// swipes and every other motion keep playing.

/** Sets or clears `data-low-power` on <html>. Written only when the value
 *  changes: an attribute on the root restyles the whole app. */
export function setNativeLowPowerMode(enabled: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const current = root.dataset.lowPower === "true";
  if (current === enabled) return;
  if (enabled) root.dataset.lowPower = "true";
  else delete root.dataset.lowPower;
}
