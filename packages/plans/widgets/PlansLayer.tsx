// Plans over the shell (`app.layers`): a small floating card on a desktop,
// dragged by its header, resized from its corner and pinned to the nearest
// corner when dropped near an edge; a bottom sheet on a phone.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { planProgress, nextStep } from "../src/model.ts";
import { currentPlan, DEFAULT_GEOMETRY, getUi, updateUi, usePlansUi, useProjectPlans, watchProject, type CardGeometry } from "./client.ts";
import { PlansPanel } from "./PlansPanel.tsx";
import type { PlansT } from "./strings.ts";

const MARGIN = 12;
const SNAP = 32;
const MIN_W = 260;
const MIN_H = 220;
const PHONE_QUERY = "(max-width: 559px)";

const subscribeNarrow = (listener: () => void): (() => void) => {
  if (typeof matchMedia !== "function") return () => undefined;
  const query = matchMedia(PHONE_QUERY);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
};
const readNarrow = (): boolean => typeof matchMedia === "function" && matchMedia(PHONE_QUERY).matches;
export const usePhone = (): boolean => useSyncExternalStore(subscribeNarrow, readNarrow, () => false);

export function useChatScope(host: WebPackageHost): { projectId: string | null; sessionId: string | null } {
  const projectId = useSyncExternalStore(host.store.subscribe, () => host.store.getSnapshot().activeProjectId);
  const sessionId = useSyncExternalStore(host.store.subscribe, () => host.store.getSnapshot().workspaceSessionId);
  return { projectId, sessionId };
}

interface Rect { left: number; top: number; width: number; height: number }

const viewport = (): { w: number; h: number } => ({ w: window.innerWidth, h: window.innerHeight });

const clampRect = (rect: Rect): Rect => {
  const { w, h } = viewport();
  const width = Math.max(MIN_W, Math.min(rect.width, w - MARGIN * 2));
  const height = Math.max(MIN_H, Math.min(rect.height, h - MARGIN * 2));
  return {
    width,
    height,
    left: Math.max(MARGIN, Math.min(rect.left, w - width - MARGIN)),
    top: Math.max(MARGIN, Math.min(rect.top, h - height - MARGIN)),
  };
};

/** Absolute rect from the stored, corner-anchored geometry. */
export function rectFromGeometry(geometry: CardGeometry): Rect {
  const { w, h } = viewport();
  const right = geometry.anchor.endsWith("right");
  const bottom = geometry.anchor.startsWith("bottom");
  return clampRect({
    width: geometry.w,
    height: geometry.h,
    left: right ? w - geometry.x - geometry.w : geometry.x,
    top: bottom ? h - geometry.y - geometry.h : geometry.y,
  });
}

/** Corner-anchored geometry from an absolute rect; near an edge it snaps. */
export function geometryFromRect(rect: Rect): CardGeometry {
  const { w, h } = viewport();
  const right = rect.left + rect.width / 2 > w / 2;
  const bottom = rect.top + rect.height / 2 > h / 2;
  let x = right ? w - rect.left - rect.width : rect.left;
  let y = bottom ? h - rect.top - rect.height : rect.top;
  if (x < SNAP) x = MARGIN;
  if (y < SNAP) y = MARGIN;
  return {
    x: Math.round(x),
    y: Math.round(y),
    w: Math.round(rect.width),
    h: Math.round(rect.height),
    anchor: `${bottom ? "bottom" : "top"}-${right ? "right" : "left"}` as CardGeometry["anchor"],
  };
}

const isControl = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest("button, input, textarea, select, a, [role='menu'], [contenteditable='true']") !== null;

export function PlansLayer({ host, t }: { host: WebPackageHost; t: PlansT }) {
  const phone = usePhone();
  const ui = usePlansUi();
  const { projectId, sessionId } = useChatScope(host);
  if (phone) return ui.sheet === "closed" ? null : <PhoneSheet host={host} t={t} projectId={projectId} sessionId={sessionId} />;
  if (!ui.shown) return null;
  return <FloatingCard host={host} t={t} projectId={projectId} sessionId={sessionId} />;
}

function FloatingCard({ host, t, projectId, sessionId }: { host: WebPackageHost; t: PlansT; projectId: string | null; sessionId: string | null }) {
  const ui = usePlansUi();
  const [live, setLiveState] = useState<Rect | null>(null);
  const liveRef = useRef<Rect | null>(null);
  const setLive = (next: Rect | null): void => { liveRef.current = next; setLiveState(next); };
  const [, setTick] = useState(0);
  const gesture = useRef<{ kind: "move" | "resize"; x: number; y: number; start: Rect; id: number } | null>(null);
  const rect = live ?? rectFromGeometry(ui.geometry);

  // Keep the card on screen when the window resizes.
  useEffect(() => {
    const onResize = (): void => setTick((value) => value + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const begin = (kind: "move" | "resize", event: ReactPointerEvent<HTMLElement>): void => {
    if (event.button !== 0) return;
    if (kind === "move" && isControl(event.target)) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { kind, x: event.clientX, y: event.clientY, start: rectFromGeometry(getUi().geometry), id: event.pointerId };
  };
  const move = (event: ReactPointerEvent<HTMLElement>): void => {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    const dx = event.clientX - active.x;
    const dy = event.clientY - active.y;
    setLive(clampRect(active.kind === "move"
      ? { ...active.start, left: active.start.left + dx, top: active.start.top + dy }
      : { ...active.start, width: active.start.width + dx, height: active.start.height + dy }));
  };
  const end = (event: ReactPointerEvent<HTMLElement>): void => {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    gesture.current = null;
    const current = liveRef.current;
    setLive(null);
    if (current) updateUi({ geometry: geometryFromRect(current) });
  };
  const resizeKey = (event: KeyboardEvent<HTMLElement>): void => {
    const step = event.shiftKey ? 48 : 16;
    const delta = { ArrowRight: [step, 0], ArrowLeft: [-step, 0], ArrowDown: [0, step], ArrowUp: [0, -step] }[event.key];
    if (!delta) return;
    event.preventDefault();
    const start = rectFromGeometry(getUi().geometry);
    updateUi({ geometry: geometryFromRect(clampRect({ ...start, width: start.width + delta[0]!, height: start.height + delta[1]! })) });
  };
  const reset = useCallback(() => updateUi({ geometry: DEFAULT_GEOMETRY }), []);

  return (
    <section
      className="plans-card"
      aria-label={t("title")}
      data-dragging={live && gesture.current?.kind === "move" ? "" : undefined}
      style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
    >
      <PlansPanel
        host={host}
        t={t}
        projectId={projectId}
        sessionId={sessionId}
        mode="card"
        onMinimize={() => updateUi({ shown: false })}
        headerProps={{
          onPointerDown: (event) => begin("move", event),
          onPointerMove: move,
          onPointerUp: end,
          onPointerCancel: end,
          onDoubleClick: (event) => { if (!isControl(event.target)) reset(); },
        }}
      />
      <span
        className="plans-resize"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("resize")}
        tabIndex={0}
        onPointerDown={(event) => begin("resize", event)}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onKeyDown={resizeKey}
      />
    </section>
  );
}

function PhoneSheet({ host, t, projectId, sessionId }: { host: WebPackageHost; t: PlansT; projectId: string | null; sessionId: string | null }) {
  const ui = usePlansUi();
  const [drag, setDrag] = useState(0);
  const start = useRef<{ y: number; id: number } | null>(null);
  const close = (): void => updateUi({ sheet: "closed" });

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => { if (event.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const onDown = (event: ReactPointerEvent<HTMLElement>): void => {
    if (isControl(event.target)) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = { y: event.clientY, id: event.pointerId };
  };
  const onMove = (event: ReactPointerEvent<HTMLElement>): void => {
    if (!start.current || start.current.id !== event.pointerId) return;
    setDrag(event.clientY - start.current.y);
  };
  const onUp = (event: ReactPointerEvent<HTMLElement>): void => {
    if (!start.current || start.current.id !== event.pointerId) return;
    start.current = null;
    const dy = drag;
    setDrag(0);
    if (dy < -60) updateUi({ sheet: "full" });
    else if (dy > 80) updateUi({ sheet: ui.sheet === "full" ? "half" : "closed" });
  };

  return (
    <div className="plans-sheet-layer">
      <button type="button" className="plans-sheet-scrim" aria-label={t("minimize")} tabIndex={-1} onClick={close} />
      <section
        className="plans-sheet"
        data-level={ui.sheet}
        aria-label={t("sheetLabel")}
        style={drag !== 0 ? { transform: `translateY(${Math.max(drag, ui.sheet === "full" ? 0 : -120)}px)`, transition: "none" } : undefined}
      >
        <div className="plans-sheet-grip" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
          <span aria-hidden="true" />
        </div>
        <PlansPanel host={host} t={t} projectId={projectId} sessionId={sessionId} mode="sheet" />
      </section>
    </div>
  );
}

/** Phone only: one thin line above the composer while this chat has a plan. */
export function PhonePill({ host, t, sessionId }: { host: WebPackageHost; t: PlansT; sessionId: string | null }) {
  const phone = usePhone();
  const ui = usePlansUi();
  const projectId = useSyncExternalStore(host.store.subscribe, () => host.store.getSnapshot().activeProjectId);
  const state = useProjectPlans(projectId);
  useEffect(() => (phone && projectId ? watchProject(projectId, sessionId) : undefined), [phone, projectId, sessionId]);
  if (!phone || !projectId) return null;
  const plan = currentPlan(state.snapshot, projectId, sessionId, ui);
  if (!plan || plan.status !== "open") return null;
  const progress = planProgress(plan.items);
  const step = nextStep(plan.items);
  const ratio = progress.total > 0 ? progress.done / progress.total : 0;
  return (
    <button
      type="button"
      className="plans-pill-bar"
      aria-label={t("pillLabel", { title: plan.title, done: progress.done, total: progress.total })}
      onClick={() => updateUi({ sheet: "half" })}
    >
      <svg viewBox="0 0 20 20" className="plans-pill-ring" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" className="plans-pill-ring-track" />
        <circle cx="10" cy="10" r="7.5" className="plans-pill-ring-fill" pathLength={100} strokeDasharray={`${Math.round(ratio * 100)} 100`} />
      </svg>
      <span className="plans-pill-bar-text">{step ? step.item.text : plan.title}</span>
      <span className="plans-count">{progress.done}/{progress.total}</span>
    </button>
  );
}
