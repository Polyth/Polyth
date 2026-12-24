import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { listingClaimsPending, subscribeSessionListing } from "../../sessionListing.ts";
import { listSlots, type SlotItem } from "../../slots.ts";
import { useWidgetCatalog, widgetIsAvailable } from "../../widgets/catalog.ts";
import { setWidgetConfig, updateWidgetLayout, useWidgetLayout } from "../../widgets/widgetLayout.ts";
import { supportedWidgetSlots } from "../../widgets/widgetLibrary.ts";
import {
  mobileRailColumns,
  mobileRailCompactCapacity,
  mobileRailIds,
  moveMobileRailLauncher,
  parseMobileRail,
  removeMobileRailLauncher,
  sameMobileRailRuns,
  useMobileRail,
  writeMobileRail,
  type MobileRailArrangement,
  type MobileRailRuns,
  type MobileRailView,
} from "../../composer/mobileRail.ts";
import { surfaceMotionDurationMs } from "../../motionPresence.ts";
import { pressFeedback, selectionFeedback, tapFeedback } from "../../haptics.ts";
import { tr } from "../../i18n/index.ts";
import { announce } from "../a11y/live.tsx";
import { SlotBoundary, useSlotVersion, type SlotContext } from "../slots/SlotHost.ts";
import WidgetGlyph from "../WidgetGlyph.tsx";
import { AddIcon, Button, Icon, IconButton, MinusIcon, UndoIcon } from "../ui/index.ts";

/** As on an iPhone Home Screen: holding any composer button starts arranging. */
export const MOBILE_RAIL_HOLD_MS = 500;
const COMPOSER_SLOTS = ["composer.leading", "composer.trailing", "composer.execution"] as const;
type Run = "start" | "end";
const VIEWS: readonly MobileRailView[] = ["compact", "full"];
/** Set once the person has arranged anything: the one-line tip has done its job. */
const TIP_KEY = "polyth.composer.rail-tip.v1";

function tipSeen(): boolean {
  try { return localStorage.getItem(TIP_KEY) === "1"; } catch { return true; }
}

function markTipSeen(): void {
  try { localStorage.setItem(TIP_KEY, "1"); } catch { /* private mode: the tip just stays */ }
}

const runsOf = ({ start, end }: MobileRailRuns): MobileRailRuns => ({ start, end });

interface Gesture {
  pointerId: number;
  id: string;
  /** Pointer offset inside the lifted cell, so it stays under the finger. */
  grabX: number;
  grabY: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  moved: boolean;
}

/** Layout box relative to the launchers box, ignoring the transforms of the
 *  reflow animation, so hit testing never chases a cell that is still moving. */
function layoutBox(node: HTMLElement, root: HTMLElement): { left: number; top: number; width: number; height: number } {
  let left = 0;
  let top = 0;
  let current: HTMLElement | null = node;
  while (current && current !== root) {
    left += current.offsetLeft;
    top += current.offsetTop;
    current = current.offsetParent as HTMLElement | null;
  }
  return { left, top, width: node.offsetWidth, height: node.offsetHeight };
}

function cellNode(root: HTMLElement | null, id: string): HTMLElement | null {
  for (const node of root?.querySelectorAll<HTMLElement>("[data-launcher-id]") ?? []) if (node.dataset.launcherId === id) return node;
  return null;
}

export default function MobileComposerRail({ storageKey, context, add, primary, resting = false, editing, view = "full", onEditingChange, onViewChange }: {
  storageKey: string;
  context: SlotContext;
  add: ReactNode;
  primary: ReactNode;
  /** The resting composer is one row: its compact buttons either side of the
   *  one-line editor, then Send. */
  resting?: boolean;
  editing: boolean;
  /** The look being arranged: the resting row or the engaged card. */
  view?: MobileRailView;
  /** A hold enters with the look it was made on. */
  onEditingChange: (value: boolean, view?: MobileRailView) => void;
  onViewChange?: (view: MobileRailView) => void;
}) {
  const widgets = useWidgetCatalog();
  const layout = useWidgetLayout();
  useSlotVersion();
  // Packages still joining after a page load bring launchers one by one.
  const joining = useSyncExternalStore(subscribeSessionListing, listingClaimsPending, listingClaimsPending);
  const raw = useMobileRail(storageKey);
  const rail = useRef<HTMLDivElement>(null);
  const launchers = useRef<HTMLDivElement>(null);
  const endRun = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(6);
  const [capacity, setCapacity] = useState(3);
  const [preview, setPreview] = useState<{ id: string; view: MobileRailView; runs: MobileRailRuns } | null>(null);
  const [tipDone, setTipDone] = useState(tipSeen);
  const compactMode = editing && view === "compact";
  const viewRef = useRef(view);
  viewRef.current = view;
  const restingRef = useRef(resting);
  restingRef.current = resting;
  /** The launcher just added from the tray settles in like an arriving one. */
  const [added, setAdded] = useState<string | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const frame = useRef<number | null>(null);
  /** The held cell shrinks while the hold counts down (`data-holding`), so the
   *  press visibly answers before arranging starts. */
  const hold = useRef<{ timer: ReturnType<typeof setTimeout>; pointerId: number; x: number; y: number; node: HTMLElement | null } | null>(null);
  /** A hold that is still down when arranging starts lifts that launcher, so
   *  one gesture can hold and then drag, as on the Home Screen. */
  const pendingLift = useRef<Gesture | null>(null);
  const beforeMove = useRef(new Map<string, DOMRect>());
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;
  // Launchers registered when the rail first painted, so one a
  // package registers later (dictation's mic after boot) fades in instead of
  // popping into the row. Layout changes (lane count) never count as arrival.
  const firstLaunchers = useRef<ReadonlySet<string> | null>(null);

  const catalog = [
    { id: "host:add", title: tr("composeraddmenu.addFilesContextAndTools"), icon: <Icon icon={AddIcon} />, content: add, defaultVisible: true, required: false, available: add !== null && add !== undefined },
    ...widgets.filter((widget) => widget.kind === "mini-widget" && supportedWidgetSlots(widget).some((slot) => COMPOSER_SLOTS.includes(slot as typeof COMPOSER_SLOTS[number])))
      // A people-only composer leaves out what acts on the agent's turn.
      .filter((widget) => !(widget.agentOnly && context.agentless === true))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id))
      .map((widget) => {
        const config = layout.widgets[widget.id]?.config ?? {};
        const available = widgetIsAvailable(widget, {
          projectId: typeof context.projectId === "string" ? context.projectId : null,
          sessionId: typeof context.sessionId === "string" ? context.sessionId : null,
          config,
        });
        const item: SlotItem = { id: widget.id, order: 0, render: (hostContext) => widget.render({
          ...hostContext,
          projectId: typeof context.projectId === "string" ? context.projectId : null,
          sessionId: typeof context.sessionId === "string" ? context.sessionId : null,
          editing: false, instanceId: widget.id, config,
          updateConfig: (next) => updateWidgetLayout((current) => setWidgetConfig(current, widget.id, next)),
        }) };
        return { id: `widget:${widget.id}`, title: widget.title, detail: widget.description, icon: <WidgetGlyph widget={widget} />, content: <SlotBoundary slot="composer.leading" item={item} context={context} />, defaultVisible: widget.defaultVisible === true || widget.requiredVisible === true, required: widget.requiredVisible === true, available };
      }),
    ...COMPOSER_SLOTS.flatMap((slot) => listSlots(slot).map((item) => ({
      id: `slot:${slot}:${item.id}`, title: typeof item.meta?.title === "string" ? item.meta.title : item.id.replace(/[._-]/g, " "),
      icon: <Icon icon={AddIcon} />, content: <SlotBoundary slot={slot} item={item} context={context} />, defaultVisible: true, required: false, available: true,
    }))),
  ];
  const byId = new Map(catalog.map((item) => [item.id, item]));
  const defaults: MobileRailArrangement = { start: catalog.filter((item) => item.defaultVisible).map((item) => item.id), end: [] };
  const saved = parseMobileRail(raw) ?? defaults;
  const placed = new Set(mobileRailIds(saved));
  // Ids without a catalog entry (a disabled package) stay in the record so
  // re-enabling the package puts its button back where it was.
  const arrangement: MobileRailArrangement = {
    start: [...saved.start, ...catalog.filter((item) => item.required && !placed.has(item.id)).map((item) => item.id)],
    end: saved.end,
    compact: saved.compact,
  };
  const presented = preview?.view === "full" ? preview.runs : arrangement;
  // A launcher with nothing to show here (a custom-action bar before the
  // project has an action) gives up its place outside edit mode, as slot
  // hosts omit it. It never holds an empty lane, so the launchers around it,
  // and the run beside Send, keep their places either way.
  const shows = (id: string) => editing ? byId.has(id) : byId.get(id)?.available === true;
  const start = presented.start.filter(shows);
  const end = presented.end.filter(shows);
  // Resting hides the other launchers with CSS instead of unmounting them, so
  // a control in use (a dictation in progress) survives the state change.
  // Until the person arranges the resting row it keeps Add and the launcher
  // the engaged rail shows nearest Send: the last beside Send, else the last
  // on the unscrolled leading run. Which one that is shows once they have all
  // joined: chosen sooner, the next would replace it under a reaching finger.
  const quick = (id: string) => id !== "host:add";
  const restingQuick = end.findLast(quick) ?? start.slice(0, Math.max(1, columns - 1 - end.length)).findLast(quick) ?? start.find(quick);
  const compactDefault: MobileRailRuns = {
    start: start.includes("host:add") || end.includes("host:add") ? ["host:add"] : [],
    end: restingQuick && !joining ? [restingQuick] : [],
  };
  const compactArrangement = arrangement.compact ?? compactDefault;
  const compactPresented = preview?.view === "compact" ? preview.runs : compactArrangement;
  const compactStart = compactPresented.start.filter(shows);
  const compactEnd = compactPresented.end.filter(shows);
  // A resting button the engaged rail does not carry still needs a cell; it
  // waits after the run beside Send, out of the engaged rail's sight.
  const compactOnly = [...compactStart, ...compactEnd].filter((id) => !start.includes(id) && !end.includes(id));
  const compactCount = mobileRailIds(compactArrangement).filter((id) => byId.has(id)).length;
  const compactFull = compactCount >= capacity;
  /** The runs the look being arranged shows, and what it saves. */
  const viewRuns = (target: MobileRailView): MobileRailRuns => target === "compact" ? runsOf(compactArrangement) : runsOf(arrangement);
  const withRuns = (target: MobileRailView, runs: MobileRailRuns): MobileRailArrangement => target === "compact"
    ? { ...arrangement, compact: runsOf(runs) }
    : { ...arrangement, ...runsOf(runs) };
  const initialLaunchers = firstLaunchers.current;
  useEffect(() => {
    if (!firstLaunchers.current) firstLaunchers.current = new Set(byId.keys());
  });

  const commit = (next: MobileRailArrangement) => {
    rail.current?.querySelectorAll<HTMLElement>("[data-launcher-id]").forEach((node) => beforeMove.current.set(node.dataset.launcherId!, node.getBoundingClientRect()));
    writeMobileRail(storageKey, next);
    tapFeedback();
    if (!tipDone) {
      markTipSeen();
      setTipDone(true);
    }
  };
  const cancelHold = () => {
    if (hold.current) {
      clearTimeout(hold.current.timer);
      hold.current.node?.removeAttribute("data-holding");
    }
    hold.current = null;
  };
  const clearDrag = () => {
    const current = gesture.current;
    gesture.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    if (current) {
      cellNode(rail.current, current.id)?.style.removeProperty("transform");
      if (rail.current?.hasPointerCapture(current.pointerId)) rail.current.releasePointerCapture(current.pointerId);
    }
    setPreview(null);
  };

  useLayoutEffect(() => {
    const node = rail.current;
    // The resting row dissolves the rail into the card, which keeps its
    // engaged width, so the card stands in for the rail box there: the
    // resting launcher depends on the engaged lane count.
    const box = resting ? node?.closest<HTMLElement>(".composer-card") : node;
    if (!node || !box) return;
    const primaryNode = node.querySelector<HTMLElement>(".mobile-composer-primary");
    const measure = () => {
      const style = getComputedStyle(node);
      const width = box.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
      const tap = parseFloat(style.getPropertyValue("--tap")) || 44;
      const gap = parseFloat(style.columnGap);
      setColumns(mobileRailColumns(width, tap, primaryNode?.getBoundingClientRect().width || tap, Number.isFinite(gap) ? gap : 4));
      setCapacity(mobileRailCompactCapacity(width, tap, Number.isFinite(gap) ? gap : 4));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    if (primaryNode) observer.observe(primaryNode);
    return () => observer.disconnect();
  }, [resting]);

  // Entering arranging answers at once, however it was asked for (a hold, the
  // assistive entry, the new chat's Customize panel).
  const wasEditing = useRef(editing);
  useEffect(() => {
    if (editing && !wasEditing.current) pressFeedback();
    wasEditing.current = editing;
  }, [editing]);

  useEffect(() => {
    clearDrag();
    cancelHold();
    setAdded(null);
    if (!editing) return;
    const lift = pendingLift.current;
    pendingLift.current = null;
    if (lift && rail.current) {
      gesture.current = lift;
      try { rail.current.setPointerCapture(lift.pointerId); } catch { /* the finger already lifted */ }
    }
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onEditingChangeRef.current(false);
    };
    // A tap anywhere else ends arranging, as on the Home Screen. Menus opened
    // from the bar (Add) are portalled and count as inside.
    const outside = (event: globalThis.PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || rail.current?.contains(target) || bar.current?.contains(target)) return;
      if (target.closest(".ui-menu, .ui-menu-sheet, [role='dialog'], [role='menu']")) return;
      onEditingChangeRef.current(false);
    };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", clearDrag);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", clearDrag);
      document.removeEventListener("pointerdown", outside, true);
      clearDrag();
    };
  }, [editing, storageKey, view]);
  useEffect(() => {
    // A launcher lifted by a hold began as a touch the browser may pan (the
    // leading run scrolls), which would cancel the drag. Once something is
    // lifted, the rail keeps the touch for itself.
    const node = rail.current;
    const keep = (event: TouchEvent) => { if (gesture.current && event.cancelable) event.preventDefault(); };
    node?.addEventListener("touchmove", keep, { passive: false });
    return () => {
      node?.removeEventListener("touchmove", keep);
      cancelHold();
    };
  }, []);

  // Reflow: every launcher that changed place glides from where it was.
  const order = `${start.join(",")}|${end.join(",")}|${compactStart.join(",")}|${compactEnd.join(",")}`;
  useLayoutEffect(() => {
    const duration = surfaceMotionDurationMs();
    const lifted = gesture.current?.moved ? gesture.current.id : null;
    if (duration) rail.current?.querySelectorAll<HTMLElement>("[data-launcher-id]").forEach((node) => {
      const id = node.dataset.launcherId!;
      const previous = beforeMove.current.get(id);
      if (!previous || !node.animate || id === lifted) return;
      node.getAnimations().forEach((animation) => animation.cancel());
      const next = node.getBoundingClientRect();
      if (previous.x === next.x && previous.y === next.y) return;
      node.animate([{ translate: `${previous.x - next.x}px ${previous.y - next.y}px` }, { translate: "0 0" }], {
        duration, easing: getComputedStyle(node).getPropertyValue("--motion-ease").trim() || "ease-out",
      });
    });
    beforeMove.current.clear();
    place();
  }, [order, raw, preview === null]);

  /** What the cells are laid out in: the launchers box, or the card while the
   *  rail dissolves into the resting row. */
  function layoutRoot(): HTMLElement | null {
    return restingRef.current ? rail.current?.closest<HTMLElement>(".composer-card") ?? null : launchers.current;
  }

  /** Keep the lifted launcher under the finger wherever the reflow put it. */
  function place() {
    const current = gesture.current;
    const root = layoutRoot();
    if (!current?.moved || !root) return;
    const node = cellNode(root, current.id);
    if (!node) return;
    const origin = root.getBoundingClientRect();
    const box = layoutBox(node, root);
    node.style.transform = `translate(${current.x - current.grabX - origin.left - root.clientLeft - box.left}px, ${current.y - current.grabY - origin.top - root.clientTop - box.top}px)`;
  }

  /** Where the lifted launcher would land on the resting row: before the
   *  editor or beside Send, whichever side of the editor's middle the finger
   *  is on, at its place among that side's buttons. */
  const compactTarget = (id: string, x: number): { run: Run; index: number } => {
    const root = layoutRoot()!;
    const px = x - root.getBoundingClientRect().left - root.clientLeft;
    const editor = root.querySelector<HTMLElement>(".composer-input");
    const middle = editor ? layoutBox(editor, root).left + editor.offsetWidth / 2 : root.clientWidth / 2;
    const run: Run = px < middle ? "start" : "end";
    const boxes = Array.from(root.querySelectorAll<HTMLElement>(`[data-compact-run="${run}"]`))
      .filter((node) => node.dataset.launcherId !== id)
      .map((node) => layoutBox(node, root));
    return { run, index: boxes.filter((box) => box.left + box.width / 2 < px).length };
  };

  /** Where the lifted launcher would land: in the run beside Send once the
   *  finger reaches it (or the last lane), else at its reading-order place
   *  among the leading run. */
  const target = (id: string, x: number, y: number): { run: Run; index: number } => {
    if (compactMode && restingRef.current) return compactTarget(id, x);
    const root = launchers.current!;
    const origin = root.getBoundingClientRect();
    const px = x - origin.left;
    const py = y - origin.top;
    const boxes = (run: Run) => Array.from(root.querySelectorAll<HTMLElement>(`[data-run="${run}"]`))
      .filter((node) => node.dataset.launcherId !== id)
      .map((node) => layoutBox(node, root));
    const lane = root.clientWidth / Math.max(1, columns - 1);
    const endBoxes = boxes("end");
    const endLeft = endRun.current ? layoutBox(endRun.current, root).left : root.clientWidth;
    if (px >= Math.min(endLeft, root.clientWidth - lane)) {
      return { run: "end", index: endBoxes.filter((box) => box.left + box.width / 2 < px).length };
    }
    const startBoxes = boxes("start");
    if (!startBoxes.length) return { run: "start", index: 0 };
    // The row under the finger, or the nearest one above or below.
    const rows = [...new Set(startBoxes.map((box) => box.top))].sort((a, b) => a - b);
    const height = startBoxes[0]!.height;
    const row = rows.reduce((best, top) => Math.abs(py - (top + height / 2)) < Math.abs(py - (best + height / 2)) ? top : best, rows[0]!);
    const before = startBoxes.findIndex((box) => box.top > row || (box.top === row && px < box.left + box.width / 2));
    return { run: "start", index: before < 0 ? startBoxes.length : before };
  };

  const lift = (id: string, event: PointerEvent<HTMLElement>, node: HTMLElement): Gesture => {
    node.getAnimations?.().forEach((animation) => animation.cancel());
    const rect = node.getBoundingClientRect();
    return { pointerId: event.pointerId, id, grabX: event.clientX - rect.left, grabY: event.clientY - rect.top, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, moved: false };
  };
  const drop = () => {
    const current = gesture.current;
    const next = preview;
    if (current?.moved) {
      // The lifted launcher settles from under the finger into its place.
      const node = cellNode(rail.current, current.id);
      if (node) beforeMove.current.set(current.id, node.getBoundingClientRect());
    }
    if (current?.moved && next && !sameMobileRailRuns(next.runs, viewRuns(next.view))) {
      // Persist first, then drop the preview: the saved order is already
      // what is on screen, so nothing jumps back for a frame.
      commit(withRuns(next.view, next.runs));
      announce(tr("composer.mobileRailMoved"));
    }
    clearDrag();
  };
  /** The visible buttons of each run of the look being arranged. */
  const visibleRuns = (): MobileRailRuns => compactMode ? { start: compactStart, end: compactEnd } : { start, end };
  const move = (event: PointerEvent<HTMLElement>) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    current.x = event.clientX;
    current.y = event.clientY;
    if (!current.moved && Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < 6) return;
    event.preventDefault();
    const editedView: MobileRailView = compactMode ? "compact" : "full";
    const base = preview?.runs ?? viewRuns(editedView);
    if (!current.moved) {
      current.moved = true;
      selectionFeedback();
      setPreview({ id: current.id, view: editedView, runs: base });
    }
    const { run, index } = target(current.id, event.clientX, event.clientY);
    // Hidden ids keep their order but are not counted by the hit test, so map
    // the visible index back into the full run before moving.
    const visibleRun = visibleRuns()[run].filter((value) => value !== current.id);
    const anchor = visibleRun[index];
    const full = base[run].filter((value) => value !== current.id);
    const next = moveMobileRailLauncher(base, current.id, run, anchor === undefined ? full.length : full.indexOf(anchor));
    if (!sameMobileRailRuns(next, base)) {
      rail.current?.querySelectorAll<HTMLElement>("[data-launcher-id]").forEach((node) => beforeMove.current.set(node.dataset.launcherId!, node.getBoundingClientRect()));
      setPreview({ id: current.id, view: editedView, runs: next });
      selectionFeedback();
    }
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(place);
  };

  /** Arrow keys move the focused launcher one place along the row; crossing
   *  the space between the runs (or the resting row's editor) moves it beside
   *  Send or back. */
  const nudge = (event: KeyboardEvent<HTMLElement>, id: string, run: Run) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const direction = document.documentElement.dir === "rtl" ? -step : step;
    const editedView: MobileRailView = compactMode ? "compact" : "full";
    const base = viewRuns(editedView);
    const shown = visibleRuns();
    const visibleRun = shown[run];
    const position = visibleRun.indexOf(id);
    let next: MobileRailRuns | null = null;
    if (run === "start" && direction > 0 && position === shown.start.length - 1) next = moveMobileRailLauncher(base, id, "end", 0);
    else if (run === "end" && direction < 0 && position === 0) next = moveMobileRailLauncher(base, id, "start", base.start.length);
    else {
      const neighbour = visibleRun[position + direction];
      if (neighbour === undefined) return;
      const others = base[run].filter((value) => value !== id);
      const at = others.indexOf(neighbour) + (direction > 0 ? 1 : 0);
      next = moveMobileRailLauncher(base, id, run, at);
    }
    commit(withRuns(editedView, next));
    announce(tr("composer.mobileRailMoved"));
    requestAnimationFrame(() => cellNode(rail.current, id)?.querySelector<HTMLElement>(".mobile-composer-cell-grab")?.focus());
  };

  // Holding any button of the rail starts arranging. Touch only: a mouse press
  // on the mic is push-to-talk, and a right click (below) is the pointer's way in.
  const holdStart = (event: PointerEvent<HTMLDivElement>) => {
    if (editingRef.current || event.pointerType === "mouse" || !event.isPrimary || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest(".mobile-composer-primary")) return;
    cancelHold();
    const pointerId = event.pointerId;
    const node = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-launcher-id]") : null;
    const held = node ? lift(node.dataset.launcherId!, event, node) : null;
    node?.setAttribute("data-holding", "");
    hold.current = {
      pointerId, x: event.clientX, y: event.clientY, node,
      timer: setTimeout(() => {
        node?.removeAttribute("data-holding");
        hold.current = null;
        pendingLift.current = held;
        enterEditing();
        // The release must not also press the launcher under the finger. The
        // click follows the release at once; any later tap is the user's.
        const swallow = (click: MouseEvent) => { click.preventDefault(); click.stopPropagation(); };
        const disarm = () => window.removeEventListener("click", swallow, { capture: true });
        const released = () => {
          window.removeEventListener("pointerup", released, { capture: true });
          window.removeEventListener("pointercancel", released, { capture: true });
          setTimeout(disarm, 50);
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        window.addEventListener("pointerup", released, { capture: true });
        window.addEventListener("pointercancel", released, { capture: true });
      }, MOBILE_RAIL_HOLD_MS),
    };
  };
  const holdMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = hold.current;
    if (current && current.pointerId === event.pointerId && Math.hypot(event.clientX - current.x, event.clientY - current.y) > 8) cancelHold();
  };
  const enterEditing = () => {
    if (editingRef.current) return;
    // The look the hold was made on is the one arranged.
    onEditingChangeRef.current(true, restingRef.current ? "compact" : "full");
    announce(tr("composer.mobileRailHint"));
  };
  const switchView = (next: MobileRailView) => {
    if (next === viewRef.current) return;
    clearDrag();
    selectionFeedback();
    onViewChange?.(next);
    announce(next === "compact" ? tr("composer.mobileRailViewCompact") : tr("composer.mobileRailViewFull"));
  };

  const compactIndex = (id: string): { run: Run; index: number } | null => {
    const first = compactStart.indexOf(id);
    if (first >= 0) return { run: "start", index: first };
    const second = compactEnd.indexOf(id);
    return second >= 0 ? { run: "end", index: second } : null;
  };
  const cell = (id: string, run: Run | null, index: number) => {
    const item = byId.get(id)!;
    const rest = compactIndex(id);
    // The run the arranged look puts this button in, for drags and arrow keys.
    const editedRun = compactMode ? rest?.run ?? null : run;
    const style: Record<string, string | number> = {};
    // The resting row orders its buttons around the editor (MobileComposerRail.css).
    if (rest) style["--rest-order"] = (rest.run === "start" ? 10 : 30) + rest.index;
    if (editing) style["--mobile-rail-jiggle-delay"] = `${-((index * 3 + (run === "end" ? 1 : 0)) % 4) * 70}ms`;
    return <div key={id} className="mobile-composer-cell" data-run={run ?? undefined} data-launcher-id={id}
      data-compact-run={rest?.run} data-compact-only={run === null || undefined}
      data-dragging={preview?.id === id || undefined}
      data-resting={rest ? id === "host:add" ? "add" : "quick" : undefined}
      data-arrived={id === added || (initialLaunchers && !initialLaunchers.has(id)) ? true : undefined}
      style={Object.keys(style).length ? style as CSSProperties : undefined}>
      <div className="mobile-composer-launcher" inert={editing || undefined} aria-hidden={editing || undefined}>
        {editing && !item.available ? <span className="mobile-composer-glyph">{item.icon}</span> : item.content}
      </div>
      {editing && editedRun && <button type="button" className="mobile-composer-cell-grab"
        aria-label={tr("composer.mobileRailAction", { name: item.title })}
        aria-roledescription={tr("composer.mobileRailMovable")}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary || gesture.current) return;
          gesture.current = lift(id, event, event.currentTarget.parentElement!);
          // The rail holds the pointer: crossing into the run beside Send
          // remounts this cell, which would drop a capture held by the cell.
          rail.current?.setPointerCapture(event.pointerId);
        }}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={(event) => nudge(event, id, editedRun)}
      />}
      {editing && editedRun && (compactMode || !item.required) && <button type="button" className="mobile-composer-cell-remove"
        aria-label={tr("composer.mobileRailRemove", { name: item.title })}
        onClick={() => {
          const editedView: MobileRailView = compactMode ? "compact" : "full";
          commit(withRuns(editedView, removeMobileRailLauncher(viewRuns(editedView), id)));
          announce(tr("composer.mobileRailRemoved", { name: item.title }));
        }}
      ><Icon icon={MinusIcon} size="sm" /></button>}
    </div>;
  };
  // The rail's own buttons lead the tray, so one just removed is in sight. The
  // resting row can carry any button: the engaged rail's come first.
  const inCompact = new Set(mobileRailIds(compactArrangement));
  const hidden = compactMode
    ? catalog.filter((item) => !inCompact.has(item.id))
      .sort((a, b) => Number(placed.has(b.id)) - Number(placed.has(a.id)) || Number(b.defaultVisible) - Number(a.defaultVisible))
    : catalog.filter((item) => !placed.has(item.id) && !item.required)
      .sort((a, b) => Number(b.defaultVisible) - Number(a.defaultVisible));
  const addLauncher = (id: string) => {
    if (compactMode) {
      if (compactFull) return;
      commit(withRuns("compact", { start: compactArrangement.start, end: [...compactArrangement.end, id] }));
    } else commit({ ...arrangement, start: [...arrangement.start, id] });
    setAdded(id);
  };
  const resettable = compactMode ? arrangement.compact !== undefined : !sameMobileRailRuns(arrangement, defaults);
  const reset = () => {
    commit(compactMode ? { ...arrangement, compact: undefined } : { ...defaults, compact: arrangement.compact });
    announce(tr("composer.mobileRailMoved"));
  };
  // One quiet line, only when it helps: how arranging works until the person
  // has arranged once, and why nothing more fits the resting row.
  const tip = compactMode && compactFull && hidden.length > 0
    ? tr("composer.mobileRailCompactFull")
    : !tipDone ? tr("composer.mobileRailTip") : null;

  return <>
    <div ref={rail} className="composer-rail mobile-composer-rail" data-editing={editing || undefined} data-resting={resting || undefined}
      onPointerDownCapture={holdStart}
      onPointerMoveCapture={holdMove}
      onPointerUpCapture={cancelHold}
      onPointerCancelCapture={cancelHold}
      onPointerMove={move}
      onPointerUp={(event) => { if (gesture.current?.pointerId === event.pointerId) drop(); }}
      onPointerCancel={(event) => { if (gesture.current?.pointerId === event.pointerId) clearDrag(); }}
      onLostPointerCapture={(event) => { if (gesture.current?.pointerId === event.pointerId) clearDrag(); }}
      onContextMenu={(event) => {
        // Touch holds are timed above; a right click (or a platform long-press
        // menu) arranges straight away instead of opening the browser menu.
        if (event.target instanceof Element && event.target.closest(".mobile-composer-primary")) return;
        event.preventDefault();
        enterEditing();
      }}
    >
      <div ref={launchers} className="mobile-composer-launchers" role="group" aria-label={tr("composer.mobileRailEdit")}>
        <div className="mobile-composer-run" data-run-box="start">{start.map((id, index) => cell(id, "start", index))}</div>
        <div ref={endRun} className="mobile-composer-run" data-run-box="end" data-empty={end.length === 0 || undefined}>
          {end.map((id, index) => cell(id, "end", index))}
          {compactOnly.map((id, index) => cell(id, null, end.length + index))}
        </div>
      </div>
      <div className="mobile-composer-primary" inert={editing || undefined}><span className="composer-primary">{primary}</span></div>
    </div>
    {editing && <div ref={bar} className="mobile-composer-editor" data-view={view}>
      {tip && <p className="mobile-composer-tip" aria-live="polite">{tip}</p>}
      {/* As in the iPhone's Control Center editor: what the arranged look does
          not carry waits below it as the same tiles, each with a green plus. */}
      {hidden.length > 0 && <section className="mobile-composer-tray" aria-label={tr("composer.mobileRailAdd")} data-full={compactMode && compactFull || undefined}>
        {hidden.map((entry) => {
          // Two buttons can share a name (a package's composer bar and the
          // launcher opening its page); their descriptions tell them apart.
          const detail = "detail" in entry && typeof entry.detail === "string" && entry.detail && hidden.some((other) => other !== entry && other.title === entry.title) ? entry.detail : null;
          const blocked = compactMode && compactFull;
          return <button key={entry.id} type="button" className="mobile-composer-tray-item" data-detail={detail ? true : undefined}
            aria-label={tr("composer.mobileRailAddNamed", { name: detail ? `${entry.title}, ${detail}` : entry.title })}
            aria-disabled={blocked || undefined}
            onClick={() => {
              if (blocked) {
                announce(tr("composer.mobileRailCompactFull"));
                return;
              }
              addLauncher(entry.id);
              announce(tr("composer.mobileRailAdded", { name: entry.title }));
            }}>
            <span className="mobile-composer-tray-tile">
              <span className="mobile-composer-tray-glyph">{entry.icon}</span>
              <span className="mobile-composer-tray-badge" aria-hidden="true"><Icon icon={AddIcon} size="sm" /></span>
            </span>
            <span className="mobile-composer-tray-label" aria-hidden="true">
              <span className="mobile-composer-tray-name">{entry.title}</span>
              {detail && <small>{detail}</small>}
            </span>
          </button>;
        })}
      </section>}
      <div className="mobile-composer-editor-bar">
        <div className="seg mobile-composer-views" role="group" aria-label={tr("composer.mobileRailViews")}>
          {VIEWS.map((option) => <button key={option} type="button" className={option === view ? "on" : undefined}
            aria-pressed={option === view} onClick={() => switchView(option)}>
            {option === "compact" ? tr("composer.mobileRailViewCompact") : tr("composer.mobileRailViewFull")}
          </button>)}
        </div>
        {resettable && <IconButton className="mobile-composer-reset" icon={UndoIcon} label={tr("composer.mobileRailReset")} variant="ghost" onClick={reset} />}
        <Button size="sm" variant="ghost" className="mobile-composer-done" onClick={() => onEditingChange(false)}>{tr("common.done")}</Button>
      </div>
    </div>}
  </>;
}

/** Keyboard and assistive way in: holding is a touch gesture. Visually hidden
 *  until focused, so the rail shows no edit control of its own. */
export function MobileComposerEditEntry({ editing, onChange }: { editing: boolean; onChange: (value: boolean) => void }) {
  const self = useRef<HTMLButtonElement>(null);
  if (editing) return null;
  return <button ref={self} type="button" className="mobile-composer-edit-entry" onClick={() => {
    const card = self.current?.closest(".composer-card");
    onChange(true);
    // This button leaves with the mode it opened; focus moves onto the first launcher.
    requestAnimationFrame(() => card?.querySelector<HTMLElement>(".mobile-composer-cell-grab")?.focus());
  }}>{tr("composer.mobileRailEdit")}</button>;
}
