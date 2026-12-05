// The "Comment" layer over a ```page block: a click on an element of the live
// page makes a numbered note about that element. The page runs in a frame the
// host cannot touch, so everything known about an element comes from the
// block's inspector and is shown as plain text.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { MarkdownFenceElement, MarkdownFenceLayerProps, WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { addMark, marksOf, markNumber, withSource, type ReviewElementRef, type ReviewSource } from "../src/shared.ts";
import { CommentPopover } from "./CommentPopover.tsx";
import { newMarkId, updateDraft, type ReviewTarget } from "./draftStore.ts";
import { getMode, isCoarsePointer, isTypingTarget, setMode, useMode, useReview } from "./modeState.ts";
import { ensureWatch, hashText, syncReview, type SyncResult } from "./sync.ts";

const POPOVER_WIDTH = 288;
const BADGE_STEP = 26;

/** "button “Save changes”": what an element is, for a person. Plain text. */
export function elementLabel(element: Pick<ReviewElementRef, "tag" | "role" | "text">): string {
  const what = element.role || element.tag;
  return element.text ? `${what} “${element.text}”` : what;
}

export function createPageLayer(host: WebPackageHost) {
  const report = (result: SyncResult) => {
    if (!result.ok) host.errors.show?.(tr("visualreview.error.attach", { reason: result.reason }));
  };

  return function PageLayer({ input, active, exit, inspector }: MarkdownFenceLayerProps) {
    const projectId = input.context.projectId;
    const sessionId = input.context.sessionId ?? null;
    const target = useMemo<ReviewTarget | null>(() => (projectId ? { projectId, sessionId } : null), [projectId, sessionId]);
    const sourceId = useMemo(() => `page:${input.from ?? hashText(input.content)}`, [input.from, input.content]);
    const review = useReview(target);
    const mode = useMode();
    const rootRef = useRef<HTMLDivElement | null>(null);
    const [hover, setHover] = useState<MarkdownFenceElement | null>(null);
    const [found, setFound] = useState<Readonly<Record<string, MarkdownFenceElement | null>>>({});
    const [width, setWidth] = useState(0);
    const marks = useMemo(() => marksOf(review.draft, sourceId), [review.draft, sourceId]);
    const selected = marks.find((mark) => mark.id === mode.selected) ?? null;
    const paths = useMemo(() => [...new Set(marks.flatMap((mark) => (mark.element ? [mark.element.path] : [])))], [marks]);
    const pathsKey = paths.join("\n");

    useEffect(() => {
      if (target) ensureWatch(host, target);
    }, [target]);

    // Where the marked elements are now. Asked again whenever the page says
    // its layout moved, and when the layer itself changes size.
    const asked = useRef(0);
    const refresh = useCallback(() => {
      const root = rootRef.current;
      if (root) setWidth(root.clientWidth);
      if (!inspector || paths.length === 0) { setFound((known) => (Object.keys(known).length === 0 ? known : {})); return; }
      const turn = ++asked.current;
      void inspector.locate(paths).then((elements) => {
        if (turn !== asked.current) return;
        setFound(Object.fromEntries(paths.map((path, index) => [path, elements[index] ?? null])));
      });
    }, [inspector, pathsKey]);
    useEffect(() => {
      refresh();
      let frame = 0;
      const later = () => {
        if (frame) return;
        frame = requestAnimationFrame(() => { frame = 0; refresh(); });
      };
      const off = inspector?.subscribe(later);
      const root = rootRef.current;
      const observer = root && typeof ResizeObserver !== "undefined" ? new ResizeObserver(later) : null;
      if (root) observer?.observe(root);
      return () => {
        off?.();
        observer?.disconnect();
        if (frame) cancelAnimationFrame(frame);
      };
    }, [refresh, inspector]);

    useEffect(() => {
      if (!active) setHover(null);
    }, [active]);

    // The review left with the message (its marks went away while no comment
    // was open): the mode is over too, and the page takes clicks again.
    const before = useRef({ count: marks.length, open: mode.selected !== null });
    useEffect(() => {
      const was = before.current;
      before.current = { count: marks.length, open: mode.selected !== null };
      if (active && was.count > 0 && marks.length === 0 && !was.open) exit();
    }, [marks.length, mode.selected, active, exit]);

    const settle = useCallback(() => {
      // The composer is right under the block: the draft follows every change.
      if (target) void syncReview(host, target).then(report);
    }, [target]);

    const pointOf = (event: { clientX: number; clientY: number }) => {
      const box = rootRef.current!.getBoundingClientRect();
      return { x: event.clientX - box.left, y: event.clientY - box.top };
    };
    const hovering = useRef(0);
    const pending = useRef<{ x: number; y: number } | null>(null);
    const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "touch" || !inspector) return;
      const waiting = pending.current !== null;
      pending.current = pointOf(event);
      if (waiting) return;
      requestAnimationFrame(() => {
        const point = pending.current;
        pending.current = null;
        if (!point) return;
        const turn = ++hovering.current;
        void inspector.elementAt(point.x, point.y).then((element) => {
          if (turn === hovering.current) setHover(element);
        });
      });
    };
    const onClick = (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!inspector || !target) return;
      const point = pointOf(event);
      hovering.current += 1;
      setHover(null);
      void inspector.elementAt(point.x, point.y).then((element) => {
        if (!element) return;
        const id = newMarkId();
        const source: ReviewSource = { id: sourceId, kind: "page", name: input.title, ...(input.from ? { path: input.from } : {}) };
        const ref: ReviewElementRef = { path: element.path, tag: element.tag, ...(element.role ? { role: element.role } : {}), ...(element.text ? { text: element.text } : {}) };
        const next = updateDraft(target, (draft) => {
          const sourced = withSource(draft, source);
          const added = addMark(sourced, { id, sourceId, comment: "", element: ref });
          return added === sourced ? draft : added;
        });
        if (!next.draft.marks.some((mark) => mark.id === id)) return;
        setFound((known) => ({ ...known, [element.path]: element }));
        setMode({ selected: id, fresh: id });
      });
    };

    // Escape closes an open comment of this block, then leaves the mode.
    const mine = selected !== null;
    useEffect(() => {
      if (!active && !mine) return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.isComposing || isTypingTarget(event.target)) return;
        if (mine && getMode().selected) { event.stopPropagation(); setMode({ selected: null, fresh: null }); settle(); return; }
        if (active) { event.stopPropagation(); exit(); }
      };
      document.addEventListener("keydown", onKeyDown, true);
      return () => document.removeEventListener("keydown", onKeyDown, true);
    }, [active, mine, exit, settle]);

    if (!target) return null;
    // While a comment is open the box is its element's; the pointer names
    // other elements only when nothing is being written.
    const naming = selected ? null : hover;
    const shown = selected?.element ? found[selected.element.path] ?? null : hover;
    const stacked = new Map<string, number>();
    const popStyle = ((): CSSProperties => {
      const box = selected?.element ? found[selected.element.path] : null;
      const room = Math.max(0, width - POPOVER_WIDTH);
      return box
        ? { left: Math.max(0, Math.min(box.rect.x, room)), top: Math.max(0, box.rect.y + box.rect.height + 12) }
        : { left: 0, top: 0 };
    })();
    return (
      <div ref={rootRef} className="vr-page" data-active={active ? "" : undefined}>
        {active && (
          <div
            className="vr-page-surface"
            onPointerMove={onPointerMove}
            onPointerLeave={() => { hovering.current += 1; pending.current = null; setHover(null); }}
            onClick={onClick}
          />
        )}
        {shown && (
          <div className="vr-page-box" data-low={shown.rect.y < 28 ? "" : undefined} style={{ left: shown.rect.x - 3, top: shown.rect.y - 3, width: shown.rect.width + 6, height: shown.rect.height + 6 }}>
            {naming && <span className="vr-page-box-label">{elementLabel(naming)}</span>}
          </div>
        )}
        {marks.map((mark) => {
          const box = mark.element ? found[mark.element.path] : null;
          if (!box) return null;
          const step = stacked.get(box.path) ?? 0;
          stacked.set(box.path, step + 1);
          const number = markNumber(review.draft, mark.id);
          return (
            <button
              key={mark.id}
              type="button"
              className="vr-badge"
              aria-pressed={mark.id === mode.selected}
              aria-label={tr("visualreview.comment.label", { number })}
              style={{ left: Math.max(11, box.rect.x - 5 + step * BADGE_STEP), top: Math.max(11, box.rect.y - 3) }}
              onClick={() => setMode({ selected: mark.id === mode.selected ? null : mark.id, fresh: null })}
            >
              {number}
            </button>
          );
        })}
        {active && marks.length === 0 && !hover && (
          <p className="vr-hint">{tr(isCoarsePointer() ? "visualreview.hint.pageTouch" : "visualreview.hint.page")}</p>
        )}
        {selected?.element && (
          <CommentPopover
            key={selected.id}
            target={target}
            markId={selected.id}
            detail={elementLabel(selected.element)}
            className="vr-pop--anchored"
            style={popStyle}
            onSettled={settle}
          />
        )}
      </div>
    );
  };
}
