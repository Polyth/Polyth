/* The quiet line on the phone Navigator's bottom edge ("one edge",
 * navigatorEdge.ts): it names the next project whose header is still below
 * the screen, so a long list always says what comes after what is being
 * read. A tap goes there. Its chip counts the projects after that one and
 * opens All projects; holding the line opens it under the finger, which
 * then scrubs the rows without lifting.
 *
 * It owns the edge driver and its own state, so the line's text changing
 * during a scroll re-renders this line and nothing else. */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Project } from "@polyth/contracts";
import { tapFeedback } from "../../haptics.ts";
import { tr } from "../../i18n/index.ts";
import UiIcon from "../ui/Icon.tsx";
import { ArrowDownIcon, ListViewIcon } from "../ui/icons.ts";
import { attachNavigatorEdge, type EdgeNext, type NavigatorEdge } from "./navigatorEdge.ts";

/** Holding the line this long opens All projects under the finger (quicker
 *  than a row's menu: the finger goes on to choose). */
const HOLD_MS = 350;
/** Moving further first is no hold. */
const HOLD_SLOP = 8;

type ProjectRow = Pick<Project, "id" | "name" | "path">;

interface Props {
  scroller: HTMLElement | null;
  plate: HTMLElement | null;
  /** In list order. */
  projects: readonly ProjectRow[];
  /** Each project's status pills, as its header shows them. */
  pills: ReadonlyMap<string, ReactNode>;
  edgeRef: RefObject<NavigatorEdge | null>;
  onJump: (projectId: string) => void;
  /** `pointerId`: the finger that opened the panel by holding, still down. */
  onAll: (pointerId: number | null) => void;
}

export default function NavigatorNextLine({ scroller, plate, projects, pills, edgeRef, onJump, onAll }: Props) {
  const [next, setNext] = useState<EdgeNext | null>(null);
  const lineRef = useRef<HTMLDivElement | null>(null);
  const plateRef = useRef(plate);
  plateRef.current = plate;
  const holdRef = useRef<{ pointerId: number; x: number; y: number; timer: number } | null>(null);
  // The click that ends a hold is no tap.
  const swallowClickRef = useRef(false);

  useLayoutEffect(() => {
    if (!scroller) return;
    const edge = attachNavigatorEdge(scroller, {
      line: () => lineRef.current,
      plate: () => plateRef.current,
      room: () => scroller.querySelector<HTMLElement>(":scope > .mobile-nav-fold-room"),
      onNext: setNext,
    });
    edgeRef.current = edge;
    return () => {
      edge.detach();
      if (edgeRef.current === edge) edgeRef.current = null;
    };
  }, [scroller]);

  const cancelHold = () => {
    const hold = holdRef.current;
    if (hold) window.clearTimeout(hold.timer);
    holdRef.current = null;
  };
  useEffect(() => cancelHold, []);

  const project = next ? projects.find((candidate) => candidate.id === next.id) : undefined;
  const off = !next || !project;
  return (
    <div
      ref={lineRef}
      className="mobile-nav-next"
      data-off={off ? "" : undefined}
      inert={off}
      onPointerDown={(event) => {
        cancelHold();
        swallowClickRef.current = false;
        if (event.pointerType === "mouse" && event.button !== 0) return;
        const hold = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, timer: 0 };
        hold.timer = window.setTimeout(() => {
          holdRef.current = null;
          swallowClickRef.current = true;
          tapFeedback();
          onAll(hold.pointerId);
        }, HOLD_MS);
        holdRef.current = hold;
      }}
      onPointerMove={(event) => {
        const hold = holdRef.current;
        if (!hold || hold.pointerId !== event.pointerId) return;
        if (Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > HOLD_SLOP) cancelHold();
      }}
      onPointerUp={cancelHold}
      onPointerCancel={cancelHold}
      onClickCapture={(event) => {
        if (!swallowClickRef.current) return;
        swallowClickRef.current = false;
        event.stopPropagation();
        event.preventDefault();
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {project && next && (
        <>
          <button type="button" className="mobile-nav-next-main" onClick={() => onJump(project.id)}>
            <UiIcon icon={ArrowDownIcon} size="sm" />
            {/* Keyed by project: a new name fades in, it does not swap. */}
            <span key={project.id} className="mobile-nav-next-name" dir="auto" data-private="">{project.name || project.path}</span>
            {pills.get(project.id)}
          </button>
          <button
            type="button"
            className="mobile-nav-next-all ui-meta"
            aria-label={tr("sidebar.allProjects")}
            aria-haspopup="dialog"
            onClick={() => onAll(null)}
          >
            {next.rest > 0 ? `+${next.rest}` : <UiIcon icon={ListViewIcon} size="sm" />}
          </button>
        </>
      )}
    </div>
  );
}
