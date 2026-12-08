// The phone's full-height layers (the Navigator, the Workspace and the package
// it remembers) open from their buttons through here. With the keyboard up,
// the keyboard goes down first and the layer slides in once it has: drawn over
// a leaving keyboard, the layer was laid out in the keyboard-short frame and
// Chat re-laid itself out under its glass while it arrived. A swipe cannot
// wait for the finger, so it takes the keyboard down as it starts instead
// (PhoneShellSwipes.tsx). Either way Chat does not ride the keyboard down in
// front of the person first: what the keyboard would move dips out and comes
// back at rest (keyboardDip.ts), so the keyboard and the layer are the only
// two things that travel.
import { setRailPlugin, setSidebarOpen } from "../../store.ts";
import { hideMobileWorkspaceHome } from "../../mobileWorkspaceNavigation.ts";
import { afterKeyboardClosed, releaseKeyboard } from "../../mobileViewport.ts";
import { dipChatUnderKeyboard } from "../../keyboardDip.ts";

let cancelPending: (() => void) | null = null;

/** Run `open` once the keyboard is down (at once, synchronously, when it is
 *  not up). A newer request while the keyboard is still leaving replaces a
 *  pending one: two taps, or the Navigator and then the Workspace, never
 *  open both. */
export function openPhoneLayer(open: () => void): void {
  cancelPending?.();
  dipChatUnderKeyboard();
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

/** A swipe that pulls a layer in over Chat: the keyboard goes down as the
 *  finger claims the touch, and Chat dips under it the same way. */
export function releaseKeyboardForLayer(): void {
  dipChatUnderKeyboard();
  releaseKeyboard();
}
