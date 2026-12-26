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
import { useUiSettings } from "../../uiPrefs.ts";
import { announce } from "../a11y/live.tsx";
import { SlotBoundary, useSlotVersion, type SlotContext } from "../slots/SlotHost.ts";
import WidgetGlyph from "../WidgetGlyph.tsx";
import { AddIcon, Icon, Menu, MinusIcon, ViewOptionsIcon } from "../ui/index.ts";
import TapHaptic from "../ui/TapHaptic.tsx";
import { ComposerEditBar, ComposerEditTray, type TrayEntry } from "./MobileComposerEditor.tsx";

/** A finger resting on a composer button this long opens the button's menu
 *  (or, when the person chose so in Settings, starts arranging). */
export const MOBILE_RAIL_HOLD_MS = 500;
/** A hold ends once the finger travels this far. */
const HOLD_SLOP = 8;
/** A press becomes a drag here. */
const DRAG_SLOP = 6;
/** The finger is this far into the tray before a rail button counts as
 *  dropped there, so a sagging finger removes nothing. */
const TRAY_REACH = 14;
const UNDO_LIMIT = 20;
/** How long after a drop its click may still arrive (TapHaptic waits a little). */
const DROP_CLICK_MS = 120;
const GLIDE = "mobile-composer-glide";
const COMPOSER_SLOTS = ["composer.leading", "composer.trailing", "composer.execution"] as const;
type Run = "start" | "end";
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
  from: "rail" | "tray";
  /** The look's runs when the button was lifted, and as shown now. */
  home: MobileRailRuns;
  runs: MobileRailRuns;
  /** Pointer offset from the button's middle, so it stays under the finger. */
  grabX: number;
  grabY: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  moved: boolean;
  /** The finger has been over the rail. The card grows as arranging starts, so
   *  a hold that began it may find the tray under the finger: only a button
   *  carried down from the rail is being taken off it. */
  onRail: boolean;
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
  /** The button being carried and where the arranged look shows it meanwhile;
   *  `out` while a release would take it off the rail. */
  const [drag, setDrag] = useState<{ id: string; view: MobileRailView; runs: MobileRailRuns; out: boolean } | null>(null);
  /** What each change of this arranging replaced, newest last. */
  const [undo, setUndo] = useState<readonly MobileRailArrangement[]>([]);
  /** The button whose hold menu is open, and the look it was held on. */
  const [menu, setMenu] = useState<{ id: string; view: MobileRailView } | null>(null);
  const menuAnchor = useRef<HTMLElement | null>(null);
  const { composerHold } = useUiSettings();
  const [tipDone, setTipDone] = useState(tipSeen);
  const compactMode = editing && view === "compact";
  const viewRef = useRef(view);
  viewRef.current = view;
  const restingRef = useRef(resting);
  restingRef.current = resting;
  const gesture = useRef<Gesture | null>(null);
  /** What follows the finger; its cell stays behind as the empty place. */
  const ghost = useRef<HTMLDivElement>(null);
  /** The tile pulled out of the tray: the click that may end its drag must not
   *  also add it. */
  const carried = useRef<string | null>(null);
  const frame = useRef<number | null>(null);
  /** The held cell shrinks while the hold counts down (`data-holding`), so the
   *  press visibly answers before anything opens. */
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
  const presented = drag?.view === "full" ? drag.runs : arrangement;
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
  const compactPresented = drag?.view === "compact" ? drag.runs : compactArrangement;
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

  /** Where every shown button stands, for the reflow to glide from. */
  const remember = () => rail.current?.querySelectorAll<HTMLElement>("[data-launcher-id]").forEach((node) => {
    const box = node.getBoundingClientRect();
    if (box.width) beforeMove.current.set(node.dataset.launcherId!, box);
  });
  const store = (next: MobileRailArrangement) => {
    remember();
    writeMobileRail(storageKey, next);
    tapFeedback();
  };
  const commit = (next: MobileRailArrangement) => {
    setUndo((steps) => [...steps.slice(1 - UNDO_LIMIT), arrangement]);
    store(next);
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
  const stepBack = () => {
    const previous = undo.at(-1);
    if (!previous) return;
    setUndo(undo.slice(0, -1));
    store(previous);
    announce(tr("composer.mobileRailMoved"));
  };
  const clearDrag = () => {
    const current = gesture.current;
    gesture.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    if (current && rail.current?.hasPointerCapture(current.pointerId)) rail.current.releasePointerCapture(current.pointerId);
    if (carried.current) setTimeout(() => { carried.current = null; }, DROP_CLICK_MS);
    setDrag(null);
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
    setMenu(null);
    if (!editing) {
      setUndo([]);
      return;
    }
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
      if (!target || rail.current?.contains(target) || bar.current?.contains(target) || target.closest(".mobile-composer-edit-bar")) return;
      if (target.closest(".ui-menu, .ui-menu-sheet, [role='dialog'], [role='menu']")) return;
      onEditingChangeRef.current(false);
    };
    // Writing goes on: the message comes first, and typing into a composer
    // still being arranged would be a surprise.
    const typing = () => onEditingChangeRef.current(false);
    // Once something is lifted the touch is the drag's: neither the rail nor
    // the tray may pan with it.
    const keep = (event: TouchEvent) => { if (gesture.current?.moved && event.cancelable) event.preventDefault(); };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", clearDrag);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("beforeinput", typing);
    document.addEventListener("touchmove", keep, { passive: false });
    return () => {
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", clearDrag);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("beforeinput", typing);
      document.removeEventListener("touchmove", keep);
      clearDrag();
    };
  }, [editing, storageKey, view]);
  useEffect(() => {
    // A launcher lifted by a hold began as a touch the browser may pan (the
    // leading run scrolls), which would cancel the drag. Once something is
    // lifted, the rail keeps the touch for itself.
    const node = rail.current;
    const keep = (event: TouchEvent) => { if (gesture.current?.from === "rail" && event.cancelable) event.preventDefault(); };
    node?.addEventListener("touchmove", keep, { passive: false });
    return () => {
      node?.removeEventListener("touchmove", keep);
      cancelHold();
    };
  }, []);

  // Reflow: every launcher that changed place glides from where it was; one
  // added from the tray or let go by the finger, from there.
  const order = `${start.join(",")}|${end.join(",")}|${compactStart.join(",")}|${compactEnd.join(",")}`;
  useLayoutEffect(() => {
    const duration = surfaceMotionDurationMs();
    const lifted = gesture.current?.moved ? gesture.current.id : null;
    if (duration) rail.current?.querySelectorAll<HTMLElement>("[data-launcher-id]").forEach((node) => {
      const id = node.dataset.launcherId!;
      const previous = beforeMove.current.get(id);
      if (!previous || !node.animate || id === lifted) return;
      for (const animation of node.getAnimations()) if (animation.id === GLIDE) animation.cancel();
      const next = node.getBoundingClientRect();
      // Middles, not corners: a tray tile and a rail cell differ in size.
      const x = previous.x + previous.width / 2 - next.x - next.width / 2;
      const y = previous.y + previous.height / 2 - next.y - next.height / 2;
      if (!next.width || (!x && !y)) return;
      node.animate([{ translate: `${x}px ${y}px` }, { translate: "0 0" }], {
        id: GLIDE, duration, easing: getComputedStyle(node).getPropertyValue("--motion-ease").trim() || "ease-out",
      });
    });
    beforeMove.current.clear();
  }, [order, raw, drag === null]);
  useLayoutEffect(() => { place(); }, [drag?.id]);

  /** What the cells are laid out in: the launchers box, or the card while the
   *  rail dissolves into the resting row. */
  function layoutRoot(): HTMLElement | null {
    return restingRef.current ? rail.current?.closest<HTMLElement>(".composer-card") ?? null : launchers.current;
  }

  /** Keep the carried button under the finger. */
  function place() {
    const current = gesture.current;
    const node = ghost.current;
    if (!current?.moved || !node) return;
    const box = node.offsetParent as HTMLElement | null;
    const origin = box?.getBoundingClientRect();
    const x = current.x - current.grabX - node.offsetWidth / 2 - (origin ? origin.left + box!.clientLeft : 0);
    const y = current.y - current.grabY - node.offsetHeight / 2 - (origin ? origin.top + box!.clientTop : 0);
    node.style.transform = `translate(${x}px, ${y}px)`;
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

  const lift = (id: string, from: Gesture["from"], event: PointerEvent<HTMLElement>, node: HTMLElement): Gesture => {
    const rect = node.getBoundingClientRect();
    const home = viewRuns(from === "rail" && !editingRef.current ? heldView() : view);
    return {
      pointerId: event.pointerId, id, from, home, runs: home, moved: false, onRail: editingRef.current,
      grabX: event.clientX - rect.left - rect.width / 2, grabY: event.clientY - rect.top - rect.height / 2,
      startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY,
    };
  };
  const removable = (id: string) => compactMode || !byId.get(id)?.required;
  const drop = () => {
    const current = gesture.current;
    if (current?.moved && !sameMobileRailRuns(current.runs, current.home)) {
      const stays = mobileRailIds(current.runs).includes(current.id);
      const name = byId.get(current.id)?.title ?? "";
      // Persist first, then drop the preview: the saved order is already
      // what is on screen, so nothing jumps back for a frame.
      commit(withRuns(view, current.runs));
      announce(!stays ? tr("composer.mobileRailRemoved", { name }) : current.from === "tray" ? tr("composer.mobileRailAdded", { name }) : tr("composer.mobileRailMoved"));
    } else if (current?.moved) remember();
    // The carried button settles from under the finger into its place.
    if (current?.moved && ghost.current) beforeMove.current.set(current.id, ghost.current.getBoundingClientRect());
    clearDrag();
  };
  /** The visible buttons of each run of the look being arranged. */
  const visibleRuns = (): MobileRailRuns => compactMode ? { start: compactStart, end: compactEnd } : { start, end };
  const move = (event: PointerEvent<HTMLElement>) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    current.x = event.clientX;
    current.y = event.clientY;
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    if (!current.moved) {
      if (Math.hypot(dx, dy) < DRAG_SLOP) return;
      // Sideways the tray scrolls; a button leaves it upward, to the rail.
      if (current.from === "tray" && event.pointerType !== "mouse" && (dy > 0 || Math.abs(dx) > Math.abs(dy))) {
        gesture.current = null;
        return;
      }
      current.moved = true;
      if (current.from === "tray") carried.current = current.id;
      // The rail holds the pointer: crossing between the runs remounts a cell,
      // which would drop a capture held by the cell.
      try { rail.current?.setPointerCapture(event.pointerId); } catch { /* the finger already lifted */ }
      tapFeedback();
    }
    event.preventDefault();
    const tray = bar.current?.getBoundingClientRect();
    const inTray = !!tray && tray.height > 0 && event.clientY > tray.top + TRAY_REACH;
    if (!inTray) current.onRail = true;
    const overTray = inTray && current.onRail;
    const base = current.runs;
    let next = base;
    if (current.from === "tray" && (overTray || (compactMode && compactFull))) next = current.home;
    else if (overTray) next = removable(current.id) ? removeMobileRailLauncher(base, current.id) : base;
    else {
      const { run, index } = target(current.id, event.clientX, event.clientY);
      // Hidden ids keep their order but are not counted by the hit test, so map
      // the visible index back into the full run before moving.
      const anchor = visibleRuns()[run].filter((value) => value !== current.id)[index];
      const full = base[run].filter((value) => value !== current.id);
      next = moveMobileRailLauncher(base, current.id, run, anchor === undefined || !full.includes(anchor) ? full.length : full.indexOf(anchor));
    }
    const out = overTray && !mobileRailIds(next).includes(current.id);
    const changed = !sameMobileRailRuns(next, base);
    if (changed) {
      remember();
      current.runs = next;
      selectionFeedback();
    }
    if (changed || drag?.id !== current.id || drag.out !== out) setDrag({ id: current.id, view, runs: next, out });
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(place);
  };
  /** Pointer handlers shared by the rail and the tray under it. */
  const dragHandlers = {
    onPointerMove: move,
    onPointerUp: (event: PointerEvent<HTMLElement>) => { if (gesture.current?.pointerId === event.pointerId) drop(); },
    onPointerCancel: (event: PointerEvent<HTMLElement>) => { if (gesture.current?.pointerId === event.pointerId) clearDrag(); },
  };

  /** Arrow keys move the focused launcher one place along the row; crossing
   *  the space between the runs (or the resting row's editor) moves it beside
   *  Send or back. */
  const nudge = (event: KeyboardEvent<HTMLElement>, id: string, run: Run) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const direction = document.documentElement.dir === "rtl" ? -step : step;
    const base = viewRuns(view);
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
    commit(withRuns(view, next));
    announce(tr("composer.mobileRailMoved"));
    requestAnimationFrame(() => cellNode(rail.current, id)?.querySelector<HTMLElement>(".mobile-composer-cell-grab")?.focus());
  };

  /** The look on screen, which a hold is made on. */
  function heldView(): MobileRailView {
    return restingRef.current ? "compact" : "full";
  }
  // Holding a button of the rail opens its menu, which names the button and
  // leads into arranging: a finger that only rested there changes nothing, and
  // the tap that does change the mode is one every phone can answer with a
  // haptic (TapHaptic.tsx). Touch only: a mouse press on the mic is
  // push-to-talk, and a right click (below) is the pointer's way in.
  const holdStart = (event: PointerEvent<HTMLDivElement>) => {
    cancelHold();
    // A second finger is a pinch or a resting hand, not a hold.
    if (editingRef.current || composerHold === "off" || event.pointerType === "mouse" || !event.isPrimary || event.button !== 0) return;
    const pressed = event.target instanceof Element ? event.target : null;
    const node = pressed?.closest<HTMLElement>("[data-launcher-id]");
    // Empty rail is where a thumb rests; a control with a hold of its own keeps it.
    if (!node || pressed?.closest("[data-own-hold]")) return;
    const pointerId = event.pointerId;
    const held = composerHold === "edit" ? lift(node.dataset.launcherId!, "rail", event, node) : null;
    node.setAttribute("data-holding", "");
    hold.current = {
      pointerId, x: event.clientX, y: event.clientY, node,
      timer: setTimeout(() => {
        node.removeAttribute("data-holding");
        hold.current = null;
        if (held) {
          pendingLift.current = held;
          enterEditing(heldView());
        } else openMenu(node);
        // The release must not also press the launcher under the finger. The
        // click follows the release at once; any later tap is the user's.
        const swallow = (click: MouseEvent) => { click.preventDefault(); click.stopPropagation(); };
        const disarm = () => window.removeEventListener("click", swallow, { capture: true });
        // The finger's touch stays with the node it landed on, which leaves
        // the page when its button crosses between the runs: only that node
        // can still keep the browser from panning and cancelling the drag.
        const keep = (touch: TouchEvent) => { if (gesture.current && touch.cancelable) touch.preventDefault(); };
        if (held) pressed!.addEventListener("touchmove", keep as EventListener, { passive: false });
        const released = () => {
          pressed!.removeEventListener("touchmove", keep as EventListener);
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
    if (current && current.pointerId === event.pointerId && Math.hypot(event.clientX - current.x, event.clientY - current.y) > HOLD_SLOP) cancelHold();
  };
  function openMenu(node: HTMLElement) {
    menuAnchor.current = node;
    pressFeedback();
    setMenu({ id: node.dataset.launcherId!, view: heldView() });
  }
  function enterEditing(from: MobileRailView) {
    if (editingRef.current) return;
    // The look the hold was made on is the one arranged.
    onEditingChangeRef.current(true, from);
    announce(tr("composer.mobileRailHint"));
  }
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
  const remove = (id: string) => {
    commit(withRuns(view, removeMobileRailLauncher(viewRuns(view), id)));
    announce(tr("composer.mobileRailRemoved", { name: byId.get(id)?.title ?? "" }));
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
      data-carried={drag?.id === id || undefined}
      data-held={menu?.id === id || undefined}
      data-resting={rest ? id === "host:add" ? "add" : "quick" : undefined}
      data-arrived={initialLaunchers && !initialLaunchers.has(id) ? true : undefined}
      style={Object.keys(style).length ? style as CSSProperties : undefined}>
      <div className="mobile-composer-launcher" inert={editing || undefined} aria-hidden={editing || undefined}>
        {editing && !item.available ? <span className="mobile-composer-glyph">{item.icon}</span> : item.content}
      </div>
      {editing && editedRun && <button type="button" className="mobile-composer-cell-grab"
        aria-label={tr("composer.mobileRailAction", { name: item.title })}
        aria-roledescription={tr("composer.mobileRailMovable")}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary || gesture.current) return;
          gesture.current = lift(id, "rail", event, event.currentTarget.parentElement!);
          rail.current?.setPointerCapture(event.pointerId);
        }}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if ((event.key === "Delete" || event.key === "Backspace") && removable(id)) {
            event.preventDefault();
            remove(id);
          } else nudge(event, id, editedRun);
        }}
      />}
      {editing && editedRun && removable(id) && <button type="button" className="mobile-composer-cell-remove"
        aria-label={tr("composer.mobileRailRemove", { name: item.title })}
        onClick={() => remove(id)}
      ><Icon icon={MinusIcon} size="sm" /><TapHaptic /></button>}
    </div>;
  };
  // The rail's own buttons lead the tray, so one just removed is in sight. The
  // resting row can carry any button: the engaged rail's come first. A button
  // being carried in or out keeps its tile, so the tray does not shift under
  // the finger.
  const inCompact = new Set(mobileRailIds(compactArrangement));
  const hidden = compactMode
    ? catalog.filter((item) => !inCompact.has(item.id))
      .sort((a, b) => Number(placed.has(b.id)) - Number(placed.has(a.id)) || Number(b.defaultVisible) - Number(a.defaultVisible))
    : catalog.filter((item) => !placed.has(item.id) && !item.required)
      .sort((a, b) => Number(b.defaultVisible) - Number(a.defaultVisible));
  const full = compactMode && compactFull && hidden.length > 0;
  const trayEntries: TrayEntry[] = hidden.map((entry) => {
    // Two buttons can share a name (a package's composer bar and the launcher
    // opening its page); their descriptions tell them apart.
    const detail = "detail" in entry && typeof entry.detail === "string" && entry.detail && hidden.some((other) => other !== entry && other.title === entry.title) ? entry.detail : null;
    return { id: entry.id, title: entry.title, detail, icon: entry.icon, carried: drag?.id === entry.id };
  });
  const addLauncher = (entry: TrayEntry, tile: HTMLElement) => {
    if (carried.current === entry.id) return;
    if (full) {
      announce(tr("composer.mobileRailCompactFull"));
      return;
    }
    if (compactMode) commit(withRuns("compact", { start: compactArrangement.start, end: [...compactArrangement.end, entry.id] }));
    else commit({ ...arrangement, start: [...arrangement.start, entry.id] });
    // It flies from its tile to its place on the rail.
    beforeMove.current.set(entry.id, tile.getBoundingClientRect());
    announce(tr("composer.mobileRailAdded", { name: entry.title }));
  };
  const resettable = compactMode ? arrangement.compact !== undefined : !sameMobileRailRuns(arrangement, defaults);
  const reset = () => {
    commit(compactMode ? { ...arrangement, compact: undefined } : { ...defaults, compact: arrangement.compact });
    announce(tr("composer.mobileRailMoved"));
  };
  // One quiet line: how arranging works until the person has arranged once,
  // why nothing more fits the resting row, else what stands below it.
  const note = full ? tr("composer.mobileRailCompactFull") : !tipDone ? tr("composer.mobileRailTip") : hidden.length > 0 ? tr("composer.mobileRailAdd") : "";
  const ghostItem = drag ? byId.get(drag.id) : undefined;
  const menuItem = menu ? byId.get(menu.id) : undefined;
  const menuDetail = menuItem && "detail" in menuItem && typeof menuItem.detail === "string" ? menuItem.detail : "";

  return <>
    {editing && <ComposerEditBar view={view} onView={switchView} onUndo={undo.length > 0 ? stepBack : undefined} onDone={() => { tapFeedback(); onEditingChange(false); }} />}
    <div ref={rail} className="composer-rail mobile-composer-rail" data-editing={editing || undefined} data-resting={resting || undefined}
      onPointerDownCapture={holdStart}
      onPointerMoveCapture={holdMove}
      onPointerUpCapture={cancelHold}
      onPointerCancelCapture={cancelHold}
      {...dragHandlers}
      onLostPointerCapture={(event) => { if (gesture.current?.pointerId === event.pointerId) clearDrag(); }}
      onContextMenu={(event) => {
        // Touch holds are timed above, and Android raises this at the same
        // hold; a right click opens the menu straight away.
        const node = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-launcher-id]") : null;
        if (!node) return;
        event.preventDefault();
        if (editingRef.current || menu || (event.nativeEvent as { pointerType?: string }).pointerType === "touch") return;
        openMenu(node);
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
    {editing && <ComposerEditTray boxRef={bar} entries={trayEntries} note={note} full={full} receiving={drag?.out === true}
      onReset={resettable ? reset : undefined}
      onAdd={addLauncher}
      onPress={(entry, event, tile) => {
        if (event.button !== 0 || !event.isPrimary || gesture.current) return;
        gesture.current = lift(entry.id, "tray", event, tile);
      }}
      handlers={dragHandlers}
    />}
    {drag && ghostItem && <div ref={ghost} className="mobile-composer-ghost" data-out={drag.out || undefined} aria-hidden="true">
      <span className="mobile-composer-tile">{ghostItem.icon}</span>
    </div>}
    <Menu label={menuItem?.title ?? tr("composer.mobileRailEdit")} open={menuItem !== undefined} onOpenChange={(open) => { if (!open) setMenu(null); }}
      anchorRef={menuAnchor} className="mobile-composer-menu"
      header={menuItem && <div className="mobile-composer-menu-head">
        <strong>{menuItem.title}</strong>
        {menuDetail && menuDetail !== menuItem.title && <span>{menuDetail}</span>}
      </div>}
      entries={[{ id: "edit", label: tr("composer.mobileRailEditButtons"), icon: ViewOptionsIcon, haptic: true, onSelect: () => enterEditing(menu?.view ?? heldView()) }]}
    >{() => null}</Menu>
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
