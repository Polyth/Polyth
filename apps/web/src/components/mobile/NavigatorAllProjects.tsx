/* All projects, opened from the bottom line of the phone Navigator
 * (NavigatorNextLine.tsx).
 *
 * The line names one project ahead; this panel reaches all of them in one
 * move. A tap on the line's "+k" opens it on the bottom edge. Holding the
 * line opens it under the finger, which then scrubs the rows without
 * letting go: the row under the finger lights (a selection tick each time
 * it changes) and lifting the finger there opens that project. Each row is a
 * closed project's header, the same as the list draws it, so nothing
 * changes size on the way. The panel scrolls on its own; the list under it
 * stays where it was. A tap outside, Escape or Back closes it. */

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Project } from "@polyth/contracts";
import ProjectGlyph from "../ProjectGlyph.tsx";
import { GlassDock } from "../ui/Glass.tsx";
import { selectionFeedback } from "../../haptics.ts";
import { tr } from "../../i18n/index.ts";
import { scheduleSurfaceExit } from "../../motionPresence.ts";
import { useEscape } from "../../useEscape.ts";

/** The list edge the panel grows from. */
export type AllProjectsEdge = "top" | "bottom";

export interface AllProjectsRequest {
  edge: AllProjectsEdge;
  /** The finger that opened the panel by holding the line, still down: it
   *  scrubs the rows until it lifts. null = opened by a tap. */
  pointerId: number | null;
}

/** The list's box inside the navigator, and its own top and bottom padding
 *  (the toolbar's shade and the home indicator). */
export interface AllProjectsFrame {
  top: number;
  left: number;
  width: number;
  height: number;
  padTop: number;
  padBottom: number;
}

type ProjectRow = Pick<Project, "id" | "name" | "path" | "icon" | "color" | "remote">;

interface Props {
  /** null = closed. */
  request: AllProjectsRequest | null;
  frame: AllProjectsFrame | null;
  /** In list order. */
  projects: readonly ProjectRow[];
  /** Each project's status pills, as its header shows them. */
  pills: ReadonlyMap<string, ReactNode>;
  /** The project the list is in. */
  hereId: string | null;
  onPick: (projectId: string) => void;
  onClose: () => void;
}

/** Within this far of the list's edge a scrubbing finger scrolls it. */
const SCRUB_EDGE = 44;
/** The fastest scrub scroll, px per frame. */
const SCRUB_SPEED = 14;
/** A swipe this far toward the panel's edge closes it. */
const SWIPE_CLOSE = 48;

export default function NavigatorAllProjects({ request, frame, projects, pills, hereId, onPick, onClose }: Props) {
  // Stays mounted through its exit.
  const [shown, setShown] = useState<{ request: AllProjectsRequest; frame: AllProjectsFrame } | null>(null);
  const [closing, setClosing] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pickRef = useRef(onPick);
  pickRef.current = onPick;

  useEffect(() => {
    if (request && frame) {
      setShown({ request, frame });
      setClosing(false);
      return;
    }
    if (!shown) return;
    setClosing(true);
    setActive(null);
    return scheduleSurfaceExit(() => {
      setShown(null);
      setClosing(false);
    }, "--motion-normal");
    // `shown` only matters as "was open"; the request drives the rest.
  }, [request, frame]);

  const open = !!request && !!frame;
  useEscape(open, onClose);

  // Opened on the bottom edge it shows the end of the list, next to the
  // line it grew from; on the top edge, its start. The project the list is
  // in stays in sight either way.
  const openedEdge = shown?.request.edge;
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!open || !list) return;
    list.scrollTop = openedEdge === "bottom" ? list.scrollHeight : 0;
    const here = hereId ? list.querySelector<HTMLElement>(`[data-all-project="${CSS.escape(hereId)}"]`) : null;
    if (here) {
      const top = here.offsetTop;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (top + here.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + here.offsetHeight - list.clientHeight;
    }
    // A tap opened it: keyboard and screen reader land on a row. A scrub
    // keeps focus where it is (the finger is still choosing).
    if (request?.pointerId === null) {
      const target = (here ?? list.querySelector<HTMLElement>("[data-all-project]"))?.querySelector<HTMLElement>("button");
      target?.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
    }
    // Only on opening.
  }, [open, openedEdge]);

  // The holding finger scrubs the rows until it lifts.
  const scrubId = request?.pointerId ?? null;
  useEffect(() => {
    if (scrubId === null) return;
    const view = listRef.current?.ownerDocument.defaultView ?? window;
    const doc = view.document;
    let current: string | null = null;
    let x = 0;
    let y = 0;
    let frameId = 0;
    const rowAt = (): string | null => {
      const row = doc.elementFromPoint(x, y)?.closest<HTMLElement>("[data-all-project]");
      return row && listRef.current?.contains(row) ? row.dataset.allProject ?? null : null;
    };
    const light = () => {
      const next = rowAt();
      if (next === current) return;
      current = next;
      setActive(next);
      if (next) selectionFeedback();
    };
    // Near the list's edge the finger scrolls it, faster the closer it is.
    const drift = () => {
      frameId = 0;
      const list = listRef.current;
      if (!list) return;
      const box = list.getBoundingClientRect();
      let step = 0;
      if (y < box.top + SCRUB_EDGE) step = -SCRUB_SPEED * Math.min(1, (box.top + SCRUB_EDGE - y) / SCRUB_EDGE);
      else if (y > box.bottom - SCRUB_EDGE) step = SCRUB_SPEED * Math.min(1, (y - box.bottom + SCRUB_EDGE) / SCRUB_EDGE);
      if (step === 0) return;
      const before = list.scrollTop;
      list.scrollTop = before + step;
      if (list.scrollTop === before) return;
      light();
      frameId = view.requestAnimationFrame(drift);
    };
    const move = (event: PointerEvent) => {
      if (event.pointerId !== scrubId) return;
      x = event.clientX;
      y = event.clientY;
      light();
      if (!frameId) frameId = view.requestAnimationFrame(drift);
    };
    const stop = () => {
      if (frameId) view.cancelAnimationFrame(frameId);
      frameId = 0;
      view.removeEventListener("pointermove", move, true);
      view.removeEventListener("pointerup", up, true);
      view.removeEventListener("pointercancel", cancel, true);
    };
    const up = (event: PointerEvent) => {
      if (event.pointerId !== scrubId) return;
      x = event.clientX;
      y = event.clientY;
      stop();
      const picked = rowAt();
      setActive(null);
      // Lifted off the rows: the panel stays for a tap.
      if (picked) pickRef.current(picked);
    };
    const cancel = (event: PointerEvent) => {
      if (event.pointerId !== scrubId) return;
      stop();
      setActive(null);
    };
    view.addEventListener("pointermove", move, true);
    view.addEventListener("pointerup", up, true);
    view.addEventListener("pointercancel", cancel, true);
    return stop;
  }, [scrubId]);

  // A swipe on the panel's title toward its edge closes it.
  const swipeRef = useRef<{ id: number; y: number } | null>(null);

  if (!shown) return null;
  const { edge } = shown.request;
  const box = shown.frame;
  const style = {
    top: `${box.top}px`,
    left: `${box.left}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    "--all-pad-top": `${box.padTop}px`,
    "--all-pad-bottom": `${box.padBottom}px`,
  } as CSSProperties;

  return (
    <div className={`mobile-nav-all${closing ? " is-closing" : ""}`} data-edge={edge} style={style} data-no-edge-swipe="">
      <div className="mobile-nav-all-scrim" aria-hidden="true" onClick={onClose} />
      <GlassDock strength="strong" className="mobile-nav-all-sheet" role="dialog" aria-label={tr("sidebar.allProjects")}>
        <div
          className="mobile-nav-all-title ui-meta"
          onPointerDown={(event) => { swipeRef.current = { id: event.pointerId, y: event.clientY }; }}
          onPointerMove={(event) => {
            const swipe = swipeRef.current;
            if (!swipe || swipe.id !== event.pointerId) return;
            const travel = (event.clientY - swipe.y) * (edge === "bottom" ? 1 : -1);
            if (travel > SWIPE_CLOSE) {
              swipeRef.current = null;
              onClose();
            }
          }}
          onPointerUp={() => { swipeRef.current = null; }}
          onPointerCancel={() => { swipeRef.current = null; }}
        >
          <span>{tr("sidebar.allProjects")}</span>
          <span className="mobile-nav-all-count">{projects.length}</span>
        </div>
        <div ref={listRef} className="mobile-nav-all-list">
          {projects.map((project) => (
            <div
              key={project.id}
              className="mobile-nav-project-head mobile-nav-all-row"
              data-all-project={project.id}
              data-active={active === project.id ? "" : undefined}
              aria-current={project.id === hereId ? "true" : undefined}
            >
              <ProjectGlyph project={project} />
              <button type="button" className="mobile-nav-project-main" onClick={() => onPick(project.id)}>
                <span className="mobile-nav-project-name" dir="auto" data-private="">{project.name || project.path}</span>
                {pills.get(project.id)}
              </button>
            </div>
          ))}
        </div>
      </GlassDock>
    </div>
  );
}
