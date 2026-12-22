import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { focusUnlessKeyboardHeld } from "../../mobileViewport.ts";
import { isImeComposing } from "../input/editorCore.ts";

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "OS", "CapsLock", "Fn", "FnLock", "AltGraph", "Hyper", "Super"]);

/** How long after a press or key inside the menu a new dialog still counts as raised by it. */
const NESTED_DIALOG_WINDOW_MS = 1500;

interface DismissibleMenuOptions {
  open: boolean;
  menuRef: RefObject<HTMLElement | null>;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** A passive menu (a selection toolbar over an editor) leaves focus where it
   *  is: it does not take focus on open, any key typed outside it dismisses it
   *  and still reaches its target, and dismissal only returns focus when focus
   *  had moved into the menu. Keyboard users open the focused variant instead. */
  passive?: boolean;
  /** Where focus returns on dismissal when it is not the click trigger —
   *  e.g. a context-menu opened from a row returns focus to the row. */
  restoreRef?: RefObject<HTMLElement | null>;
  /** A side submenu drawn outside `menuRef`: it is part of the menu for
   *  outside presses and dialogs, and arrow keys cycle within it. */
  submenuRef?: RefObject<HTMLElement | null>;
}

/** Shared menu interaction contract: outside press (seen in the capture phase,
 * so no ancestor's stopPropagation can swallow it), Escape and a window blur
 * dismiss, focus returns to the opener, and arrow/Home/End navigation cycles
 * menu items (see `passive` for menus that must not take focus). Neither focus move happens while a writing surface holds the
 * software keyboard for a touch (the composer): the menu is then operated by taps. */
export function useDismissibleMenu({
  open,
  menuRef,
  triggerRef,
  onClose,
  passive = false,
  restoreRef,
  submenuRef,
}: DismissibleMenuOptions): (event: ReactKeyboardEvent<HTMLElement>) => void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    if (!passive) {
      requestAnimationFrame(() =>
        focusUnlessKeyboardHeld(menuRef.current?.querySelector<HTMLElement>('[role^="menuitem"]')));
    }
    const inside = (node: Node | null) =>
      !!menuRef.current?.contains(node) || !!submenuRef?.current?.contains(node);
    const close = () => {
      const focusInside = inside(document.activeElement);
      onCloseRef.current();
      if (passive && !focusInside) return;
      requestAnimationFrame(() => focusUnlessKeyboardHeld(restoreRef?.current ?? triggerRef.current));
    };
    // Dialogs render through a body portal and sit outside the menu DOM, but
    // a dialog opened *from* the menu (a confirmation, a picker) is still a
    // nested surface: it owns dismissal, so an outside press in it must not
    // unmount it as if the parent menu were the target. Only dialogs that
    // appeared after the menu opened are nested. A dialog that was already on
    // screen is an ordinary surface hosting the menu — the Settings dialog,
    // the phone Navigator, or the package window a click-anchored context menu
    // portals its trigger out of — so a press elsewhere in it dismisses, even
    // though the portaled trigger is not one of its DOM descendants.
    const dialogsAtOpen = new WeakSet<Element>();
    for (const dialog of document.querySelectorAll('[role="dialog"]')) dialogsAtOpen.add(dialog);
    const inNestedDialog = (target: EventTarget | null) => {
      const dialog = (target as Element | null)?.closest?.('[role="dialog"]');
      return !!dialog && !dialogsAtOpen.has(dialog)
        && !(triggerRef.current && dialog.contains(triggerRef.current));
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (inside(target) || triggerRef.current?.contains(target)) return;
      if (inNestedDialog(event.target)) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (passive && event.key !== "Escape") {
        // Typing into the surface under the menu dismisses it; the key itself
        // is left alone so it still reaches the editor.
        if (MODIFIER_KEYS.has(event.key)) return;
        if (inside(event.target as Node)) return;
        onCloseRef.current();
        return;
      }
      if (event.key !== "Escape") return;
      if (inNestedDialog(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    // Switching to another application leaves the window without a pointer or
    // key event to dismiss on, so the menu used to stay open behind whatever
    // the user did next and the first click on it only closed the menu.
    const onWindowBlur = () => close();
    // A dialog that appears while the menu is open is nested only when the
    // person just used the menu (a stay-open row or catalog that raised a
    // confirmation). One raised from elsewhere (the bug-report hotkey, a
    // notification, a native menu command) is an unrelated surface: the menu
    // closes beneath it instead of floating over the dialog. Focus is left on
    // the dialog, so this path never restores focus to the trigger.
    let lastMenuUse = Number.NEGATIVE_INFINITY;
    const noteMenuUse = (event: Event) => {
      if (inside(event.target as Node)) lastMenuUse = performance.now();
    };
    const isLiveDialog = (node: Node): boolean => {
      if (node.nodeType !== 1) return false;
      const element = node as Element;
      const dialogs = element.matches('[role="dialog"]') ? [element] : [...element.querySelectorAll('[role="dialog"]')];
      return dialogs.some((dialog) =>
        dialog.getAttribute("aria-hidden") !== "true" && !dialog.hasAttribute("inert")
        && !inside(dialog) && !dialog.contains(triggerRef.current));
    };
    const observer = typeof MutationObserver === "function"
      ? new MutationObserver((records) => {
        if (performance.now() - lastMenuUse < NESTED_DIALOG_WINDOW_MS) return;
        if (records.some((record) => [...record.addedNodes].some(isLiveDialog))) onCloseRef.current();
      })
      : null;
    observer?.observe(document.body, { childList: true });
    // Capture phase: a surface that stops its own presses from bubbling (the
    // Settings dialog does, so the scrim behind it does not close it) must not
    // keep a menu opened inside it from seeing an outside press.
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("pointerdown", noteMenuUse, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("keydown", noteMenuUse, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      observer?.disconnect();
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("pointerdown", noteMenuUse, true);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("keydown", noteMenuUse, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [passive, menuRef, open, restoreRef, submenuRef, triggerRef]);

  return (event) => {
    if ((event.target as Element | null)?.closest?.("input, textarea, select, [contenteditable='true']")) return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const surface = submenuRef?.current?.contains(event.target as Node) ? submenuRef.current : menuRef.current;
    const items = [...(surface?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLElement);
    const index =
      event.key === "Home" ? 0
      : event.key === "End" ? items.length - 1
      : current < 0 ? (event.key === "ArrowDown" ? 0 : items.length - 1)
      : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[index]?.focus();
  };
}
