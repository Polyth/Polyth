// Keeps one heavy page from taking the app down again and again.
//
// A phone ends the whole web process when a page needs too much memory: no
// error, no `pagehide`. The app then starts over at the same place in the chat
// and would run the same page again. So while a page runs on screen a note
// says so; a note left by a document that is gone means that document died with
// the page on screen. The page then comes back as its light version, and if that
// one ends the app too, it waits for a tap.
//
// Touch devices only: they are the ones that end a page this way, and two
// documents are rarely on screen there at once. The note holds a content hash,
// never the page, its title or a path.
import { useLayoutEffect } from "react";

export const PAGE_GUARD_KEY = "polyth:chat-page-guard";
/** A page that ran this long on screen is not what ends the app. */
const SETTLED_MS = 60_000;
const MAX_KEPT = 20;
/** This document; a note with another id was left by an earlier one. */
const DOC = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** How a page starts here: as written, as its light version, or on a tap. */
export type PageStart = "full" | "light" | "stopped";

interface GuardState {
  running: Record<string, { doc: string; light: boolean }>;
  /** Ended the app as written. Both lists are oldest first. */
  light: string[];
  /** Ended the app even in the light version. */
  stopped: string[];
}

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
const without = (list: readonly string[], id: string): string[] => list.filter((entry) => entry !== id);

export const isTouchDevice = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

/** FNV-1a and the length: an edited page is another page and gets its own try. */
export function pageId(html: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < html.length; i++) hash = Math.imul(hash ^ html.charCodeAt(i), 0x01000193);
  return `${(hash >>> 0).toString(36)}-${html.length.toString(36)}`;
}

/** The stored state, with pages that died with their document moved one step down. */
function read(): GuardState {
  const state: GuardState = { running: {}, light: [], stopped: [] };
  try {
    const raw = JSON.parse(localStorage.getItem(PAGE_GUARD_KEY) ?? "{}") as Partial<GuardState> | null;
    state.light = ids(raw?.light);
    state.stopped = ids(raw?.stopped);
    for (const [id, entry] of Object.entries(raw?.running ?? {})) {
      if (entry?.doc === DOC) { state.running[id] = { doc: DOC, light: entry.light === true }; continue; }
      const list = entry?.light === true ? "stopped" : "light";
      state[list] = [...without(state[list], id), id];
    }
  } catch {
    // Unreadable or denied storage guards nothing.
  }
  return state;
}

function write(state: GuardState): void {
  try {
    if (Object.keys(state.running).length === 0 && state.light.length === 0 && state.stopped.length === 0) localStorage.removeItem(PAGE_GUARD_KEY);
    else localStorage.setItem(PAGE_GUARD_KEY, JSON.stringify({ running: state.running, light: state.light.slice(-MAX_KEPT), stopped: state.stopped.slice(-MAX_KEPT) }));
  } catch {
    // Same: the page still runs.
  }
}

/** What this device already knows about the page. */
export function pageStart(html: string): PageStart {
  if (!isTouchDevice()) return "full";
  const state = read();
  const id = pageId(html);
  return state.stopped.includes(id) ? "stopped" : state.light.includes(id) ? "light" : "full";
}

/** Notes that the page runs, while `running` and on screen, until it settles. */
export function usePageGuard(html: string, running: boolean, light: boolean): void {
  // Layout effect: the note is written before the frame gets to paint.
  useLayoutEffect(() => {
    if (!running || !isTouchDevice()) return;
    const id = pageId(html);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      clearTimeout(timer);
      const state = read();
      delete state.running[id];
      write(state);
    };
    const settle = () => {
      clear();
      if (light) return;
      // The full version holds here after all.
      const state = read();
      state.light = without(state.light, id);
      write(state);
    };
    const note = () => {
      clearTimeout(timer);
      const state = read();
      state.running[id] = { doc: DOC, light };
      // A tap started it: from now on it is a page that runs light.
      if (light && state.stopped.includes(id)) {
        state.stopped = without(state.stopped, id);
        state.light = [...without(state.light, id), id];
      }
      write(state);
      timer = setTimeout(settle, SETTLED_MS);
    };
    // The system may end an app in the background at any time; that says
    // nothing about the page.
    const onVisibility = () => { if (document.visibilityState === "hidden") clear(); else note(); };
    if (document.visibilityState !== "hidden") note();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", clear);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", clear);
      clear();
    };
  }, [html, running, light]);
}
