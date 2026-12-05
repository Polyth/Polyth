// The phone's full-height layers (the Navigator, the Workspace and the package
// it remembers) open from their buttons through here. With the keyboard up,
// the keyboard goes down first and the layer slides in once it has: drawn over
// a leaving keyboard, the layer was laid out in the keyboard-short frame and
// Chat re-laid itself out under its glass while it arrived. A swipe cannot
// wait for the finger, so it takes the keyboard down as it starts instead
// (PhoneShellSwipes.tsx).
import { setRailPlugin, setSidebarOpen } from "../../store.ts";
import { hideMobileWorkspaceHome } from "../../mobileWorkspaceNavigation.ts";
import { afterKeyboardClosed } from "../../mobileViewport.ts";

let cancelPending: (() => void) | null = null;

/** Run `open` once the keyboard is down (at once, synchronously, when it is
 *  not up). A newer request while the keyboard is still leaving replaces a
 *  pending one: two taps, or the Navigator and then the Workspace, never
 *  open both. */
export function openPhoneLayer(open: () => void): void {
  cancelPending?.();
  cancelPending = afterKeyboardClosed(() => {
    cancelPending = null;
    open();
  });
}

export function openPhoneNavigator(): void {
  openPhoneLayer(() => {
    hideMobileWorkspaceHome();
    setRailPlugin(null);
    setSidebarOpen(true);
  });
}
