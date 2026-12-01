// The "Comment" mode of the host image viewer: marks drawn over the picture
// (pin, area, ellipse, polygon), one numbered comment each, and the controls
// that hand the review to the message draft.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import type { MediaViewerContext, MediaViewerMode, MediaViewerModeProps, WebMediaItem, WebPackageHost, WebPageElement } from "@polyth/web-sdk";
import { Button, IconButton, UndoIcon } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  REVIEW_MAX_POLYGON_POINTS,
  addMark,
  boxFromCorners,
  marksOf,
  markNumber,
  normalizeShape,
  removeMark,
  shapeAnchor,
  shapeBounds,
  withSource,
  type ReviewElementRef,
  type ReviewPoint,
  type ReviewShape,
  type ReviewSource,
} from "../src/shared.ts";
import { CommentPopover } from "./CommentPopover.tsx";
import { getReview, newMarkId, updateDraft, type ReviewTarget } from "./draftStore.ts";
import { EllipseGlyph, MarkGlyph, PolygonGlyph } from "./glyphs.tsx";
import { getMode, isCoarsePointer, isTypingTarget, resetMode, setMode, undoLast, useMode, useNarrow, useReview, type MarkTool } from "./modeState.ts";
import { startsCommenting } from "./PageAction.tsx";
import { elementLabel } from "./PageLayer.tsx";
import { imageSize } from "./renderMarked.ts";
import { ensureWatch, syncReview, type SyncResult } from "./sync.ts";
import { elementAtPoint, elementBox, elementRefOf, elementShape, webPageOf } from "./webPages.ts";

type HostIcon = ComponentProps<typeof IconButton>["icon"];

/** A press that moves less than this is a click, not a drag. */
const DRAG_SLOP = 8;
/** A click this close to a polygon's first corner closes it. */
const CLOSE_SLOP = 14;
const POPOVER_WIDTH = 288;

const targetOf = (context: MediaViewerContext): ReviewTarget | null =>
  context.projectId ? { projectId: context.projectId, sessionId: context.sessionId } : null;

/** A project file behind a host URL, when the URL names one. */
function pathOf(url: string): string | undefined {
  try {
    const path = new URL(url, location.href).searchParams.get("path");
    return path && path.length <= 1000 ? path : undefined;
  } catch {
    return undefined;
  }
}

const shapeLabel = (shape: ReviewShape): string => tr(`visualreview.shape.${shape.kind}`);

function Outline({ shape, state }: { shape: ReviewShape; state?: "selected" | "draft" }) {
  if (shape.kind === "pin") return null;
  const cls = `vr-shape${state ? ` vr-shape--${state}` : ""}`;
  if (shape.kind === "rect") {
    const props = { x: shape.x, y: shape.y, width: shape.w, height: shape.h };
    return <><rect className="vr-shape-under" {...props} /><rect className={cls} {...props} /></>;
  }
  if (shape.kind === "ellipse") {
    const props = { cx: shape.x + shape.w / 2, cy: shape.y + shape.h / 2, rx: shape.w / 2, ry: shape.h / 2 };
    return <><ellipse className="vr-shape-under" {...props} /><ellipse className={cls} {...props} /></>;
  }
  const points = shape.points.map((point) => `${point.x},${point.y}`).join(" ");
  return <><polygon className="vr-shape-under" points={points} /><polygon className={cls} points={points} /></>;
}

export function createImageMode(host: WebPackageHost): Pick<MediaViewerMode, "Overlay" | "Actions" | "isAvailable" | "startsOn"> {
  const report = (result: SyncResult) => {
    if (!result.ok) host.errors.show?.(tr("visualreview.error.attach", { reason: result.reason }));
  };

  function Overlay({ item, context }: MediaViewerModeProps) {
    const target = useMemo(() => targetOf(context), [context.projectId, context.sessionId]);
    const review = useReview(target);
    const mode = useMode();
    const narrow = useNarrow();
    const rootRef = useRef<HTMLDivElement | null>(null);
    const sizeRef = useRef<{ width: number; height: number } | null>(null);
    const [drag, setDrag] = useState<{ a: ReviewPoint; b: ReviewPoint; shift: boolean; alt: boolean } | null>(null);
    // A snapshot of a live web page knows its elements: the pointer names the
    // one under it and a click marks that element instead of a bare spot.
    const [pointed, setPointed] = useState<WebPageElement | null>(null);
    const [cursor, setCursor] = useState<ReviewPoint | null>(null);
    const [place, setPlace] = useState<CSSProperties | null>(null);
    const madeAt = useRef(0);
    const sourceId = item.url;
    const page = webPageOf(sourceId);
    const marks = useMemo(() => marksOf(review.draft, sourceId), [review.draft, sourceId]);
    const selected = marks.find((mark) => mark.id === mode.selected) ?? null;

    const sourceOf = useCallback((): ReviewSource => {
      const known = webPageOf(sourceId);
      if (known) return { ...known.source, ...(sizeRef.current ?? {}) };
      const path = pathOf(item.url);
      return { id: sourceId, kind: "image", name: item.name, url: item.url, ...(path ? { path } : {}), ...(sizeRef.current ?? {}) };
    }, [sourceId, item.name, item.url]);

    // The mode starts clean for every picture, learns the picture's real
    // size (the agent reads coordinates in its pixels), and hands the review
    // to the message draft when the person leaves it.
    useEffect(() => {
      if (!target) return;
      resetMode();
      ensureWatch(host, target);
      let live = true;
      void imageSize(item.url).then((size) => {
        if (!live || !size) return;
        sizeRef.current = size;
        updateDraft(target, (draft) => (draft.sources.some((source) => source.id === sourceId && !source.width) ? withSource(draft, sourceOf()) : draft));
      });
      return () => {
        live = false;
        resetMode();
        void syncReview(host, target).then(report);
      };
    }, [target, sourceId]);

    const pointOf = (event: { clientX: number; clientY: number }): ReviewPoint => {
      const box = rootRef.current!.getBoundingClientRect();
      const unit = (value: number) => Math.min(1, Math.max(0, value));
      return { x: unit((event.clientX - box.left) / (box.width || 1)), y: unit((event.clientY - box.top) / (box.height || 1)) };
    };
    const distance = (a: ReviewPoint, b: ReviewPoint): number => {
      const box = rootRef.current!.getBoundingClientRect();
      return Math.hypot((a.x - b.x) * box.width, (a.y - b.y) * box.height);
    };

    const add = (shape: ReviewShape | null, element?: ReviewElementRef) => {
      if (!target || !shape) return;
      const id = newMarkId();
      const next = updateDraft(target, (draft) => {
        const sourced = withSource(draft, sourceOf());
        const added = addMark(sourced, { id, sourceId, comment: "", shape, ...(element ? { element } : {}) });
        return added === sourced ? draft : added;
      });
      if (!next.draft.marks.some((mark) => mark.id === id)) return;
      madeAt.current = performance.now();
      setMode({ selected: id, fresh: id });
    };
    const closePolygon = () => {
      const points = getMode().polygon;
      setMode({ polygon: null });
      setCursor(null);
      if (points) add(normalizeShape({ kind: "polygon", points }));
    };
    const pickTool = (tool: MarkTool) => {
      setMode({ tool, polygon: null, selected: null, fresh: null });
      setDrag(null);
      setCursor(null);
      setPointed(null);
    };

    const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || !target) return;
      const point = pointOf(event);
      if (mode.tool === "polygon") {
        const corners = mode.polygon ?? [];
        if (corners.length >= 3 && distance(corners[0]!, point) < CLOSE_SLOP) { closePolygon(); return; }
        if (corners.length < REVIEW_MAX_POLYGON_POINTS) setMode({ polygon: [...corners, point], selected: null, fresh: null });
        setCursor(point);
        return;
      }
      if (mode.selected) setMode({ selected: null, fresh: null });
      event.currentTarget.setPointerCapture?.(event.pointerId);
      setPointed(null);
      setDrag({ a: point, b: point, shift: event.shiftKey, alt: event.altKey });
    };
    const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
      if (drag) setDrag({ a: drag.a, b: pointOf(event), shift: event.shiftKey, alt: drag.alt });
      else if (mode.polygon) setCursor(pointOf(event));
      else if (page && mode.tool === "mark" && !mode.selected && event.pointerType !== "touch") {
        const next = event.altKey ? null : elementAtPoint(page, pointOf(event));
        setPointed((current) => (current === next ? current : next));
      }
    };
    const onPointerUp = () => {
      if (!drag) return;
      const { a, b, shift, alt } = drag;
      setDrag(null);
      if (distance(a, b) < DRAG_SLOP) {
        if (mode.tool !== "mark") return;
        // On a web page a click means the element under it; Alt keeps the
        // bare spot, and so does a click on nothing but layout.
        const element = page && !alt ? elementAtPoint(page, b) : null;
        if (page && element) add(elementShape(page, element), elementRefOf(element));
        else add({ kind: "pin", x: b.x, y: b.y });
        return;
      }
      add(normalizeShape({ kind: mode.tool === "ellipse" || shift ? "ellipse" : "rect", ...boxFromCorners(a, b) }));
    };

    // Keys, ahead of the viewer's own: Escape first drops an unfinished
    // polygon or closes an open comment, and only then leaves the mode.
    useEffect(() => {
      if (!target) return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.isComposing || isTypingTarget(event.target)) return;
        const now = getMode();
        if (event.key === "Escape") {
          if (now.polygon) { event.stopPropagation(); setMode({ polygon: null }); setCursor(null); }
          else if (now.selected) { event.stopPropagation(); setMode({ selected: null, fresh: null }); }
          return;
        }
        const key = event.key.toLowerCase();
        if ((event.ctrlKey || event.metaKey) && key === "z") { event.preventDefault(); undoLast(target, sourceId); return; }
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (key === "v" || key === "m") pickTool("mark");
        else if (key === "o") pickTool("ellipse");
        else if (key === "g") pickTool("polygon");
        else if (key === "enter" && now.polygon) { event.preventDefault(); closePolygon(); }
        else if ((key === "delete" || key === "backspace") && now.selected) {
          event.preventDefault();
          const id = now.selected;
          setMode({ selected: null, fresh: null });
          updateDraft(target, (draft) => removeMark(draft, id));
        }
      };
      document.addEventListener("keydown", onKeyDown, true);
      return () => document.removeEventListener("keydown", onKeyDown, true);
    }, [target, sourceId]);

    // The comment floats beside its mark, outside the picture's clipped box.
    const [popElement, setPopElement] = useState<HTMLDivElement | null>(null);
    const selectedShape = selected?.shape ?? null;
    useLayoutEffect(() => {
      if (!selectedShape || narrow) { setPlace(null); return; }
      const measure = () => {
        const root = rootRef.current;
        if (!root) return;
        const box = root.getBoundingClientRect();
        const bounds = shapeBounds(selectedShape);
        const height = popElement?.offsetHeight ?? 132;
        const left = box.left + bounds.x * box.width;
        const below = box.top + (bounds.y + bounds.h) * box.height + 16;
        const above = box.top + bounds.y * box.height - height - 16;
        const top = below + height > window.innerHeight - 8 && above >= 8 ? above : below;
        setPlace({
          left: Math.max(8, Math.min(left, window.innerWidth - POPOVER_WIDTH - 8)),
          top: Math.max(8, Math.min(top, window.innerHeight - height - 8)),
        });
      };
      measure();
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }, [selectedShape, narrow, popElement]);

    if (!target) return null;
    const draftShape = drag && distance(drag.a, drag.b) >= DRAG_SLOP
      ? normalizeShape({ kind: mode.tool === "ellipse" || drag.shift ? "ellipse" : "rect", ...boxFromCorners(drag.a, drag.b) })
      : null;
    const trail = mode.polygon ? [...mode.polygon, ...(cursor ? [cursor] : [])].map((point) => `${point.x},${point.y}`).join(" ") : "";
    const coarse = isCoarsePointer();
    const startHint = page
      ? (coarse ? "visualreview.hint.webTouch" : "visualreview.hint.web")
      : (coarse ? "visualreview.hint.imageTouch" : "visualreview.hint.image");
    const hint = mode.tool === "polygon"
      ? (mode.polygon || marks.length === 0 ? tr(coarse ? "visualreview.hint.polygonTouch" : "visualreview.hint.polygon") : null)
      : marks.length === 0 && !drag && !pointed ? tr(startHint) : null;
    const pointedBox = page && pointed && !drag && !mode.selected && mode.tool === "mark" ? elementBox(page, pointed) : null;
    const portalRoot = rootRef.current?.closest('[role="dialog"]') ?? (typeof document === "undefined" ? null : document.body);

    return (
      <div
        ref={rootRef}
        className="vr-overlay"
        data-tool={mode.tool}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => setDrag(null)}
        onPointerLeave={() => setPointed(null)}
        // A touch that made a mark is followed by a click where the finger
        // was, which is now on the new mark's number: without this it would
        // close the comment that just opened and take the keyboard with it.
        // Only for a touch on the picture itself: the comment is a portal
        // child, so its touches bubble here too and must keep their clicks.
        onTouchEnd={(event) => {
          const touched = event.target as Element;
          if (event.cancelable && rootRef.current?.contains(touched) && !touched.closest?.(".vr-badge")) event.preventDefault();
        }}
        onDoubleClick={() => { if ((getMode().polygon?.length ?? 0) >= 3) closePolygon(); }}
      >
        <svg className="vr-shapes" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
          {marks.map((mark) => (mark.shape ? <Outline key={mark.id} shape={mark.shape} state={mark.id === mode.selected ? "selected" : undefined} /> : null))}
          {draftShape && <Outline shape={draftShape} state="draft" />}
          {trail && <><polyline className="vr-shape-under" points={trail} /><polyline className="vr-shape vr-shape--draft" points={trail} /></>}
        </svg>
        {pointedBox && pointed && (
          <div
            className="vr-page-box"
            data-low={pointedBox.y < 0.06 ? "" : undefined}
            style={{ left: `${pointedBox.x * 100}%`, top: `${pointedBox.y * 100}%`, width: `${pointedBox.w * 100}%`, height: `${pointedBox.h * 100}%` }}
          >
            <span className="vr-page-box-label">{elementLabel(elementRefOf(pointed))}</span>
          </div>
        )}
        {mode.polygon?.map((point, index) => (
          <span key={index} className="vr-corner" style={{ left: `${point.x * 100}%`, top: `${point.y * 100}%` }} />
        ))}
        {marks.map((mark) => {
          if (!mark.shape) return null;
          const anchor = shapeAnchor(mark.shape);
          const number = markNumber(review.draft, mark.id);
          return (
            <button
              key={mark.id}
              type="button"
              className="vr-badge"
              aria-pressed={mark.id === mode.selected}
              aria-label={tr("visualreview.comment.label", { number })}
              style={{ left: `${anchor.x * 100}%`, top: `${anchor.y * 100}%` }}
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                // The click that ends the gesture which made this mark.
                if (mark.id === mode.fresh && performance.now() - madeAt.current < 700) return;
                setMode({ selected: mark.id === mode.selected ? null : mark.id, fresh: null, polygon: null });
              }}
            >
              {number}
            </button>
          );
        })}
        {hint && <p className="vr-hint">{hint}</p>}
        {selected?.shape && portalRoot && createPortal(
          <CommentPopover
            key={selected.id}
            target={target}
            markId={selected.id}
            detail={selected.element ? elementLabel(selected.element) : shapeLabel(selected.shape)}
            className={narrow ? "vr-pop--floating vr-pop--docked" : "vr-pop--floating"}
            style={narrow ? undefined : place ?? { visibility: "hidden" }}
            // The first placement guessed the height; this settles it.
            onMeasure={setPopElement}
          />,
          portalRoot,
        )}
      </div>
    );
  }

  function Actions({ item, context, closeViewer }: MediaViewerModeProps) {
    const target = useMemo(() => targetOf(context), [context.projectId, context.sessionId]);
    const review = useReview(target);
    const mode = useMode();
    const [busy, setBusy] = useState(false);
    if (!target) return null;
    // A finger needs the full control; a mouse keeps the compact row.
    const toolSize = isCoarsePointer() ? "md" : "sm";
    const total = review.draft.marks.length;
    const here = marksOf(review.draft, item.url).length;
    const pick = (tool: MarkTool) => setMode({ tool, polygon: null, selected: null, fresh: null });
    // The composer on screen belongs to the active chat; a picture opened
    // from another chat's pane is added to that chat's draft and not sent.
    const sendsHere = (() => {
      const snapshot = host.store.getSnapshot();
      return snapshot.activeSessionId === context.sessionId;
    })();
    const hand = async (send: boolean) => {
      if (busy) return;
      setBusy(true);
      setMode({ selected: null, fresh: null, polygon: null });
      const result = await syncReview(host, target);
      setBusy(false);
      if (!result.ok) { report(result); return; }
      const sent = send && sendsHere && host.conversation.submitDraft?.() === true;
      closeViewer();
      if (!sent) host.conversation.revealComposer?.();
    };
    return (
      <>
        <div className="vr-tools" role="toolbar" aria-label={tr("visualreview.mode.comment")}>
          <IconButton icon={MarkGlyph as unknown as HostIcon} label={tr("visualreview.tool.mark")} size={toolSize} pressed={mode.tool === "mark"} onClick={() => pick("mark")} />
          <IconButton icon={EllipseGlyph as unknown as HostIcon} label={tr("visualreview.tool.ellipse")} size={toolSize} pressed={mode.tool === "ellipse"} onClick={() => pick("ellipse")} />
          <IconButton icon={PolygonGlyph as unknown as HostIcon} label={tr("visualreview.tool.polygon")} size={toolSize} pressed={mode.tool === "polygon"} onClick={() => pick("polygon")} />
          <IconButton icon={UndoIcon} label={tr("visualreview.tool.undo")} size={toolSize} disabled={here === 0 && !mode.polygon} onClick={() => undoLast(target, item.url)} />
        </div>
        <div className="vr-send">
          <Button size="sm" variant="ghost" disabled={total === 0 || busy} onClick={() => { void hand(false); }}>{tr("visualreview.toMessage")}</Button>
          <Button size="sm" variant="primary" disabled={total === 0} busy={busy} onClick={() => { void hand(true); }}>
            {total > 0 ? tr("visualreview.send", { count: total }) : tr("visualreview.sendEmpty")}
          </Button>
        </div>
      </>
    );
  }

  return {
    Overlay,
    Actions,
    // Not without a project to store the review in, and not for a marked
    // copy that is part of the review being written: marks on its own marks
    // would never settle.
    isAvailable: (item: WebMediaItem, context) => {
      const target = targetOf(context);
      if (!target) return false;
      const path = pathOf(item.url);
      return !Object.values(getReview(target).attached.images).some((copy) => copy.id === item.id || (path !== undefined && copy.path === path));
    },
    startsOn: (item, context) => {
      const target = targetOf(context);
      if (!target) return false;
      ensureWatch(host, target);
      return startsCommenting(item.url) || marksOf(getReview(target).draft, item.url).length > 0;
    },
  };
}
