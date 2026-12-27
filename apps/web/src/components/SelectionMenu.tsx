// Selection quick actions: select transcript text and a
// floating mini-menu appears — Quote in reply (markdown-quotes into the
// composer), New session (the quote becomes a fresh session's draft; nothing
// is sent), and Copy. Buttons act on mousedown so the selection is still
// alive when the handler runs; scrolling the timeline hides the menu instead
// of chasing the selection rect. Touch and pen selections (and the phone
// shell before any pointer is seen) get SelectionStrip instead: the same actions
// as signs under the words, clear of the finger and the OS selection callout.
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { clampMenuPosition, isCopyShortcut, isEditableTarget, selectionSurface } from "../selectionActions.ts";
import { quoteSelectionInComposer, SelectionCommandsContext, startSessionFromSelection, type SelectionCommands } from "../selectionCommands.ts";
import { useShellMode } from "../responsiveShell.ts";
import { copyText } from "../utils.ts";
import { useTimelineProjectId, useTimelineSessionId } from "../timelineSession.ts";
import { snapshotSelection, type SelectionSnapshot } from "../selectionSnapshot.ts";
import { tr } from "../i18n/index.ts";
import { Button } from "./ui/index.ts";
import { isImeComposing } from "./input/editorCore.ts";
import SelectionStrip from "./SelectionStrip.tsx";
import { useSelectionActionContributions } from "./selectionContributions.ts";

const MENU_W = 270;
const MENU_H = 34;

interface MenuState {
  /** Horizontal centre of the selection; the toolbar's real width places it. */
  centre: number;
  x: number;
  y: number;
  text: string;
  /** The element the selected words are in. */
  words: Element;
  snapshot: SelectionSnapshot;
}

// The pointer type of the latest press decides the surface, so a touch laptop
// gets the strip for a finger selection and the toolbar for a mouse drag.
let lastPointerType: string | null = null;
const pointerListeners = new Set<() => void>();

function onPointerDown(e: PointerEvent): void {
  if (e.pointerType === lastPointerType) return;
  lastPointerType = e.pointerType;
  for (const listener of pointerListeners) listener();
}

function subscribePointerType(listener: () => void): () => void {
  if (pointerListeners.size === 0) {
    document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  }
  pointerListeners.add(listener);
  return () => {
    pointerListeners.delete(listener);
    if (pointerListeners.size === 0) {
      document.removeEventListener("pointerdown", onPointerDown, { capture: true });
    }
  };
}

export default function SelectionMenu({ container, commands: own }: {
  container: React.RefObject<HTMLDivElement | null>;
  /** A conversation other than the chat timeline: its own quote and "new". */
  commands?: SelectionCommands;
}) {
  const around = useContext(SelectionCommandsContext);
  const commands = own ?? around;
  const shellMode = useShellMode();
  const pointerType = useSyncExternalStore(subscribePointerType, () => lastPointerType, () => null);
  return selectionSurface(shellMode, pointerType) === "strip"
    ? <SelectionStrip container={container} {...(commands ? { commands } : {})} />
    : <FloatingSelectionMenu container={container} {...(commands ? { commands } : {})} />;
}

function FloatingSelectionMenu({ container, commands }: {
  container: React.RefObject<HTMLDivElement | null>;
  commands?: SelectionCommands;
}) {
  const projectId = useTimelineProjectId();
  const sessionId = useTimelineSessionId();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [flash, setFlash] = useState("");
  const toolbarRef = useRef<HTMLDivElement>(null);
  const contributions = useSelectionActionContributions();
  // Package actions make the toolbar wider than the host's own three.
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !menu) return;
    const width = toolbar.offsetWidth;
    toolbar.style.left = `${clampMenuPosition(menu.centre - width / 2, menu.y, width, MENU_H, window.innerWidth, window.innerHeight).x}px`;
  });

  const compute = useCallback(() => {
    const el = container.current;
    const sel = document.getSelection();
    if (!el || !sel || sel.isCollapsed || sel.rangeCount === 0) return setMenu(null);
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const host = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    if (!host || !el.contains(host)) return setMenu(null);
    const text = sel.toString().trim();
    if (!text) return setMenu(null);
    const rect = range.getBoundingClientRect();
    const pos = clampMenuPosition(
      rect.left + rect.width / 2 - MENU_W / 2, rect.top - MENU_H - 10,
      MENU_W, MENU_H, window.innerWidth, window.innerHeight,
    );
    setMenu({ centre: rect.left + rect.width / 2, x: pos.x, y: pos.y, text, words: host, snapshot: snapshotSelection(range, text) });
  }, [container]);

  useEffect(() => {
    // mouseup/keyup catch drag- and Shift+Arrow-selections once they settle;
    // selectionchange only hides (a live drag would thrash the position).
    const settle = () => setTimeout(compute, 0);
    const onSelectionChange = () => {
      const sel = document.getSelection();
      if (!sel || sel.isCollapsed) setMenu(null);
    };
    const hide = () => setMenu(null);
    const el = container.current;
    document.addEventListener("mouseup", settle);
    document.addEventListener("keyup", settle);
    document.addEventListener("selectionchange", onSelectionChange);
    el?.addEventListener("scroll", hide);
    return () => {
      document.removeEventListener("mouseup", settle);
      document.removeEventListener("keyup", settle);
      document.removeEventListener("selectionchange", onSelectionChange);
      el?.removeEventListener("scroll", hide);
    };
  }, [compute, container]);

  const copySelection = useCallback(async (text: string) => {
    const ok = await copyText(text);
    setFlash(ok ? tr("selectionmenu.copied") : tr("selectionmenu.copyFailed"));
    setTimeout(() => { setFlash(""); setMenu(null); }, 900);
  }, []);

  // Cmd/Ctrl+C copies the menu's selection too. Static transcript text has no
  // editing context of its own, so on a non-Latin layout (Ukrainian "с") the
  // browser or desktop menu may not recognise the chord; the keydown is
  // matched by physical key and the same copy as the button runs.
  const menuText = menu?.text;
  useEffect(() => {
    if (menuText === undefined) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e) || !isCopyShortcut(e) || isEditableTarget(e.target as Element | null)) return;
      e.preventDefault();
      void copySelection(menuText);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menuText, copySelection]);

  if (!menu) return null;

  const dismiss = () => {
    document.getSelection()?.removeAllRanges();
    setMenu(null);
  };

  // Clear the page selection first: the quote then focuses the composer, and
  // a later removeAllRanges must not take that focus back.
  const quote = () => {
    const { text } = menu;
    dismiss();
    if (commands) commands.quote?.(text);
    else quoteSelectionInComposer(text);
  };
  const openWhole = commands?.whole?.at(menu.words);

  // The surface's own "new" (a new conversation with an agent), or Chat's
  // new session with the quote as its draft.
  const startNew = commands
    ? commands.startNew && { label: commands.startNew.label, title: commands.startNew.title, disabled: false, run: commands.startNew.run }
    : {
        label: tr("selectionmenu.newSession"),
        title: tr("selectionmenu.startANewSessionWithThisSelection"),
        disabled: !projectId,
        run: (text: string) => { if (projectId) startSessionFromSelection(projectId, text); },
      };
  const runNew = () => {
    if (!startNew || startNew.disabled) return;
    const { text } = menu;
    dismiss();
    startNew.run(text);
  };

  const actionContext = { ...menu.snapshot, sessionId: sessionId ?? null, projectId: projectId ?? null };
  // Package actions are about a chat's transcript (`session.selection.actions`):
  // a surface with its own commands is not one, and gets none of them.
  const shownContributions = commands ? [] : contributions.filter((entry) => entry.available(actionContext));
  const runContribution = (entry: (typeof contributions)[number]) => {
    void entry.run(actionContext);
    dismiss();
  };

  return (
    <div
      ref={toolbarRef}
      className="selection-menu"
      role="toolbar"
      aria-label={tr("selectionmenu.selectionActions")}
      style={{ left: menu.x, top: menu.y }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {flash
        ? <span className="selection-menu-flash">{flash}</span>
        : (
          <>
            {commands?.quote !== null && <Button size="sm" variant="ghost" title={tr("selectionmenu.quoteTheSelectionInTheComposer")} onClick={quote}>{tr("selectionmenu.quoteInReply")}</Button>}
            {startNew && <Button size="sm" variant="ghost" title={startNew.title} onClick={runNew} disabled={startNew.disabled}>{startNew.label}</Button>}
            <Button size="sm" variant="ghost" title={tr("selectionmenu.copyTheSelection")} onClick={() => void copySelection(menu.text)}>{tr("common.copy")}</Button>
            {shownContributions.map((entry) => (
              <Button key={entry.id} size="sm" variant="ghost" title={entry.title} onClick={() => runContribution(entry)}>{entry.label}</Button>
            ))}
            {openWhole && (
              <Button size="sm" variant="ghost" onClick={(event) => { openWhole(event.currentTarget, menu.text); dismiss(); }}>{commands!.whole!.label}</Button>
            )}
          </>
        )}
    </div>
  );
}
