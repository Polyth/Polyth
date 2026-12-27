// The actions of a touch selection: the phone take on the desktop selection
// toolbar (SelectionMenu.tsx). A strip of signs stands beside the words, where
// the finger is: under the end of the selection and past the OS callout, which
// only the installed app can leave out (systemSelectionMenu.ts). First what is done with the words (quote, copy, share
// where the platform has a share sheet), then what leads elsewhere (something
// new started from them, the whole chat behind them). Actions of packages come
// under the signs with their names: nobody knows their signs yet.
//
// The strip follows the words as they scroll and steps aside while the handles
// move. A tap on it can collapse the selection before its click lands on some
// engines, so it keeps its own copy of the text and ignores selection changes
// while a finger is on it or an action is still running.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { besideSelection, type SelectionLines } from "../selectionActions.ts";
import { quoteSelectionInComposer, startSessionFromSelection, type SelectionCommands } from "../selectionCommands.ts";
import { keepSystemMenuAway, systemMenuKeptAway } from "../systemSelectionMenu.ts";
import { scheduleSurfaceExit } from "../motionPresence.ts";
import { errorFeedback, selectionFeedback, successFeedback, tapFeedback } from "../haptics.ts";
import { copyText } from "../utils.ts";
import { useStore } from "../store.ts";
import { useTimelineSessionId } from "../timelineSession.ts";
import { snapshotSelection, type SelectionSnapshot } from "../selectionSnapshot.ts";
import { tr } from "../i18n/index.ts";
import { isImeComposing } from "./input/editorCore.ts";
import { useSelectionActionContributions } from "./selectionContributions.ts";
import {
  CheckIcon,
  CopyIcon,
  ExpandIcon,
  Icon,
  NewChatIcon,
  QuoteIcon,
  ShareIcon,
  VisuallyHidden,
  type LucideIcon,
} from "./ui/index.ts";
import "./SelectionStrip.css";

/** Quiet time before a fresh selection summons the strip (long-press settle). */
const SETTLE_MS = 140;
/** How long a tap on the strip keeps selection changes from closing it. */
const HOLD_RELEASE_MS = 350;
/** Copy outcome stays on screen this long before the strip leaves. */
const COPY_FLASH_MS = 900;
/** The strip comes back once the handles have rested this long. */
const REST_MS = 260;

interface StripView {
  text: string;
  phase: "open" | "closing";
}

interface StripAction {
  key: string;
  icon: LucideIcon;
  label: string;
  title: string;
  run: (from: HTMLElement) => void;
  disabled?: boolean;
  state?: "done" | "failed" | undefined;
}

function readSelection(container: HTMLElement | null): string | null {
  const sel = document.getSelection();
  if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const node = sel.getRangeAt(0).commonAncestorContainer;
  const host = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (!host || !container.contains(host)) return null;
  return sel.toString().trim() || null;
}

/** The element the selected words are in. */
function selectedIn(): Element | null {
  const sel = document.getSelection();
  const node = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).commonAncestorContainer : null;
  return !node || node.nodeType === Node.ELEMENT_NODE ? node as Element | null : node.parentElement;
}

/** The lines the selection begins and ends on; null when nothing is drawn. */
function selectedLines(): SelectionLines | null {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const rects = [...sel.getRangeAt(0).getClientRects()].filter(({ width, height }) => width > 0 && height > 0);
  const last = rects.at(-1);
  return last ? { first: rects[0]!, last } : null;
}

/** The strip's own copy of the selection: a tap can collapse the real one. */
function readSnapshot(text: string): SelectionSnapshot | null {
  const sel = document.getSelection();
  return sel && sel.rangeCount > 0 && !sel.isCollapsed ? snapshotSelection(sel.getRangeAt(0), text) : null;
}

function clearSelection(): void {
  document.getSelection()?.removeAllRanges();
}

export default function SelectionStrip({ container, commands }: {
  container: React.RefObject<HTMLDivElement | null>;
  /** A conversation other than the chat timeline: its own quote and "new". */
  commands?: SelectionCommands;
}) {
  const projectId = useStore((s) => s.activeProjectId);
  const sessionId = useTimelineSessionId();
  const contributions = useSelectionActionContributions();
  const [view, setView] = useState<StripView | null>(null);
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const openRef = useRef(false);
  const holdRef = useRef(false);
  const busyRef = useRef(false);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const frame = useRef(0);
  const cancelExit = useRef<(() => void) | null>(null);
  const textRef = useRef("");
  const snapshotRef = useRef<SelectionSnapshot | null>(null);
  const wordsRef = useRef<Element | null>(null);
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  // The strip's place is written straight to it: a scroll moves it every frame.
  const place = useCallback(() => {
    const strip = stripRef.current;
    const lines = selectedLines();
    if (!strip || !lines || !container.current) return;
    const area = strip.parentElement!.getBoundingClientRect();
    const rtl = !!wordsRef.current && getComputedStyle(wordsRef.current).direction === "rtl";
    const at = besideSelection(lines, { width: strip.offsetWidth, height: strip.offsetHeight }, area, container.current.getBoundingClientRect(), { rtl, callout: !systemMenuKeptAway() });
    strip.toggleAttribute("data-away", !at);
    if (!at) return;
    strip.style.left = `${at.x}px`;
    strip.style.top = `${at.y - area.top}px`;
  }, [container]);

  useEffect(() => keepSystemMenuAway(() => container.current), [container]);

  const close = useCallback(() => {
    clearTimeout(settleTimer.current);
    cancelAnimationFrame(frame.current);
    if (!openRef.current) return;
    openRef.current = false;
    setView((v) => (v ? { ...v, phase: "closing" } : v));
    cancelExit.current?.();
    cancelExit.current = scheduleSurfaceExit(() => {
      cancelExit.current = null;
      setView(null);
      setCopied(null);
    });
  }, []);

  const open = useCallback((text: string) => {
    cancelExit.current?.();
    cancelExit.current = null;
    textRef.current = text;
    snapshotRef.current = readSnapshot(text) ?? snapshotRef.current;
    wordsRef.current = selectedIn() ?? wordsRef.current;
    if (!openRef.current) {
      openRef.current = true;
      setCopied(null);
      selectionFeedback();
    }
    setView((v) => (v?.phase === "open" && v.text === text ? v : { text, phase: "open" }));
  }, []);

  useEffect(() => {
    const sync = () => {
      if (holdRef.current || busyRef.current) return;
      const text = readSelection(container.current);
      if (!text) return close();
      if (openRef.current) {
        // The same words chosen elsewhere, or the same event told again.
        if (text === textRef.current) return place();
        // Handles are moving: out of their way until they rest.
        stripRef.current?.setAttribute("data-moving", "");
        clearTimeout(settleTimer.current);
        settleTimer.current = setTimeout(() => {
          stripRef.current?.removeAttribute("data-moving");
          place();
        }, REST_MS);
        cancelAnimationFrame(frame.current);
        frame.current = requestAnimationFrame(() => open(text));
        return;
      }
      clearTimeout(settleTimer.current);
      settleTimer.current = setTimeout(() => {
        if (holdRef.current || busyRef.current) return;
        const settled = readSelection(container.current);
        if (settled) open(settled);
      }, SETTLE_MS);
    };
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key !== "Escape" || !openRef.current) return;
      close();
      clearSelection();
    };
    document.addEventListener("selectionchange", sync);
    document.addEventListener("keydown", onKey);
    // A selection that already exists when the strip mounts (surface switch).
    sync();
    return () => {
      document.removeEventListener("selectionchange", sync);
      document.removeEventListener("keydown", onKey);
    };
  }, [close, container, open, place]);

  const opened = view?.phase === "open";
  useLayoutEffect(() => {
    if (!opened) return;
    place();
    let due = 0;
    const follow = () => {
      cancelAnimationFrame(due);
      due = requestAnimationFrame(place);
    };
    document.addEventListener("scroll", follow, { capture: true, passive: true });
    window.addEventListener("resize", follow);
    return () => {
      cancelAnimationFrame(due);
      document.removeEventListener("scroll", follow, { capture: true });
      window.removeEventListener("resize", follow);
    };
  }, [opened, place]);

  useEffect(() => () => {
    clearTimeout(settleTimer.current);
    clearTimeout(holdTimer.current);
    clearTimeout(flashTimer.current);
    cancelAnimationFrame(frame.current);
    cancelExit.current?.();
  }, []);

  if (!view) return null;

  const finish = () => {
    close();
    clearSelection();
  };

  // A tap may have collapsed the selection underneath the strip; once the
  // finger has been gone long enough for its click, follow the real selection.
  const releaseHold = () => {
    clearTimeout(holdTimer.current);
    holdTimer.current = setTimeout(() => {
      holdRef.current = false;
      if (openRef.current && !busyRef.current && !readSelection(container.current)) close();
    }, HOLD_RELEASE_MS);
  };

  // Clear the selection first: the quote then focuses the composer (inside
  // this tap, so the keyboard rises), and nothing afterwards takes it back.
  const quote = () => {
    tapFeedback();
    const text = textRef.current;
    finish();
    if (commands) commands.quote?.(text);
    else quoteSelectionInComposer(text);
  };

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
    tapFeedback();
    const text = textRef.current;
    finish();
    startNew.run(text);
  };

  const copy = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    const ok = await copyText(textRef.current);
    if (ok) successFeedback();
    else errorFeedback();
    setCopied(ok ? "ok" : "failed");
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => {
      busyRef.current = false;
      finish();
    }, COPY_FLASH_MS);
  };

  const share = async () => {
    if (busyRef.current || !canShare) return;
    busyRef.current = true;
    tapFeedback();
    try {
      await navigator.share({ text: textRef.current });
      busyRef.current = false;
      finish();
    } catch {
      // Dismissing the share sheet is not an error; keep the strip while the
      // selection is still there.
      busyRef.current = false;
      if (!readSelection(container.current)) close();
    }
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (view.phase !== "open") return;
    // Like the desktop toolbar's mousedown guard: the strip never takes focus
    // or starts a selection of its own.
    e.preventDefault();
    clearTimeout(holdTimer.current);
    holdRef.current = true;
  };

  const openWhole = wordsRef.current && commands?.whole?.at(wordsRef.current);
  // They are about a chat's transcript: a surface with its own commands gets none.
  const actionContext = {
    text: textRef.current,
    markdown: snapshotRef.current?.markdown ?? textRef.current,
    eventSeq: snapshotRef.current?.eventSeq ?? null,
    messageRole: snapshotRef.current?.messageRole ?? null,
    sessionId: sessionId ?? null,
    projectId: projectId ?? null,
  };
  const named = commands ? [] : contributions.filter((entry) => entry.available(actionContext));

  const here: StripAction[] = [
    ...(commands?.quote === null ? [] : [{
      key: "quote",
      icon: QuoteIcon,
      label: tr("selectionmenu.quote"),
      title: tr("selectionmenu.quoteTheSelectionInTheComposer"),
      run: quote,
    }]),
    {
      key: "copy",
      icon: copied === "ok" ? CheckIcon : CopyIcon,
      label: copied === "ok"
        ? tr("selectionmenu.copiedLabel")
        : copied === "failed" ? tr("selectionmenu.copyFailed") : tr("common.copy"),
      title: tr("selectionmenu.copyTheSelection"),
      run: () => void copy(),
      state: copied === "ok" ? "done" : copied === "failed" ? "failed" : undefined,
    },
    ...(canShare ? [{
      key: "share",
      icon: ShareIcon,
      label: tr("selectionmenu.share"),
      title: tr("selectionmenu.shareTheSelection"),
      run: () => void share(),
    }] : []),
  ];
  const elsewhere: StripAction[] = [
    ...(startNew ? [{
      key: "session",
      icon: NewChatIcon,
      label: startNew.label,
      title: startNew.title,
      run: runNew,
      disabled: startNew.disabled,
    }] : []),
    ...(openWhole ? [{
      key: "whole",
      icon: ExpandIcon,
      label: commands!.whole!.label,
      title: commands!.whole!.label,
      run: (from: HTMLElement) => {
        tapFeedback();
        // It grows out of this sign, so it is asked while the sign still stands.
        openWhole(from, textRef.current);
        finish();
      },
    }] : []),
  ];
  const sign = (action: StripAction) => (
    <button
      key={action.key} type="button" data-action={action.key} data-state={action.state} aria-label={action.label} title={action.title}
      disabled={action.disabled} onClick={(e) => action.run(e.currentTarget)}
    ><Icon icon={action.icon} size="md" /></button>
  );

  return createPortal(
    <div className="selection-strip-frame">
      <div
        ref={stripRef}
        className="selection-strip"
        role="toolbar"
        aria-label={tr("selectionmenu.selectionActions")}
        data-phase={view.phase}
        onPointerDown={onPointerDown}
        onPointerUp={releaseHold}
        onPointerCancel={releaseHold}
        onMouseDown={(e) => e.preventDefault()}
      >
        <div className="selection-strip-signs">
          {here.map(sign)}
          {elsewhere.length > 0 && <span className="selection-strip-rule" aria-hidden="true" />}
          {elsewhere.map(sign)}
        </div>
        {named.map((entry) => (
          <button
            key={entry.id} type="button" className="selection-strip-named" title={entry.title}
            onClick={() => {
              tapFeedback();
              void entry.run(actionContext);
              finish();
            }}
          ><Icon icon={entry.icon} size="md" /><span>{entry.label}</span></button>
        ))}
        <VisuallyHidden>
          <span aria-live="polite">
            {copied === "ok" ? tr("selectionmenu.copied") : copied === "failed" ? tr("selectionmenu.copyFailed") : ""}
          </span>
        </VisuallyHidden>
      </div>
    </div>,
    document.body,
  );
}
