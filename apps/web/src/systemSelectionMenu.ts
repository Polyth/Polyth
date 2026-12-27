// The system's own menu over selected words (Copy, Look Up, Translate). A page
// cannot take it away, so in a browser it stands next to SelectionStrip. The
// installed phone app can: the page tells it which touch begins a selection
// that has the strip, and the app leaves its menu out for that one
// (PolythWebView in SceneDelegate.swift, PolythSelectionMenu.java).
//
// It is one switch and nothing comes back. It is on only for the words of a
// conversation: a text field keeps the system menu, since Paste is only there.
// The app turns it off for every new document, and an older app has no channel.

type Tell = (own: boolean) => void;

const FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

function channel(): Tell | null {
  const host = globalThis as {
    webkit?: { messageHandlers?: { polythSelectionMenu?: { postMessage(own: boolean): void } } };
    polythSelectionMenu?: { own(own: boolean): void };
  };
  const ios = host.webkit?.messageHandlers?.polythSelectionMenu;
  if (ios) return (own) => ios.postMessage(own);
  const android = host.polythSelectionMenu;
  return android ? (own) => android.own(own) : null;
}

/** Whether the app keeps its menu away, so the strip needs no room for it. */
export const systemMenuKeptAway = (): boolean => channel() !== null;

type Conversation = () => HTMLElement | null;
const conversations = new Set<Conversation>();
let said = false;

function tell(own: boolean): void {
  said = own;
  channel()?.(own);
}

const elementOf = (node: EventTarget | null): Element | null =>
  !(node instanceof Node) ? null : node instanceof Element ? node : node.parentElement;

const conversationOf = (element: Element | null): HTMLElement | null => {
  for (const conversation of conversations) {
    const box = conversation();
    if (element && box?.contains(element)) return box;
  }
  return null;
};

/** The touch comes well before the menu does, so this answer is there in time. */
function onPointerDown(event: PointerEvent): void {
  const touched = elementOf(event.target);
  tell(event.pointerType !== "mouse" && conversationOf(touched) !== null && !touched?.closest(FIELD));
}

/** Words selected without a touch the page saw: its first one, or a moved handle. */
function onSelectionChange(): void {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) return;
  const box = conversationOf(elementOf(selection.anchorNode));
  const field = document.activeElement?.closest(FIELD);
  const own = box !== null && !(field && box.contains(field));
  if (own !== said) tell(own);
}

/** While the strip serves this conversation, its words have no system menu in the app. */
export function keepSystemMenuAway(conversation: Conversation): () => void {
  if (!systemMenuKeptAway()) return () => undefined;
  if (conversations.size === 0) {
    document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    document.addEventListener("selectionchange", onSelectionChange);
  }
  conversations.add(conversation);
  return () => {
    conversations.delete(conversation);
    if (conversations.size > 0) return;
    document.removeEventListener("pointerdown", onPointerDown, { capture: true });
    document.removeEventListener("selectionchange", onSelectionChange);
    tell(false);
  };
}
