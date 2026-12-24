// Where a link opened a chat from: the chat it was read in, or a package page
// with what that page showed. The chat's header leads Back there
// (SessionBack.tsx); a chat chosen from a list was not left for another and
// has none.
//
// Presentation state only: nothing here appends a SessionEvent. It is
// tab-scoped (sessionStorage) like the timeline anchor, so the way back
// survives a reload, which a phone does at will, and two tabs keep their own.
import { isSecondaryWindow } from "./secondWindow.ts";

export type SessionOrigin =
  | { kind: "session"; sessionId: string }
  | {
    kind: "page";
    pageId: string;
    resource: string | null;
    projectId: string | null;
    /** The page's place in the browser's history, where its own Back leads. */
    depth: number;
  };

/** By the id of the chat that was opened. */
export type SessionOrigins = Readonly<Record<string, SessionOrigin>>;

const KEY = "polyth.sessionOrigins.v1";

const textOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";

/** One remembered origin as this build understands it; anything else is none. */
function parseOrigin(value: unknown): SessionOrigin | null {
  if (value === null || typeof value !== "object") return null;
  const { kind, sessionId, pageId, resource, projectId, depth } = value as Record<string, unknown>;
  if (kind === "session") return typeof sessionId === "string" && sessionId ? { kind, sessionId } : null;
  return kind === "page" && typeof pageId === "string" && pageId
    && textOrNull(resource) && textOrNull(projectId) && typeof depth === "number"
    ? { kind, pageId, resource, projectId, depth }
    : null;
}

export function parseSessionOrigins(raw: string | null): SessionOrigins {
  try {
    const stored = Object.entries(JSON.parse(raw ?? "{}") as Record<string, unknown>);
    return Object.fromEntries(stored.flatMap(([id, value]) => {
      const origin = parseOrigin(value);
      return origin ? [[id, origin] as const] : [];
    }));
  } catch {
    return {};
  }
}

// A second window (secondWindow.ts) starts with a copy of its opener's
// sessionStorage: the ways back in it are the opener's, not its own.
export function loadSessionOrigins(): SessionOrigins {
  if (isSecondaryWindow()) return {};
  try {
    return parseSessionOrigins(sessionStorage.getItem(KEY));
  } catch {
    return {};
  }
}

export function saveSessionOrigins(origins: SessionOrigins): void {
  if (isSecondaryWindow()) return;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(origins));
  } catch {
    // Storage full or blocked: Back still works until this page reloads.
  }
}
