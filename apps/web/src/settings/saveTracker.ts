// What the Settings window shows about saving: one status line in the page
// header (the whole picture) and a mark on the row the person just changed.
//
// Writers are "channels": the synced account blob (settingsSync.ts) and every
// store-backed settings document (autosave.ts). A channel reports the life of
// its changes — changed → sent → confirmed / waiting / failed — and this module
// turns that into UI state. It never decides whether something is saved; the
// channels report only what their server confirmed.

/** Rows a change can be attributed to. `Row` from settings/parts renders
 *  `.settings-row`; a package with its own markup can tag `data-autosave-row`. */
const ROW_SELECTOR = "[data-autosave-row], .settings-row";
/** A change counts as the person's Settings edit only this long after their
 *  last interaction inside the Settings window (covers debounced writers). */
const INTERACTION_WINDOW_MS = 5000;
/** How long a row keeps its check mark after the server confirmed it. */
const ROW_SAVED_MS = 1600;
/** How long "Saved · Undo" stays before it settles to "All changes saved". */
const UNDO_WINDOW_MS = 6000;

export type ChannelState = "idle" | "saving" | "saved" | "waiting" | "error" | "invalid" | "conflict";
export type RowMarkState = "saving" | "saved" | "waiting" | "error";

export interface RowMark {
  state: RowMarkState;
  message?: string;
}

export type SummaryState = "none" | "settled" | "saving" | "saved" | "reverted" | "waiting" | "error" | "invalid" | "conflict";

export interface SaveSummary {
  state: SummaryState;
  /** Number of changes behind a waiting/error/invalid/conflict state. */
  count: number;
  message?: string;
  /** Present while the last confirmed save can still be undone. */
  undo?: () => void;
}

interface Channel {
  id: string;
  /** Changes made in Settings but not yet on the wire. */
  pending: Set<Element | null>;
  /** Changes in the request currently on the wire. */
  sent: Set<Element | null>;
  state: ChannelState;
  message?: string;
  undo?: () => void;
  undoUntil: number;
  reverted: boolean;
  /** Rows of the last confirmed save (what Undo puts back). */
  lastRows: (Element | null)[];
  /** Tracked only once a Settings change was attributed to it. */
  active: boolean;
}

const channels = new Map<string, Channel>();
const rowMarks = new Map<Element, RowMark>();
const rowTimers = new Map<Element, ReturnType<typeof setTimeout>>();
const rowListeners = new Map<Element, Set<() => void>>();
const summaryListeners = new Set<() => void>();
let interaction: { row: Element | null; at: number } | null = null;
let touched = false;
let undoing = false;
let summary: SaveSummary = { state: "none", count: 0 };
let settleTimer: ReturnType<typeof setTimeout> | undefined;

function channel(id: string): Channel {
  let c = channels.get(id);
  if (!c) {
    c = { id, pending: new Set(), sent: new Set(), state: "idle", undoUntil: 0, reverted: false, lastRows: [], active: false };
    channels.set(id, c);
  }
  return c;
}

/** Called by the Settings shell (capture phase) for every input/change/click
 *  inside the Settings window, before the page's own handler runs. */
export function noteSettingsInteraction(target: EventTarget | null): void {
  const el = typeof Element !== "undefined" && target instanceof Element ? target : null;
  interaction = { row: el?.closest(ROW_SELECTOR) ?? null, at: Date.now() };
}

function recentRow(): { row: Element | null } | undefined {
  if (!interaction || Date.now() - interaction.at > INTERACTION_WINDOW_MS) return undefined;
  return { row: interaction.row };
}

function setRow(row: Element | null, mark: RowMark | undefined): void {
  if (!row) return;
  const timer = rowTimers.get(row);
  if (timer !== undefined) { clearTimeout(timer); rowTimers.delete(row); }
  if (mark) rowMarks.set(row, mark); else rowMarks.delete(row);
  if (mark?.state === "saved") {
    rowTimers.set(row, setTimeout(() => {
      rowTimers.delete(row);
      if (rowMarks.get(row)?.state === "saved") { rowMarks.delete(row); notifyRow(row); }
    }, ROW_SAVED_MS));
  }
  notifyRow(row);
}

function notifyRow(row: Element): void {
  for (const listener of [...(rowListeners.get(row) ?? [])]) listener();
}

function recompute(): void {
  const now = Date.now();
  let saving = 0, waiting = 0, error = 0, invalid = 0, conflict = 0;
  let waitingMessage: string | undefined, errorMessage: string | undefined;
  let invalidMessage: string | undefined, conflictMessage: string | undefined;
  let latestUndo: Channel | undefined;
  for (const c of channels.values()) {
    if (!c.active) continue;
    const size = Math.max(1, c.pending.size + c.sent.size);
    if (c.state === "saving") saving += size;
    else if (c.state === "waiting") { waiting += size; waitingMessage ??= c.message; }
    else if (c.state === "error") { error += 1; errorMessage ??= c.message; }
    else if (c.state === "invalid") { invalid += 1; invalidMessage ??= c.message; }
    else if (c.state === "conflict") { conflict += 1; conflictMessage ??= c.message; }
    else if (c.state === "saved" && c.undoUntil > now && (!latestUndo || c.undoUntil > latestUndo.undoUntil)) latestUndo = c;
  }
  let next: SaveSummary;
  if (error) next = { state: "error", count: error, ...(errorMessage ? { message: errorMessage } : {}) };
  else if (conflict) next = { state: "conflict", count: conflict, ...(conflictMessage ? { message: conflictMessage } : {}) };
  else if (invalid) next = { state: "invalid", count: invalid, ...(invalidMessage ? { message: invalidMessage } : {}) };
  else if (waiting) next = { state: "waiting", count: waiting, ...(waitingMessage ? { message: waitingMessage } : {}) };
  else if (saving) next = { state: "saving", count: saving };
  else if (latestUndo) {
    const c = latestUndo;
    next = c.reverted
      ? { state: "reverted", count: 0 }
      : { state: "saved", count: 0, ...(c.undo ? { undo: () => runUndo(c) } : {}) };
  } else next = { state: touched ? "settled" : "none", count: 0 };
  if (next.state !== summary.state || next.count !== summary.count || next.message !== summary.message || Boolean(next.undo) !== Boolean(summary.undo)) {
    summary = next;
    for (const listener of [...summaryListeners]) listener();
  }
  if (settleTimer !== undefined) clearTimeout(settleTimer);
  settleTimer = undefined;
  if (latestUndo && next.state === latestUndo.state) {
    settleTimer = setTimeout(recompute, Math.max(0, latestUndo.undoUntil - Date.now()) + 5);
  }
}

function runUndo(c: Channel): void {
  const undo = c.undo;
  if (!undo) return;
  c.undo = undefined;
  c.undoUntil = 0;
  // The undo is a new change on the same rows; mark it so the summary says
  // "Reverted" rather than offering to undo the undo.
  interaction = { row: c.lastRows.find(Boolean) ?? null, at: Date.now() };
  undoing = true;
  try { undo(); } finally { undoing = false; }
  recompute();
}

/** A local change was made. `always` channels (settings documents) are
 *  Settings by definition; the shared blob only counts a change that follows
 *  an interaction inside the Settings window. */
export function trackChanged(id: string, opts: { always?: boolean } = {}): void {
  const recent = recentRow();
  const c = channel(id);
  if (!recent && !opts.always && !c.active) return;
  c.active = true;
  touched = true;
  const row = recent?.row ?? null;
  c.pending.add(row);
  if (c.state !== "invalid" && c.state !== "conflict") c.state = "saving";
  c.message = undefined;
  c.reverted = undoing;
  c.undo = undefined;
  c.undoUntil = 0;
  setRow(row, { state: "saving" });
  recompute();
}

/** The channel's current local state went on the wire. */
export function trackSent(id: string): void {
  const c = channels.get(id);
  if (!c?.active) return;
  for (const row of c.pending) c.sent.add(row);
  c.pending.clear();
  if (c.state !== "conflict") c.state = "saving";
  c.message = undefined;
  for (const row of c.sent) setRow(row, { state: "saving" });
  recompute();
}

/** The server confirmed the request on the wire. `more` = newer local edits
 *  are still waiting to go out, so the channel keeps saving. */
export function trackConfirmed(id: string, opts: { undo?: () => void; more?: boolean } = {}): void {
  const c = channels.get(id);
  if (!c?.active) return;
  for (const row of c.sent) setRow(row, { state: "saved" });
  if (c.sent.size) c.lastRows = [...c.sent];
  const reverted = c.reverted;
  c.sent.clear();
  if (opts.more || c.pending.size) {
    c.state = "saving";
  } else {
    c.state = "saved";
    c.undo = reverted ? undefined : opts.undo;
    c.undoUntil = Date.now() + (reverted ? 2600 : opts.undo ? UNDO_WINDOW_MS : 2600);
  }
  c.message = undefined;
  recompute();
}

/** Nothing left to save (e.g. the person put the value back by hand). */
export function trackSettled(id: string): void {
  const c = channels.get(id);
  if (!c?.active) return;
  for (const row of [...c.pending, ...c.sent]) setRow(row, undefined);
  c.pending.clear();
  c.sent.clear();
  c.state = "idle";
  c.message = undefined;
  recompute();
}

/** Transient failure: the change is safe locally and will be retried. */
export function trackWaiting(id: string, message: string): void {
  const c = channels.get(id);
  if (!c?.active) return;
  for (const row of c.sent) c.pending.add(row);
  c.sent.clear();
  c.state = "waiting";
  c.message = message;
  for (const row of c.pending) setRow(row, { state: "waiting", message });
  recompute();
}

/** Permanent rejection: the change was reverted and will not be retried. */
export function trackFailed(id: string, message: string): void {
  const c = channels.get(id);
  if (!c?.active) return;
  for (const row of c.sent) setRow(row, { state: "error", message });
  c.sent.clear();
  // Stays visible until the next change of this channel goes out.
  c.state = "error";
  c.message = message;
  recompute();
}

/** The draft is not valid yet; nothing leaves the device until it is. */
export function trackInvalid(id: string, message: string): void {
  const c = channels.get(id);
  if (!c?.active) return;
  c.state = "invalid";
  c.message = message;
  for (const row of [...c.pending, ...c.sent]) setRow(row, undefined);
  recompute();
}

/** Another device changed the same value; the page asks which one to keep. */
export function trackConflict(id: string, message: string): void {
  const c = channel(id);
  c.active = true;
  touched = true;
  c.state = "conflict";
  c.message = message;
  for (const row of [...c.pending, ...c.sent]) setRow(row, undefined);
  recompute();
}

export function getSaveSummary(): SaveSummary {
  return summary;
}

export function subscribeSaveSummary(listener: () => void): () => void {
  summaryListeners.add(listener);
  return () => { summaryListeners.delete(listener); };
}

export function getRowMark(row: Element | null): RowMark | undefined {
  return row ? rowMarks.get(row) : undefined;
}

export function subscribeRowMark(row: Element, listener: () => void): () => void {
  let set = rowListeners.get(row);
  if (!set) { set = new Set(); rowListeners.set(row, set); }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (!set!.size) rowListeners.delete(row);
  };
}

/** Number of changes that are not confirmed yet (waiting, saving, failed). */
export function unsavedChangeCount(): number {
  let count = 0;
  for (const c of channels.values()) {
    if (!c.active) continue;
    if (c.state === "saving" || c.state === "waiting" || c.state === "invalid" || c.state === "conflict") {
      count += Math.max(1, c.pending.size + c.sent.size);
    }
  }
  return count;
}

/** A fresh Settings window starts quiet; unfinished changes stay visible. */
export function beginSettingsVisit(): void {
  touched = unsavedChangeCount() > 0;
  for (const c of channels.values()) {
    if (c.state === "saved" || c.state === "idle") { c.undo = undefined; c.undoUntil = 0; c.state = "idle"; }
    if (c.state === "error") { c.state = "idle"; c.message = undefined; }
  }
  recompute();
}

/** Test seam. */
export function resetSaveTrackerForTest(): void {
  channels.clear();
  for (const timer of rowTimers.values()) clearTimeout(timer);
  rowTimers.clear();
  rowMarks.clear();
  rowListeners.clear();
  interaction = null;
  touched = false;
  summary = { state: "none", count: 0 };
  if (settleTimer !== undefined) clearTimeout(settleTimer);
  settleTimer = undefined;
}
