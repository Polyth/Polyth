// Autosave for store-backed settings (a package's or the host's own server
// record, as opposed to the synced account blob in settingsSync.ts).
//
// The rules (docs/dev/ui.md §4.5 "Save semantics"):
// - "Saved" means the server answered with the record it stored. A local
//   change is "saving" until then.
// - One serial queue per document: at most one request on the wire; edits made
//   meanwhile go out in the next one. An older request never lands after a
//   newer one.
// - A request carries the whole value plus the revision it was based on. A
//   retry is therefore always safe: if the lost request had been applied, the
//   retry meets a conflict, re-reads, and finds its own value.
// - A conflict merges by field (three-way: last confirmed / mine / server):
//   fields I did not touch take the server's value, mine stay. The same field
//   changed on both sides keeps mine for short values; for long text, and for
//   any change replayed after a reload, the page asks which one to keep.
// - An unconfirmed change is written to a local outbox per Space + account, so
//   a reload, a closed window or a crash replays it (through the same merge).
// - Transient failures (network, 5xx, 429, timeout, signed out) retry with
//   backoff and at once when the network returns; permanent ones (403, 400,
//   404, 413, 422) revert the rejected fields and say why. Invalid drafts never
//   leave the device.

import { activeBrowserAccountId } from "../accountStorage.ts";
import { tr } from "../i18n/index.ts";
import { getSpacesState } from "../spaces.ts";
import { classifySaveFailure, rejectionMessage, retryDelay, waitingMessage } from "./saveFailure.ts";
import {
  trackChanged,
  trackConfirmed,
  trackConflict,
  trackFailed,
  trackInvalid,
  trackSent,
  trackSettled,
  trackWaiting,
} from "./saveTracker.ts";

export type SettingsRevision = number | string | null;

export interface SettingsSnapshot<T> {
  value: T;
  revision: SettingsRevision;
}

export interface SettingsDocumentSpec<T extends object> {
  /** Unique, stable id: "<package>.<record>", plus the project id for a
   *  per-project record. It names the outbox entry, so never reuse one. */
  id: string;
  load(): Promise<SettingsSnapshot<T>>;
  /** Store the whole value if the server still holds `expectedRevision`.
   *  Resolve with what the server stored; reject with a `conflict` code (or
   *  HTTP 409) when the revision moved. */
  save(value: T, expectedRevision: SettingsRevision): Promise<SettingsSnapshot<T>>;
  /** A message while the draft must not leave the device (it is kept, shown
   *  as not saved, and sent once valid). */
  validate?(value: T): string | null;
  /** Top-level keys of long free text (prompts, instructions): the same key
   *  changed on another device is never resolved without asking. */
  longText?: readonly string[];
  /** Human names for keys, used by the conflict prompt (a function so the
   *  copy follows the current locale). */
  labels?: () => Readonly<Record<string, string>>;
  /** Quiet period after typing before a text change is sent. Default 800 ms. */
  typingDelayMs?: number;
  /** "blur": typed text is sent only when the person leaves the field (or the
   *  page/window), never on a pause. Use it for text an agent consumes
   *  (instructions, prompts, rules): a half-typed sentence must not reach a
   *  turn, and each save may re-provision harnesses. Default "pause". */
  textCommit?: "pause" | "blur";
  /** Top-level keys holding secrets (API keys, tokens): never written to the
   *  local outbox, so a reload never replays them; the value lives in memory
   *  only until the server confirms it. */
  secretKeys?: readonly string[];
  /** Read the record again each time an editor opens it, not only the first
   *  time (a newer one merges like a remote change). For records another
   *  device or admin may change and that must not show stale: who may act,
   *  who may see. */
  rereadOnOpen?: boolean;
}

export interface SettingsConflict {
  /** Dotted path of the value both sides changed. */
  path: string;
  label?: string;
  mine: unknown;
  theirs: unknown;
}

export type DocumentPhase = "loading" | "error" | "ready";

export interface DocumentView<T> {
  phase: DocumentPhase;
  loadError?: string;
  /** The load failure itself, for ErrorState's diagnostics. */
  loadFailure?: unknown;
  /** What the controls show: confirmed value plus unconfirmed local edits. */
  value: T | undefined;
  /** The last value the server confirmed. */
  saved: T | undefined;
  /** Message of the last rejected save (fields were put back). */
  rejected?: string;
  /** Validation message while the draft cannot be sent. */
  invalid?: string;
  conflicts: readonly SettingsConflict[];
  /** True while anything is not confirmed yet. */
  unsaved: boolean;
}

const COALESCE_MS = 150;
const DEFAULT_TYPING_MS = 800;
const MAX_CONFLICT_ROUNDS = 5;
const OUTBOX_PREFIX = "polyth.settings-outbox.v1";

interface OutboxEntry<T> {
  v: 1;
  base: T;
  revision: SettingsRevision;
  draft: T;
  changedAt: number;
}

// ---- value helpers ------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

/** Three-way merge by field. `ask(path)` decides whether a true conflict (both
 *  sides changed the same leaf differently) must be put to the person; either
 *  way the merged value keeps `mine` there until it is resolved. */
export function mergeThreeWay(
  base: unknown,
  mine: unknown,
  theirs: unknown,
  ask: (path: string) => boolean,
  conflicts: SettingsConflict[] = [],
  path = "",
): unknown {
  if (sameValue(mine, base)) return clone(theirs);
  if (sameValue(theirs, base) || sameValue(mine, theirs)) return clone(mine);
  if (isPlainObject(base) && isPlainObject(mine) && isPlainObject(theirs)) {
    const out: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(theirs)])) {
      const value = mergeThreeWay(base[key], mine[key], theirs[key], ask, conflicts, path ? `${path}.${key}` : key);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  if (ask(path)) conflicts.push({ path, mine: clone(mine), theirs: clone(theirs) });
  return clone(mine);
}

function getPath(value: unknown, path: string): unknown {
  let cursor = value;
  for (const key of path.split(".")) {
    if (!isPlainObject(cursor)) return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

function setPath<T>(value: T, path: string, next: unknown): T {
  const keys = path.split(".");
  const root = clone(value) as unknown as Record<string, unknown>;
  let cursor = root;
  for (const key of keys.slice(0, -1)) {
    if (!isPlainObject(cursor[key])) cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  const last = keys[keys.length - 1]!;
  if (next === undefined) delete cursor[last];
  else cursor[last] = clone(next);
  return root as unknown as T;
}

function revisionNewer(next: SettingsRevision, current: SettingsRevision): boolean {
  if (typeof next === "number" && typeof current === "number") return next > current;
  return next !== current;
}

// ---- scope + outbox -----------------------------------------------------------

/** Space + account the change belongs to. A change is only ever sent while
 *  the same scope is active, so a Space switch cannot carry it elsewhere. */
export function currentSettingsScope(): string {
  const space = getSpacesState().activeSpaceId ?? "";
  return `${activeBrowserAccountId()}|${space}`;
}

function outboxKey(scope: string, id: string): string {
  return `${OUTBOX_PREFIX}|${scope}|${id}`;
}

function readOutbox<T>(scope: string, id: string): OutboxEntry<T> | undefined {
  try {
    const raw = localStorage.getItem(outboxKey(scope, id));
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as OutboxEntry<T>;
    return parsed && parsed.v === 1 && "draft" in parsed && "base" in parsed ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeOutbox<T>(scope: string, id: string, entry: OutboxEntry<T>): boolean {
  try {
    localStorage.setItem(outboxKey(scope, id), JSON.stringify(entry));
    return true;
  } catch {
    // Storage full or blocked: the change still lives in memory and is sent
    // now; only the reload-survival guarantee is lost for this edit.
    return false;
  }
}

function clearOutbox(scope: string, id: string): void {
  try { localStorage.removeItem(outboxKey(scope, id)); } catch { /* blocked storage */ }
}

// ---- the document -------------------------------------------------------------

export class SettingsDocument<T extends object> {
  readonly scope: string;
  readonly key: string;
  private spec: SettingsDocumentSpec<T>;
  private phase: DocumentPhase = "loading";
  private loadError: string | undefined;
  private loadFailure: unknown;
  private loading: Promise<void> | undefined;
  private base: T | undefined;
  private revision: SettingsRevision = null;
  private draft: T | undefined;
  private inflight: T | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private conflictRounds = 0;
  private conflicts: SettingsConflict[] = [];
  private rejected: string | undefined;
  private invalid: string | undefined;
  private held = new Set<string>();
  private deferredRemote: SettingsSnapshot<T> | undefined;
  private listeners = new Set<() => void>();
  private view: DocumentView<T> | undefined;
  private changedAt = 0;
  /** A request went out and its outcome is not settled yet (a conflict
   *  re-read may show it was applied after all). */
  private awaitingConfirm = false;
  /** Typed text held for blur (textCommit "blur"): not sent, not "saving". */
  private heldForBlur = false;

  constructor(spec: SettingsDocumentSpec<T>, scope: string) {
    this.spec = spec;
    this.scope = scope;
    this.key = `${scope}|${spec.id}`;
  }

  private disposed = false;

  /** Stop every timer; a disposed document never sends again (test seam and
   *  scope teardown). Its outbox entry stays for the next launch. */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.timer = undefined;
    this.retryTimer = undefined;
  }

  /** Later renders may hand in fresh closures (same id, same record). */
  respec(spec: SettingsDocumentSpec<T>): void {
    this.spec = spec;
  }

  get id(): string { return this.spec.id; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  snapshot(): DocumentView<T> {
    if (!this.view) {
      this.view = {
        phase: this.phase,
        ...(this.loadError ? { loadError: this.loadError, loadFailure: this.loadFailure } : {}),
        value: this.draft,
        saved: this.base,
        ...(this.rejected ? { rejected: this.rejected } : {}),
        ...(this.invalid ? { invalid: this.invalid } : {}),
        conflicts: this.conflicts,
        unsaved: this.isUnsaved(),
      };
    }
    return this.view;
  }

  private emit(): void {
    this.view = undefined;
    for (const listener of [...this.listeners]) listener();
  }

  private dirty(): boolean {
    return this.draft !== undefined && this.base !== undefined && !sameValue(this.draft, this.base);
  }

  isUnsaved(): boolean {
    return this.inflight !== undefined || this.dirty() || this.conflicts.length > 0;
  }

  /** Load once (or again after a failed load). */
  open(): Promise<void> {
    if (this.phase === "ready") return Promise.resolve();
    if (this.loading) return this.loading;
    this.phase = "loading";
    this.loadError = undefined;
    this.emit();
    this.loading = this.spec.load().then((snapshot) => {
      this.loading = undefined;
      this.adoptFirst(snapshot);
    }, (error: unknown) => {
      this.loading = undefined;
      this.phase = "error";
      this.loadFailure = error;
      this.loadError = error instanceof Error ? error.message : String(error);
      this.emit();
    });
    return this.loading;
  }

  private adoptFirst(snapshot: SettingsSnapshot<T>): void {
    this.base = clone(snapshot.value);
    this.revision = snapshot.revision;
    this.draft = clone(snapshot.value);
    this.phase = "ready";
    const box = readOutbox<T>(this.scope, this.spec.id);
    if (box) {
      // Replay after a reload/crash: merge what was not confirmed onto the
      // current server record. Any value both sides changed is asked about —
      // a stale device must not silently win over a newer edit elsewhere.
      const conflicts: SettingsConflict[] = [];
      this.draft = mergeThreeWay(box.base, box.draft, snapshot.value, () => true, conflicts) as T;
      this.changedAt = box.changedAt;
      this.setConflicts(conflicts);
      if (this.dirty() || this.conflicts.length) {
        trackChanged(this.key, { always: true });
        this.persist();
        if (this.conflicts.length) trackConflict(this.key, this.conflictMessage());
        else this.schedule(0);
      } else {
        clearOutbox(this.scope, this.spec.id);
      }
    }
    this.emit();
  }

  /** Change the value. `typing` waits for a pause; everything else goes out
   *  almost at once (rapid toggles coalesce into one request). */
  update(change: Partial<T> | ((current: T) => T), opts: { typing?: boolean } = {}): void {
    if (this.draft === undefined || this.phase !== "ready") return;
    const next = typeof change === "function" ? change(clone(this.draft)) : { ...this.draft, ...change };
    if (sameValue(next, this.draft)) return;
    this.draft = clone(next);
    this.rejected = undefined;
    this.changedAt = Date.now();
    this.persist();
    if (opts.typing && this.spec.textCommit === "blur") {
      // Not "saving" yet: nothing leaves until the person leaves the field.
      this.heldForBlur = true;
      this.emit();
      return;
    }
    trackChanged(this.key, { always: true });
    this.emit();
    this.schedule(opts.typing ? this.spec.typingDelayMs ?? DEFAULT_TYPING_MS : COALESCE_MS);
  }

  /** Send now whatever is waiting for a typing pause or for blur. */
  flush(): void {
    if (this.heldForBlur) {
      this.heldForBlur = false;
      trackChanged(this.key, { always: true });
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = undefined;
      this.pump();
      return;
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.pump();
    }
  }

  /** A text field holding `key` has focus: a remote change to it waits until
   *  the person leaves the field, so the value never jumps under the cursor. */
  hold(key: string): void {
    this.held.add(key);
  }

  release(key: string): void {
    this.held.delete(key);
    this.flush();
    if (!this.held.size && this.deferredRemote) {
      const remote = this.deferredRemote;
      this.deferredRemote = undefined;
      this.applyRemote(remote);
    }
  }

  /** Keep mine or take the other device's value for one conflict. */
  resolve(path: string, choice: "mine" | "theirs"): void {
    const conflict = this.conflicts.find((c) => c.path === path);
    if (!conflict || this.draft === undefined) return;
    if (choice === "theirs") this.draft = setPath(this.draft, path, conflict.theirs);
    this.setConflicts(this.conflicts.filter((c) => c !== conflict));
    trackChanged(this.key, { always: true });
    this.persist();
    this.emit();
    this.schedule(0);
  }

  /** A newer record arrived (WS event, refetch, another tab). */
  applyRemote(snapshot: SettingsSnapshot<T>): void {
    if (this.phase !== "ready" || this.base === undefined || this.draft === undefined) return;
    if (!revisionNewer(snapshot.revision, this.revision)) return;
    if (this.inflight !== undefined) {
      // Our request will either confirm a newer revision or meet a conflict
      // and re-read; apply after it settles.
      this.deferredRemote = snapshot;
      return;
    }
    if (this.held.size) {
      const touchesHeld = [...this.held].some((key) => !sameValue(getPath(snapshot.value, key), getPath(this.base, key)));
      if (touchesHeld) { this.deferredRemote = snapshot; return; }
    }
    this.rebase(snapshot, false);
    this.emit();
    if (this.conflicts.length) trackConflict(this.key, this.conflictMessage());
    else if (this.dirty()) this.schedule(0);
  }

  /** Retry a waiting change now (network back, socket reconnected). */
  retryNow(): void {
    if (this.retryTimer === undefined) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.pump();
  }

  /** Open, or when already open read the server record again: a newer one
   *  merges like a remote change. A failed re-read keeps what is shown. */
  refresh(): Promise<void> {
    if (this.phase !== "ready") return this.open();
    return this.spec.load().then((snapshot) => this.applyRemote(snapshot), () => {});
  }

  /** Reload after a failed load. */
  reload(): void {
    if (this.phase === "error") void this.open();
  }

  private conflictMessage(): string {
    const first = this.conflicts[0];
    const label = first?.label;
    return label
      ? tr("settings.autosave.conflictNamed", { name: label })
      : tr("settings.autosave.conflict");
  }

  private setConflicts(conflicts: SettingsConflict[]): void {
    this.conflicts = conflicts.map((c) => {
      const top = c.path.split(".")[0] ?? c.path;
      const labels = this.spec.labels?.();
      const label = labels?.[c.path] ?? labels?.[top];
      return label ? { ...c, label } : c;
    });
  }

  private persist(): void {
    if (this.base === undefined || this.draft === undefined) return;
    if (!this.dirty() && !this.conflicts.length && this.inflight === undefined) {
      clearOutbox(this.scope, this.spec.id);
      return;
    }
    const secrets = this.spec.secretKeys ?? [];
    const strip = (value: T): T => {
      if (!secrets.length || !isPlainObject(value)) return value;
      const copy = { ...(value as Record<string, unknown>) };
      for (const key of secrets) delete copy[key];
      return copy as T;
    };
    writeOutbox(this.scope, this.spec.id, {
      v: 1,
      base: strip(this.base),
      revision: this.revision,
      draft: strip(this.draft),
      changedAt: this.changedAt || Date.now(),
    });
  }

  private schedule(ms: number): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; this.pump(); }, ms);
  }

  private pump(): void {
    if (this.disposed || this.inflight !== undefined || this.retryTimer !== undefined) return;
    if (this.draft === undefined || this.base === undefined || this.phase !== "ready") return;
    if (this.conflicts.length) return;
    // Never send in another Space/account than the one the change was made in.
    if (currentSettingsScope() !== this.scope) return;
    if (getSpacesState().switching) { this.schedule(1000); return; }
    if (!this.dirty()) {
      this.invalid = undefined;
      clearOutbox(this.scope, this.spec.id);
      // A re-read after a lost answer found our value already stored: that
      // is a confirmed save, not a no-op.
      if (this.awaitingConfirm) trackConfirmed(this.key);
      else trackSettled(this.key);
      this.awaitingConfirm = false;
      this.emit();
      return;
    }
    const invalid = this.spec.validate?.(this.draft) ?? null;
    if (invalid) {
      if (this.invalid !== invalid) { this.invalid = invalid; this.emit(); }
      trackInvalid(this.key, invalid);
      return;
    }
    if (this.invalid) { this.invalid = undefined; this.emit(); }
    const sent = clone(this.draft);
    const before = clone(this.base);
    this.inflight = sent;
    this.awaitingConfirm = true;
    trackSent(this.key);
    this.emit();
    let request: Promise<SettingsSnapshot<T>>;
    try {
      request = this.spec.save(clone(sent), this.revision);
    } catch (error) {
      request = Promise.reject(error);
    }
    request.then(
      (stored) => this.onSaved(sent, before, stored),
      (error: unknown) => this.onFailed(sent, error),
    );
  }

  private onSaved(sent: T, before: T, stored: SettingsSnapshot<T>): void {
    this.inflight = undefined;
    this.attempt = 0;
    this.conflictRounds = 0;
    this.awaitingConfirm = false;
    const draftBefore = this.draft as T;
    this.base = clone(stored.value);
    this.revision = stored.revision;
    // Adopt the server's normalised value; edits made while the request was
    // on the wire stay on top of it.
    this.draft = sameValue(draftBefore, sent)
      ? clone(stored.value)
      : mergeThreeWay(sent, draftBefore, stored.value, () => false) as T;
    const more = this.dirty();
    this.persist();
    trackConfirmed(this.key, {
      more,
      undo: () => this.update((current) => mergeThreeWay(sent, before, current, () => false) as T),
    });
    this.emit();
    if (this.deferredRemote) {
      const remote = this.deferredRemote;
      this.deferredRemote = undefined;
      this.applyRemote(remote);
    }
    if (more) this.schedule(COALESCE_MS);
  }

  private onFailed(sent: T, error: unknown): void {
    this.inflight = undefined;
    const kind = classifySaveFailure(error);
    if (kind === "conflict" && this.conflictRounds < MAX_CONFLICT_ROUNDS) {
      this.conflictRounds += 1;
      this.spec.load().then((fresh) => {
        this.deferredRemote = undefined;
        this.rebase(fresh, false);
        this.persist();
        this.emit();
        if (this.conflicts.length) trackConflict(this.key, this.conflictMessage());
        else this.pump();
      }, () => this.waitAndRetry());
      return;
    }
    if (kind === "permanent") {
      this.attempt = 0;
      this.conflictRounds = 0;
      this.awaitingConfirm = false;
      // Put the rejected fields back to the confirmed value; edits made after
      // this request was sent stay and go out on their own.
      const base = this.base as T;
      this.draft = mergeThreeWay(sent, this.draft, base, () => false) as T;
      this.rejected = rejectionMessage(error);
      this.persist();
      trackFailed(this.key, this.rejected);
      this.emit();
      if (this.dirty()) this.schedule(COALESCE_MS);
      return;
    }
    this.waitAndRetry();
  }

  private waitAndRetry(): void {
    const delay = retryDelay(this.attempt);
    this.attempt += 1;
    // A conflict storm (another writer keeps winning) backs off too.
    if (this.conflictRounds >= MAX_CONFLICT_ROUNDS) this.conflictRounds = 0;
    trackWaiting(this.key, waitingMessage());
    this.emit();
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.pump(); }, delay);
  }

  /** Move the base to a newer server record, keeping unconfirmed edits. */
  private rebase(snapshot: SettingsSnapshot<T>, replay: boolean): void {
    const longText = new Set(this.spec.longText ?? []);
    const conflicts: SettingsConflict[] = [];
    const ask = (path: string) => replay || longText.has(path.split(".")[0] ?? path);
    this.draft = mergeThreeWay(this.base, this.draft, snapshot.value, ask, conflicts) as T;
    this.base = clone(snapshot.value);
    this.revision = snapshot.revision;
    this.setConflicts([...this.conflicts.filter((c) => !conflicts.some((n) => n.path === c.path)), ...conflicts]);
  }
}

// ---- registry -----------------------------------------------------------------

const documents = new Map<string, SettingsDocument<object>>();
const definitions = new Map<string, SettingsDocumentSpec<object>>();

/** The live document for `spec.id` in the current Space + account. The same
 *  object is returned for every caller, so a closed Settings window keeps
 *  saving and the next open sees its state. */
export function settingsDocument<T extends object>(spec: SettingsDocumentSpec<T>): SettingsDocument<T> {
  const scope = currentSettingsScope();
  const key = `${scope}|${spec.id}`;
  let doc = documents.get(key) as SettingsDocument<T> | undefined;
  if (!doc) {
    doc = new SettingsDocument(spec, scope);
    documents.set(key, doc as unknown as SettingsDocument<object>);
  } else {
    doc.respec(spec);
  }
  return doc;
}

/** Module-level definition: a change left unconfirmed by a reload is replayed
 *  as soon as the app knows its Space, without waiting for the page to open. */
export function defineSettingsDocument<T extends object>(spec: SettingsDocumentSpec<T>): SettingsDocumentSpec<T> {
  definitions.set(spec.id, spec as unknown as SettingsDocumentSpec<object>);
  scheduleReplay();
  return spec;
}

let replayScheduled = false;
function scheduleReplay(): void {
  if (replayScheduled || typeof window === "undefined") return;
  replayScheduled = true;
  setTimeout(() => {
    replayScheduled = false;
    replayOutboxes();
  }, 0);
}

/** Open every defined document that has an unconfirmed change in this scope. */
export function replayOutboxes(): void {
  const space = getSpacesState().activeSpaceId;
  if (!space) return; // not known yet; called again once Spaces load
  const scope = currentSettingsScope();
  for (const spec of definitions.values()) {
    if (readOutbox(scope, spec.id)) void settingsDocument(spec).open();
  }
}

/** Every unconfirmed change in this scope goes out now (Settings closed). */
export function flushSettingsDocuments(): void {
  for (const doc of documents.values()) doc.flush();
}

export function retryWaitingSettingsDocuments(): void {
  for (const doc of documents.values()) doc.retryNow();
}

export function hasUnsavedSettingsDocuments(): boolean {
  for (const doc of documents.values()) if (doc.isUnsaved()) return true;
  return false;
}

let wired = false;
/** Called once at boot: retry on reconnect, replay once Spaces are known,
 *  send typing-pending edits when the page is hidden. */
export function initSettingsAutosave(subscribeSpaces: (listener: () => void) => () => void): void {
  if (wired || typeof window === "undefined") return;
  wired = true;
  window.addEventListener("online", retryWaitingSettingsDocuments);
  window.addEventListener("pagehide", flushSettingsDocuments);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushSettingsDocuments();
    else retryWaitingSettingsDocuments();
  });
  let lastSpace = getSpacesState().activeSpaceId;
  subscribeSpaces(() => {
    const space = getSpacesState().activeSpaceId;
    if (space && space !== lastSpace) { lastSpace = space; replayOutboxes(); }
  });
  replayOutboxes();
}

/** Test seam. */
export function resetSettingsAutosaveForTest(): void {
  for (const doc of documents.values()) doc.dispose();
  documents.clear();
  definitions.clear();
}
