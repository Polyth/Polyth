// TEMPORARY device diagnostic (2026-11-10, extended 2026-12-06): phone layer
// bugs that no engine here reproduces. A three-finger tap toggles a read-only
// overlay, so one device screenshot settles the cause. It shows:
//   - the geometry the layer rules depend on (viewport, keyboard, frame vars);
//   - every full-screen layer with its box, visibility, pointer-events, z-index
//     and whether it sits under an `inert` ancestor;
//   - `state`: what the shell believes is on screen (view, package layer,
//     Workspace stack phase, Navigator, composer engaged/focused, inert roots);
//   - `hit`: the elements under the last touch, top first: the answer to
//     "what swallows my taps";
//   - `tap`: the last touches and whether a click followed each one;
//   - `was`: the last changes of `state`, so the screenshot also shows how the
//     shell got here. Touches and state changes are recorded from boot, before
//     the overlay is switched on;
//   - `scr`: the transcript's scroll journal (scrollJournal.ts), also kept
//     from boot: what moved the chat in the seconds before the tap. `JUMP` is
//     a frame in which the row being read moved by layout above it and the
//     scroll did not follow (`held`: it did); `LEAP` a scroll that travelled
//     most of a screen in one step. The other lines are the Timeline naming
//     its own decisions. Report "the chat jumped": tap with three fingers
//     right after the jump and send the screenshot.
// Native app only; remove together with its bootstrap call once the reports
// are in (docs/dev/mobile-viewport.md, "Full-height layers").

import { noteScroll, scrollNotes, signedPx } from "./scrollJournal.ts";
import { readerAnchorShift, takeReaderAnchor, type ReaderAnchor } from "./timelineReaderAnchor.ts";

const FLAG = "polyth.viewportProbe";
const LAYERS = ".railbar:has(> :is(.rail-fullscreen, .panel-sheet)), .rail-fullscreen, .panel-sheet, .module-view--main, "
  + ".sheet-backdrop[data-stack], .scrim.settings-scrim, .sidebar.open, .mobile-navigator";
const MAX_LAYERS = 7;
const MAX_TAPS = 3;
const MAX_TRAIL = 5;
const MAX_SCROLL_NOTES = 9;
/** Layout that moved the row being read by less than this is not reported. */
const SHIFT_MIN_PX = 16;

interface TapRecord { at: number; x: number; y: number; target: string; click: string | null }
interface TrailRecord { at: number; state: string }

let overlay: HTMLElement | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
const taps: TapRecord[] = [];
const trail: TrailRecord[] = [];

const px = (value: number) => String(Math.round(value));

function nameOf(el: Element | null, classes = 2): string {
  if (!el) return "-";
  const names = String((el as HTMLElement).className ?? "").split(/\s+/).filter(Boolean).slice(0, classes);
  return [el.tagName.toLowerCase(), ...names].join(".");
}

function layerLine(el: Element): string {
  const r = el.getBoundingClientRect();
  const c = getComputedStyle(el);
  return `${nameOf(el)} rect=${px(r.top)}..${px(r.bottom)} pos=${c.position} top=${c.top} h=${c.height} pad=${c.paddingTop}/${c.paddingBottom}`
    + ` tf=${c.transform === "none" ? "-" : c.transform} vis=${c.visibility} op=${c.opacity} pe=${c.pointerEvents} z=${c.zIndex}`
    + `${el.closest("[inert]") ? " INERT" : ""} st=${(el as HTMLElement).scrollTop}`;
}

/** What the shell believes is on screen, read from the DOM it rendered. */
function shellStateLine(doc: Document = document): string {
  const app = doc.querySelector(".app");
  const view = app ? String(app.className).split(/\s+/).filter((name) => /^(mode|view)-/.test(name)).join("+") || "-" : "-";
  const pane = doc.querySelector(".railbar > :is(.rail-fullscreen, .panel-sheet)");
  const paneState = pane
    ? `${pane.classList.contains("panel-sheet") ? "sheet" : "layer"}${pane.classList.contains("rail-exiting") ? "(exiting)" : ""}`
    : doc.querySelector(".module-view--main") ? "main" : "-";
  const stack = doc.querySelector<HTMLElement>(".sheet-backdrop[data-stack]")?.dataset.stack ?? "-";
  const navigator = doc.querySelector(".mobile-navigator");
  const nav = navigator ? (navigator.classList.contains("is-parked") ? "parked" : "open") : "-";
  const composer = doc.querySelector(".composer-mobile");
  const comp = composer
    ? `${composer.classList.contains("composer-input-active") ? "engaged" : "rest"}${composer.matches(":focus-within") ? "+focus" : ""}`
    : "-";
  const inert = Array.from(doc.querySelectorAll("[inert]")).slice(0, 4).map((el) => nameOf(el, 1)).join(",") || "-";
  return `view=${view} pane=${paneState} ws=${stack} nav=${nav} comp=${comp} inert=${inert}`;
}

function recordState(): void {
  const state = shellStateLine();
  if (trail[trail.length - 1]?.state === state) return;
  trail.push({ at: Date.now(), state });
  if (trail.length > MAX_TRAIL + 1) trail.shift();
}

const ago = (at: number) => `-${((Date.now() - at) / 1000).toFixed(1)}s`;

function hitLine(): string {
  const last = taps[taps.length - 1];
  const x = last?.x ?? window.innerWidth / 2;
  const y = last?.y ?? window.innerHeight / 2;
  const chain = document.elementsFromPoint(x, y).filter((el) => el !== overlay).slice(0, 4).map((el) => nameOf(el));
  return `hit@${px(x)},${px(y)}${last ? "" : "(centre)"}=${chain.join(" < ") || "-"}`;
}

// ---- transcript scroll journal ------------------------------------------------
// One measurement per painted scroll frame (and per touch): the text a third of
// the way down the reading area is followed by its layout offset, which neither
// a scroll nor a transform changes. An offset that moved is layout above the
// reader, further up the history or in the very answer being read.

interface ScrollTrack {
  el: HTMLElement;
  scrollTop: number;
  scrollHeight: number;
  rows: number;
  place: ReaderAnchor | null;
  at: number;
}

let track: ScrollTrack | null = null;
let fingers = 0;
let liftedAt = 0;
let measureFrame = 0;

function touchPhase(): string {
  if (fingers > 0) return "finger";
  const since = Date.now() - liftedAt;
  return liftedAt > 0 && since < 3000 ? `lift+${since}ms` : "rest";
}

/** The transcript row a third of the way down the reading area, and the text
 *  of it that stands there. */
function readingPlace(el: HTMLElement): ReaderAnchor | null {
  const r = el.getBoundingClientRect();
  if (r.height <= 0) return null;
  const down = Math.min(160, r.height / 3);
  let node = document.elementFromPoint(r.left + r.width / 2, r.top + down);
  while (node && node.parentElement !== el) node = node.parentElement;
  return node instanceof HTMLElement ? takeReaderAnchor(el, node, el.scrollTop + down) : null;
}

function measureTimeline(el: HTMLElement | null, why: string): void {
  if (!el || !el.isConnected) return;
  const now = Date.now();
  const before = track?.el === el ? track : null;
  const scrollTop = el.scrollTop;
  const scrollHeight = el.scrollHeight;
  const rows = el.childElementCount;
  let place = before?.place ?? null;
  const shift = place === null ? undefined : readerAnchorShift(el, place)?.total;
  if (before && place && shift !== undefined) {
    const moved = scrollTop - before.scrollTop;
    const facts = `st${signedPx(moved)}@${px(scrollTop)} h${signedPx(scrollHeight - before.scrollHeight)} n${before.rows}>${rows} ${now - before.at}ms`;
    if (Math.abs(shift) >= SHIFT_MIN_PX) {
      const followed = Math.abs(shift - moved) <= Math.abs(shift) / 2;
      noteScroll(`${followed ? "held" : "JUMP"} ${why} ${touchPhase()} lay${signedPx(shift)} ${facts} ${nameOf(place.row, 1)}`);
    } else if (Math.abs(moved) > Math.max(400, el.clientHeight * 0.8) && now - before.at < 120) {
      noteScroll(`LEAP ${why} ${touchPhase()} ${facts}`);
    }
  } else if (before?.place) {
    noteScroll(`row gone ${why} ${touchPhase()} st${signedPx(scrollTop - before.scrollTop)}@${px(scrollTop)} n${before.rows}>${rows}`);
    place = null;
  }
  // Follow what is still in the reading area; otherwise pick again.
  const seen = place === null || shift === undefined ? Number.NaN : place.top + shift - scrollTop;
  if (!(place && seen < el.clientHeight * 0.7 && seen + (place.block ?? place.row).offsetHeight > 0)) place = readingPlace(el);
  else place = { ...place, offset: place.row.offsetTop, top: place.top + (shift ?? 0) };
  track = { el, scrollTop, scrollHeight, rows, place, at: now };
}

const timelineOf = (target: EventTarget | null): HTMLElement | null =>
  target instanceof Element ? target.closest<HTMLElement>(".timeline") : null;

function watchTimelineScroll(): void {
  // After every scroll handler of the frame and before its paint: what the
  // reader is about to see.
  document.addEventListener("scroll", (event) => {
    const el = event.target instanceof HTMLElement && event.target.classList.contains("timeline") ? event.target : null;
    if (!el || measureFrame) return;
    measureFrame = requestAnimationFrame(() => { measureFrame = 0; measureTimeline(el, "scroll"); });
  }, { passive: true, capture: true });
  window.addEventListener("touchstart", (event) => {
    fingers = event.touches.length;
    if (fingers === 1) measureTimeline(timelineOf(event.target) ?? track?.el ?? null, "touch");
  }, { passive: true, capture: true });
  const lifted = (event: TouchEvent) => {
    fingers = event.touches.length;
    if (fingers > 0) return;
    liftedAt = Date.now();
    measureTimeline(track?.el ?? null, "lift");
  };
  window.addEventListener("touchend", lifted, { passive: true, capture: true });
  window.addEventListener("touchcancel", lifted, { passive: true, capture: true });
}

function snapshot(): string {
  recordState();
  // Layout that moved at rest raised no scroll event: measure it now.
  measureTimeline(track?.el?.isConnected ? track.el : document.querySelector<HTMLElement>(".timeline"), "now");
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const vv = window.visualViewport;
  const lines = [
    `vv h=${px(vv?.height ?? 0)} off=${px(vv?.offsetTop ?? 0)} page=${px(vv?.pageTop ?? 0)} inner=${window.innerHeight} client=${root.clientHeight} scrollY=${px(window.scrollY)}`,
    `kb=${document.body.dataset.keyboard} src=${document.body.dataset.keyboardSource} frame=${root.dataset.keyboardFrame}`,
    `ftop=${css.getPropertyValue("--visual-frame-top")} fbot=${css.getPropertyValue("--visual-frame-bottom")} lfb=${css.getPropertyValue("--layer-frame-bottom")} inset=${css.getPropertyValue("--keyboard-inset")} vvh=${css.getPropertyValue("--visual-vh")}`,
  ];
  const rootEl = document.getElementById("root");
  if (rootEl) lines.push(`#root rect=${px(rootEl.getBoundingClientRect().top)}..${px(rootEl.getBoundingClientRect().bottom)}`);
  for (const el of Array.from(document.querySelectorAll(LAYERS)).slice(0, MAX_LAYERS)) lines.push(layerLine(el));
  lines.push(`state ${shellStateLine()}`);
  lines.push(hitLine());
  for (const tap of taps.slice(-MAX_TAPS)) {
    lines.push(`tap ${ago(tap.at)} ${px(tap.x)},${px(tap.y)} on=${tap.target} click=${tap.click ?? "NONE"}`);
  }
  // The newest entry is the current state, already printed above.
  for (const entry of trail.slice(0, -1).slice(-MAX_TRAIL)) lines.push(`was ${ago(entry.at)} ${entry.state}`);
  for (const note of scrollNotes().slice(-MAX_SCROLL_NOTES)) lines.push(`scr ${ago(note.at)} ${note.text}`);
  const active = document.activeElement as HTMLElement | null;
  lines.push(`active=${active ? nameOf(active, 1) : "-"}`);
  const scrolled: string[] = [];
  for (let el = active; el; el = el.parentElement) {
    if (el.scrollTop || el.scrollLeft) scrolled.push(`${String(el.className).split(/\s+/)[0] || el.tagName.toLowerCase()}=${el.scrollTop}`);
  }
  lines.push(`scrolled=${scrolled.join(",") || "-"}`);
  return lines.join("\n");
}

function show(): void {
  if (overlay) return;
  overlay = document.createElement("pre");
  overlay.setAttribute("aria-hidden", "true");
  overlay.style.cssText = "position:fixed;left:0;right:0;top:var(--safe-top,0px);z-index:2147483647;margin:0;padding:4px 6px;"
    + "font:9px/1.25 ui-monospace,monospace;white-space:pre-wrap;word-break:break-all;color:#fff;background:rgba(0,0,0,.78);pointer-events:none";
  document.documentElement.appendChild(overlay);
  const update = () => { if (overlay) overlay.textContent = snapshot(); };
  update();
  timer = setInterval(update, 250);
}

function hide(): void {
  if (timer) clearInterval(timer);
  timer = null;
  overlay?.remove();
  overlay = null;
}

export function startViewportProbe(): void {
  if (typeof window === "undefined") return;
  let enabled = false;
  try { enabled = localStorage.getItem(FLAG) === "1"; } catch { /* storage unavailable */ }
  if (enabled) show();
  recordState();
  watchTimelineScroll();
  window.addEventListener("touchstart", (event) => {
    if (event.touches.length === 3) {
      enabled = !enabled;
      try { localStorage.setItem(FLAG, enabled ? "1" : "0"); } catch { /* storage unavailable */ }
      if (enabled) show(); else hide();
      return;
    }
    const touch = event.touches.length === 1 ? event.touches[0] : null;
    if (!touch) return;
    recordState();
    taps.push({ at: Date.now(), x: touch.clientX, y: touch.clientY, target: nameOf(event.target as Element | null), click: null });
    if (taps.length > MAX_TAPS) taps.shift();
  }, { passive: true, capture: true });
  // The state a touch left behind: read after the shell has reacted to it.
  window.addEventListener("touchend", () => { setTimeout(recordState, 400); }, { passive: true, capture: true });
  window.addEventListener("click", (event) => {
    const last = taps[taps.length - 1];
    if (last && last.click === null && Date.now() - last.at < 1500) last.click = nameOf(event.target as Element | null);
  }, { capture: true });
}
