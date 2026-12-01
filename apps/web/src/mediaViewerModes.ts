// Modes packages add to the host's image viewers (`host.media.registerViewerMode`).
// The host keeps the list and nothing else: AttachmentPreview draws one button
// per mode and mounts the mode's own overlay and controls while it is on.
import type { MediaViewerMode, Unregister } from "@polyth/web-sdk";

const MODE_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const SHORTCUT_RE = /^[a-z]$/;
const NO_MODES: readonly MediaViewerMode[] = Object.freeze([]);
const modes = new Map<string, MediaViewerMode>();
const listeners = new Set<() => void>();
// Rebuilt after a change: a stable array is a valid useSyncExternalStore snapshot.
let ordered: readonly MediaViewerMode[] | null = null;

const invalid = (message: string): Error => new Error(`media viewer mode: ${message}`);

const emit = () => {
  ordered = null;
  for (const listener of [...listeners]) listener();
};

export function registerMediaViewerMode(mode: MediaViewerMode): Unregister {
  if (!MODE_ID_RE.test(mode.id)) throw invalid(`invalid id "${mode.id}"`);
  if (modes.has(mode.id)) throw invalid(`"${mode.id}" is already registered`);
  if (mode.shortcut !== undefined && !SHORTCUT_RE.test(mode.shortcut)) throw invalid(`"${mode.id}" shortcut must be one lowercase letter`);
  if (typeof mode.Overlay !== "function" && typeof mode.Overlay !== "object") throw invalid(`"${mode.id}" needs an Overlay`);
  modes.set(mode.id, mode);
  emit();
  return () => {
    if (modes.get(mode.id) !== mode) return;
    modes.delete(mode.id);
    emit();
  };
}

export function mediaViewerModes(): readonly MediaViewerMode[] {
  if (ordered) return ordered;
  const list = [...modes.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
  ordered = list.length === 0 ? NO_MODES : Object.freeze(list);
  return ordered;
}

export function subscribeMediaViewerModes(listener: () => void): Unregister {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A package callback that throws answers `fallback`; it never breaks the viewer. */
export function askMode<T>(ask: () => T, fallback: T): T {
  try {
    return ask();
  } catch (error) {
    console.error("[polyth] media viewer mode callback failed", error);
    return fallback;
  }
}
