import { isGrantBoundPrincipal, type NotificationActionOutcome, type NotificationRecord } from "@polyth/contracts";
import type { RouteHandler, RouteRequest } from "../http.ts";
import type { NotificationAccount, NotificationStore } from "../notifications.ts";
import type { NoticeActionHandlers } from "../voiceNotices.ts";

const MAX_IDS = 200;
const MAX_ID_CHARS = 128;
const invalid = (field: string, message: string): Error => Object.assign(new Error(message), { code: "invalid-input", field });
const accountOf = (rc: Parameters<RouteHandler>[0]) => ({ userId: rc.space.userId, spaceId: rc.space.spaceId });

function parseAfter(raw: string | null): number {
  if (raw === null || raw === "") return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw invalid("after", "after must be a non-negative integer timestamp");
  return n;
}

function parseIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw invalid("ids", "ids must be an array of notification ids");
  if (raw.length > MAX_IDS) throw invalid("ids", `ids accepts at most ${MAX_IDS} entries`);
  for (const value of raw) {
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_CHARS) {
      throw invalid("ids", `ids must be non-empty strings of at most ${MAX_ID_CHARS} characters`);
    }
  }
  return raw as string[];
}

const ACTION_SEGMENTS = new Set(["read", "read-all", "clear"]);

/** Projects the caller can open now. A row whose project is outside this set
 *  (access revoked, project removed or limited away) is not shown or counted;
 *  it stays retained, so regaining access brings it back. */
type VisibleNotificationProjects = (space: RouteRequest["space"]) => Promise<ReadonlySet<string>>;

/** What pressing a notice's button needs from the host. */
export interface NoticeActionDeps {
  handlers: NoticeActionHandlers;
  /** The person still belongs to the Space. */
  member(account: NotificationAccount): boolean;
  /** Tells the recipient's clients the row changed (the read-state path). */
  broadcast(record: NotificationRecord, recipient: NotificationAccount): void;
  now?: () => number;
}

const ACTION_PATH = /^\/api\/notifications\/([^/]+)\/actions\/([^/]+)$/;
const notFound = { error: "not-found", message: "notification not found" };

export function notificationRoutes(notifications: NotificationStore, visibleProjects?: VisibleNotificationProjects, noticeActions?: NoticeActionDeps): RouteHandler {
  /** Presses in flight, per recipient and notification: concurrent presses
   *  share one dispatch and its outcome. */
  const inFlight = new Map<string, Promise<NotificationActionOutcome>>();
  return async (rc) => {
    if (rc.path !== "/api/notifications" && !rc.path.startsWith("/api/notifications/")) return false;
    const account = accountOf(rc);
    const visible = async (): Promise<((record: NotificationRecord) => boolean) | null> => {
      if (!visibleProjects) return null;
      const projects = await visibleProjects(rc.space);
      // A notice from a joined Space names the other server's project; only
      // the person-notice path sets `joinedSpace` (ordinary adds never carry it).
      // A notice about this server (`settings`) names no project at all.
      return (record) => record.joinedSpace !== undefined || record.settings !== undefined || projects.has(record.projectId);
    };
    // The unread counter covers only rows the caller can see.
    const unreadOf = async (shown: (record: NotificationRecord) => boolean): Promise<number> =>
      (await notifications.list(account)).items.reduce((n, r) => n + (!r.read && shown(r) ? 1 : 0), 0);
    if (rc.path === "/api/notifications" && rc.method === "GET") {
      const after = parseAfter(rc.url.searchParams.get("after"));
      const shown = await visible();
      if (!shown) {
        rc.json(200, await notifications.list(account, after));
        return true;
      }
      const all = (await notifications.list(account)).items.filter(shown);
      rc.json(200, {
        items: all.filter((r) => r.ts > after),
        unread: all.reduce((n, r) => n + (r.read ? 0 : 1), 0),
      });
      return true;
    }
    const pressed = rc.method === "POST" ? rc.path.match(ACTION_PATH) : null;
    if (pressed) {
      if (!noticeActions) return false;
      // Handlers change package data whose own routes may be local-only, so a
      // narrower grant must not reach them through a button.
      if (isGrantBoundPrincipal(rc.principal)) { rc.json(403, { error: "forbidden", message: "full access required" }); return true; }
      let id: string; let actionId: string;
      try { id = decodeURIComponent(pressed[1]!); actionId = decodeURIComponent(pressed[2]!); }
      catch { rc.json(404, notFound); return true; }
      const record = noticeActions.member(account) ? await notifications.get(account, id) : undefined;
      const shown = record ? await visible() : null;
      const offered = record?.actions?.some((a) => a.id === actionId) ?? false;
      // A tap on the body: the id is the server-stored `noticeTap`, never a button press.
      const isTap = record !== undefined && record.noticeTap === actionId;
      if (!record || (shown && !shown(record)) || (!offered && !isTap)) { rc.json(404, notFound); return true; }
      const now = (noticeActions.now ?? Date.now)();
      if (record.actionsExpireAt !== undefined && record.actionsExpireAt <= now) {
        rc.json(200, { status: "expired", actionId } satisfies NotificationActionOutcome);
        return true;
      }
      // A tap is no answer, but opening the notice marks the row read.
      if (isTap && !record.read) await notifications.read(account, [record.id]);
      const fallbackOpen = record.projectId
        ? { projectId: record.projectId, ...(record.sessionId ? { sessionId: record.sessionId } : {}) }
        : undefined;
      if (record.acted) {
        rc.json(200, {
          status: "answered", actionId: record.acted.actionId,
          ...(isTap ? {} : record.acted.message ? { message: record.acted.message } : {}),
          ...(isTap && fallbackOpen ? { open: fallbackOpen } : {}),
        } satisfies NotificationActionOutcome);
        return true;
      }
      if (!noticeActions.handlers.has(record.key)) {
        rc.json(200, { status: "unavailable", actionId } satisfies NotificationActionOutcome);
        return true;
      }
      const flightKey = `${account.spaceId}\0${account.userId}\0${record.id}${isTap ? "\0tap" : ""}`;
      let flight = inFlight.get(flightKey);
      if (!flight) {
        flight = (async (): Promise<NotificationActionOutcome> => {
          const result = await noticeActions.handlers.run(account, record, actionId);
          if (!result) return { status: "unavailable", actionId };
          if (isTap) {
            // A tap never stamps the row or takes its buttons away; it always opens something.
            const open = result.open ?? fallbackOpen;
            return { status: result.status, actionId, ...(result.message ? { message: result.message } : {}), ...(open ? { open } : {}) };
          }
          // An `answered` result names the action that decided it earlier.
          const decided = result.status === "answered" && result.actionId ? result.actionId : actionId;
          const stamped = await notifications.act(account, record.id, {
            actionId: decided, at: now, ...(result.message ? { message: result.message } : {}),
          });
          if (stamped) noticeActions.broadcast(stamped, account);
          return { status: result.status, actionId: decided, ...(result.message ? { message: result.message } : {}), ...(result.open ? { open: result.open } : {}) };
        })().finally(() => { inFlight.delete(flightKey); });
        inFlight.set(flightKey, flight);
      }
      try {
        rc.json(200, await flight);
      } catch {
        // Never log the notice's text; the record stays unstamped for a retry.
        rc.json(500, { error: "action-failed", message: "the action did not complete" });
      }
      return true;
    }
    const byId = rc.path.match(/^\/api\/notifications\/([^/]+)$/);
    // Action segments are not notification ids; their other methods fall through.
    if (byId && rc.method === "GET" && !ACTION_SEGMENTS.has(byId[1]!)) {
      const record = await notifications.get(account, byId[1]!);
      const shown = await visible();
      if (!record || (shown && !shown(record))) rc.json(404, { error: "not-found", message: "notification not found" });
      else rc.json(200, record);
      return true;
    }
    const withVisibleUnread = async <T extends { unread: number }>(result: T): Promise<T> => {
      const shown = await visible();
      return shown ? { ...result, unread: await unreadOf(shown) } : result;
    };
    if (rc.path === "/api/notifications/read" && rc.method === "POST") {
      rc.json(200, await withVisibleUnread(await notifications.read(account, parseIds((await rc.body()).ids))));
      return true;
    }
    if (rc.path === "/api/notifications/read-all" && rc.method === "POST") {
      rc.json(200, await withVisibleUnread(await notifications.readAll(account)));
      return true;
    }
    if (rc.path === "/api/notifications/clear" && rc.method === "POST") {
      rc.json(200, await withVisibleUnread(await notifications.clear(account)));
      return true;
    }
    return false;
  };
}
