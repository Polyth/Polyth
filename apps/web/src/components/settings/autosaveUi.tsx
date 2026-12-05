// Settings autosave in React: the binding pages use for a store-backed
// settings record, the page-header status line, the row mark and the
// conflict prompt. Logic lives in settings/autosave.ts and saveTracker.ts.

import { useCallback, useEffect, useSyncExternalStore, type ChangeEvent, type RefObject } from "react";
import { tr } from "../../i18n/index.ts";
import { dismissNotification, notify } from "../../notify/store.ts";
import {
  flushSettingsDocuments,
  settingsDocument,
  type DocumentView,
  type SettingsConflict,
  type SettingsDocumentSpec,
  type SettingsSnapshot,
} from "../../settings/autosave.ts";
import {
  beginSettingsVisit,
  getRowMark,
  noteSettingsInteraction,
  getSaveSummary,
  subscribeRowMark,
  subscribeSaveSummary,
  unsavedChangeCount,
  type RowMark,
} from "../../settings/saveTracker.ts";
import Button from "../ui/Button.tsx";
import Icon from "../ui/Icon.tsx";
import { AwaitingIcon, CheckIcon, ErrorIcon } from "../ui/icons.ts";

export interface SettingsTextBinding {
  value: string;
  onChange(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>): void;
  onFocus(): void;
  onBlur(): void;
}

export interface SettingsDocumentBinding<T extends object> extends DocumentView<T> {
  /** Change values. Discrete controls: call on change (sent at once).
   *  Free text: pass `{ typing: true }` (sent after a pause, and on blur). */
  set(change: Partial<T> | ((current: T) => T), opts?: { typing?: boolean }): void;
  /** Props for a native <input>/<textarea> bound to a string key: typing
   *  pauses, blur sends, and a remote change waits while it has focus. */
  text(key: keyof T & string): SettingsTextBinding;
  /** For custom text components: hold on focus, release (= send) on blur. */
  hold(key: keyof T & string): void;
  release(key: keyof T & string): void;
  flush(): void;
  reload(): void;
  resolve(path: string, choice: "mine" | "theirs"): void;
  /** A fresher server record the page read itself (merged like a remote change). */
  applyRemote(snapshot: SettingsSnapshot<T>): void;
  /** Read the server record again (on a change event, say); a newer one
   *  merges like a remote change. */
  refresh(): Promise<void>;
}

/** Bind a page to a store-backed settings record. There is no Save button:
 *  every change is sent, confirmed and shown by the Settings window. */
export function useSettingsDocument<T extends object>(spec: SettingsDocumentSpec<T>): SettingsDocumentBinding<T> {
  const doc = settingsDocument(spec);
  const view = useSyncExternalStore(
    useCallback((listener: () => void) => doc.subscribe(listener), [doc]),
    () => doc.snapshot(),
    () => doc.snapshot(),
  );
  const reread = spec.rereadOnOpen === true;
  useEffect(() => {
    void (reread ? doc.refresh() : doc.open());
    // Leaving the page sends what waits for a typing pause; the document
    // itself lives on, so a slow or offline save still completes.
    return () => doc.flush();
  }, [doc, reread]);
  return {
    ...view,
    set: (change, opts) => doc.update(change, opts),
    text: (key) => ({
      value: String((view.value as Record<string, unknown> | undefined)?.[key] ?? ""),
      onChange: (event) => doc.update({ [key]: event.target.value } as Partial<T>, { typing: true }),
      onFocus: () => doc.hold(key),
      onBlur: () => doc.release(key),
    }),
    hold: (key) => doc.hold(key),
    release: (key) => doc.release(key),
    flush: () => doc.flush(),
    reload: () => doc.reload(),
    resolve: (path, choice) => doc.resolve(path, choice),
    applyRemote: (snapshot) => doc.applyRemote(snapshot),
    refresh: () => doc.refresh(),
  };
}

function MarkGlyph({ state }: { state: RowMark["state"] | "settled" }) {
  if (state === "saving") return <span className="settings-autosave-ring" aria-hidden="true" />;
  if (state === "waiting") return <Icon icon={AwaitingIcon} size="sm" />;
  if (state === "error") return <Icon icon={ErrorIcon} size="sm" />;
  return <Icon icon={CheckIcon} size="sm" />;
}

/** The Settings page header's status line: saving / saved · undo / waiting /
 *  not saved. A polite live region, quiet until the first change. */
export function AutosaveStatus({ className }: { className?: string }) {
  const summary = useSyncExternalStore(subscribeSaveSummary, getSaveSummary, getSaveSummary);
  const cls = `settings-autosave is-${summary.state}${className ? ` ${className}` : ""}`;
  let glyph: RowMark["state"] | "settled" | null = null;
  let text = "";
  switch (summary.state) {
    case "none": break;
    case "settled": text = tr("settings.autosave.allSaved"); break;
    case "saving": glyph = "saving"; text = tr("settings.autosave.saving"); break;
    case "saved": glyph = "saved"; text = tr("settings.autosave.saved"); break;
    case "reverted": glyph = "saved"; text = tr("settings.autosave.reverted"); break;
    case "waiting": glyph = "waiting"; text = summary.message ?? tr("settings.autosave.offline"); break;
    case "invalid": glyph = "error"; text = tr("settings.autosave.invalid", { reason: summary.message ?? "" }); break;
    case "conflict": glyph = "error"; text = summary.message ?? tr("settings.autosave.conflict"); break;
    case "error": glyph = "error"; text = summary.message ?? tr("settings.autosave.notSaved"); break;
  }
  return (
    <span className={cls} role="status" aria-live="polite" title={text || undefined}>
      {glyph && <MarkGlyph state={glyph} />}
      {text && <span className="settings-autosave-text">{text}</span>}
      {summary.undo && (
        <>
          <span className="settings-autosave-sep" aria-hidden="true">·</span>
          <button type="button" className="settings-autosave-undo" onClick={summary.undo}>
            {tr("settings.autosave.undo")}
          </button>
        </>
      )}
    </span>
  );
}

/** The save state of one settings row (by element). */
export function useRowSaveMark(ref: RefObject<Element | null>): RowMark | undefined {
  const subscribe = useCallback((listener: () => void) => {
    const el = ref.current;
    return el ? subscribeRowMark(el, listener) : () => {};
  }, [ref]);
  const read = () => getRowMark(ref.current);
  return useSyncExternalStore(subscribe, read, read);
}

/** Mark beside the control the person just changed. Decorative: the header
 *  status is the announced one. */
/** Asks which value to keep when another device changed the same long text
 *  (or anything, after a reload replayed an old change). */
export function SettingsConflictNote({ conflicts, onResolve }: {
  conflicts: readonly SettingsConflict[];
  onResolve(path: string, choice: "mine" | "theirs"): void;
}) {
  const first = conflicts[0];
  if (!first) return null;
  return (
    <div className="settings-conflict" role="alert">
      <span className="settings-conflict-text">
        {first.label
          ? tr("settings.autosave.conflictNamed", { name: first.label })
          : tr("settings.autosave.conflict")}
      </span>
      <span className="settings-conflict-actions">
        <Button variant="quiet" size="sm" onClick={() => onResolve(first.path, "theirs")}>{tr("settings.autosave.takeTheirs")}</Button>
        <Button variant="primary" size="sm" onClick={() => onResolve(first.path, "mine")}>{tr("settings.autosave.keepMine")}</Button>
      </span>
    </div>
  );
}

// ---- Settings window lifecycle ------------------------------------------------

const PENDING_NOTICE_ID = "settings-autosave-pending";
let stopPendingWatch: (() => void) | undefined;

/** A new visit starts quiet; a change still unconfirmed stays visible. */
export function noteSettingsOpened(): void {
  stopPendingWatch?.();
  stopPendingWatch = undefined;
  dismissNotification(PENDING_NOTICE_ID);
  beginSettingsVisit();
}

const INTERACTION_KINDS = ["pointerdown", "keydown", "input", "change", "click", "focusout"] as const;

/** A settings page shown outside the Settings window (a package's own page,
 *  the project settings dialog) behaves like one: a visit starts quiet,
 *  closing keeps an unconfirmed change in view, and a change is marked on
 *  the row touched inside an element matching `selector` (capture phase,
 *  before the page's own handler). `active: false` leaves it to the window. */
export function useSettingsSurface(selector: string, active = true): void {
  useEffect(() => {
    if (!active) return;
    noteSettingsOpened();
    const onInteraction = (event: Event) => {
      const target = event.target;
      if (typeof Element !== "undefined" && target instanceof Element && target.closest(selector)) noteSettingsInteraction(target);
    };
    for (const kind of INTERACTION_KINDS) document.addEventListener(kind, onInteraction, true);
    return () => {
      for (const kind of INTERACTION_KINDS) document.removeEventListener(kind, onInteraction, true);
      noteSettingsClosed();
    };
  }, [selector, active]);
}

/** Closing never drops a change: whatever waits for a typing pause goes out
 *  now, and anything not confirmed yet stays on screen as a notice until it
 *  is (or until the person dismisses it). */
export function noteSettingsClosed(): void {
  flushSettingsDocuments();
  if (unsavedChangeCount() === 0) return;
  const show = () => {
    const summary = getSaveSummary();
    notify({
      id: PENDING_NOTICE_ID,
      kind: summary.state === "conflict" || summary.state === "invalid" ? "error" : "warning",
      title: tr("settings.autosave.pendingAfterClose"),
      ...(summary.message ? { body: summary.state === "invalid" ? tr("settings.autosave.invalid", { reason: summary.message }) : summary.message } : {}),
      duration: "sticky",
      onDismiss: (reason) => {
        if (reason !== "programmatic") { stopPendingWatch?.(); stopPendingWatch = undefined; }
      },
    });
  };
  show();
  let last = getSaveSummary().state;
  stopPendingWatch?.();
  const unsubscribe = subscribeSaveSummary(() => {
    if (unsavedChangeCount() === 0) {
      stopPendingWatch?.();
      stopPendingWatch = undefined;
      dismissNotification(PENDING_NOTICE_ID);
      return;
    }
    const state = getSaveSummary().state;
    if (state !== last) { last = state; show(); }
  });
  stopPendingWatch = unsubscribe;
}
