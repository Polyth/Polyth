import type { RouteHandler, SessionEvent, SessionProjection, SessionService, SpaceContext } from "@polyth/contracts";
import { isMatterPurpose } from "@polyth/contracts/standing";
import { isCoachTimeZone, localDateAt } from "./home.ts";
import type { CoachStore } from "./index.ts";
import { threadKey } from "./thread.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachStoreResolver } from "./routes.ts";

export type CoachConversationKind = "day" | "checkin" | "review" | "other";

export interface CoachConversation {
  sessionId: string;
  kind: CoachConversationKind;
  /** The day a "day" chat belongs to, else the day the chat was created (profile time zone). */
  dayKey: string;
  title: string;
  updatedAt: number;
  /** A turn is running or waiting right now. */
  busy: boolean;
  /** Last assistant text, plain, one line. */
  preview?: string;
  previewAt?: number;
}

export interface CoachWhisper { sessionId: string; text: string; at: number; replying: boolean }

export interface CoachConversationList {
  today: string;
  conversations: CoachConversation[];
  whisper?: CoachWhisper;
}

export const CONVERSATIONS_MAX = 30;
export const PREVIEW_MAX = 200;
/** Cached previews across every person, Space and project of this process. */
export const PREVIEW_CACHE_MAX = 200;
/** One tail read is at most this many events; at most `TAIL_PAGES` reads per chat. */
export const TAIL_EVENTS = 40;
export const TAIL_PAGES = 3;

const DAILY_PREFIX = "Coach · Daily check-in";
const WEEKLY_PREFIX = "Coach · Weekly review";
const EVENING_PREFIX = "Coach · Evening wrap-up";
const BUSY: ReadonlySet<string> = new Set(["working", "waiting", "reconciling"]);

interface Preview { text?: string; at?: number }

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*(?:\|\s*)?:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*(?:\|\s*)?$/;

/** A markdown table reads as noise on one line: drop it when prose is around it, else keep its cells as "a · b; c · d". */
function withoutTables(raw: string): string {
  const prose: string[] = [];
  const rows: string[] = [];
  for (const line of raw.split("\n")) {
    if (TABLE_RULE.test(line)) continue;
    if (!TABLE_ROW.test(line)) { prose.push(line); continue; }
    const cells = line.trim().slice(1, -1).split("|").map((cell) => cell.trim()).filter(Boolean);
    if (cells.length > 0) rows.push(cells.join(" · "));
  }
  if (rows.length === 0) return prose.join("\n");
  return prose.join("").trim() !== "" ? prose.join("\n") : rows.join("; ");
}

/** Plain one-line text: markdown markers, tables and whitespace gone, cut at a word with "…". */
export function plainPreview(raw: string): string {
  let text = withoutTables(raw)
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>+|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|[\s(])[*_]+(?=\S)/g, "$1")
    .replace(/(\S)[*_]+(?=[\s).,;:!?]|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= PREVIEW_MAX) return text;
  text = text.slice(0, PREVIEW_MAX - 1);
  const space = text.lastIndexOf(" ");
  if (space > PREVIEW_MAX / 2) text = text.slice(0, space);
  return `${text.replace(/[\s.,;:!?-]+$/, "")}…`;
}

const kindOf = (title: string): CoachConversationKind =>
  title.startsWith(DAILY_PREFIX) || title.startsWith(EVENING_PREFIX) ? "checkin" : title.startsWith(WEEKLY_PREFIX) ? "review" : "other";

export function createCoachConversations(deps: {
  store(space: SpaceContext, projectId: string): Promise<CoachStore>;
  sessions(space: SpaceContext): Pick<SessionService, "list" | "events">;
  now?(): number;
}) {
  // Insertion-ordered, bounded. The key carries Space + person + project, so a
  // preview never crosses those; the value is valid for one `updatedAt`.
  const cache = new Map<string, { updatedAt: number; preview: Preview }>();
  const remember = (key: string, updatedAt: number, preview: Preview): void => {
    cache.delete(key);
    cache.set(key, { updatedAt, preview });
    while (cache.size > PREVIEW_CACHE_MAX) cache.delete(cache.keys().next().value as string);
  };

  /** Newest assistant message inside a bounded tail of the event log. */
  const tail = async (sessions: Pick<SessionService, "events">, sessionId: string): Promise<Preview> => {
    let before: number | undefined;
    for (let page = 0; page < TAIL_PAGES; page++) {
      const events: SessionEvent[] = await sessions.events(sessionId, undefined, {
        limit: TAIL_EVENTS,
        ...(before !== undefined ? { beforeSeq: before } : {}),
      });
      if (events.length === 0) break;
      // Only the model's own words: never tool output, reasoning or context events.
      const hit = events
        .filter((event) => event.type === "assistant/message" && typeof event.data.text === "string" && !event.ignorable)
        .sort((a, b) => b.seq - a.seq)
        .find((event) => plainPreview(String(event.data.text)) !== "");
      if (hit) return { text: plainPreview(String(hit.data.text)), at: hit.time };
      const lowest = Math.min(...events.map((event) => event.seq));
      if (events.length < TAIL_EVENTS || lowest <= 1) break;
      before = lowest;
    }
    return {};
  };

  return async (space: SpaceContext, projectId: string): Promise<CoachConversationList> => {
    const store = await deps.store(space, projectId);
    const profile = store.profile();
    const timeZone = isCoachTimeZone(profile.timeZone) ? profile.timeZone : "UTC";
    const dayOf = (epochMs: number): string => localDateAt(epochMs, timeZone).key;
    const today = dayOf((deps.now ?? Date.now)());
    const sessions = deps.sessions(space);
    const dayChats = new Map(store.listDaySessions(60).map((row) => [row.sessionId, row.dayKey] as const));

    // The person's one thread has its own sheet; it is not a day to browse.
    const threadId = store.kvGet(threadKey(space.userId));
    const owned = (await sessions.list(projectId))
      .filter((session: SessionProjection) => session.projectId === projectId
        && session.id !== threadId
        && !isMatterPurpose(session.purpose)
        && session.spaceId === space.spaceId
        && session.status !== "archived"
        && !session.archivedForMe
        && session.parentId === undefined)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, CONVERSATIONS_MAX);

    const prefix = `${space.spaceId}\0${space.userId}\0${projectId}\0`;
    const conversations: CoachConversation[] = [];
    for (const session of owned) {
      const cached = cache.get(`${prefix}${session.id}`);
      let preview: Preview;
      if (cached && cached.updatedAt === session.updatedAt) {
        preview = cached.preview;
      } else {
        // A chat that cannot be read has no preview; the list never fails over one chat.
        preview = await tail(sessions, session.id).catch(() => ({}));
        remember(`${prefix}${session.id}`, session.updatedAt, preview);
      }
      const dayKey = dayChats.get(session.id);
      conversations.push({
        sessionId: session.id,
        kind: dayKey ? "day" : kindOf(session.title),
        dayKey: dayKey ?? dayOf(session.createdAt),
        title: session.title,
        updatedAt: session.updatedAt,
        busy: BUSY.has(session.status),
        ...(preview.text ? { preview: preview.text, previewAt: preview.at! } : {}),
      });
    }

    // The newest coach words of today; the day chat wins when it has any.
    const todays = conversations.filter((item) => item.dayKey === today && item.preview !== undefined);
    const pool = todays.some((item) => item.kind === "day") ? todays.filter((item) => item.kind === "day") : todays;
    const chosen = pool.reduce<CoachConversation | undefined>(
      (a, b) => (!a || b.previewAt! > a.previewAt! ? b : a), undefined);
    return {
      today,
      conversations,
      ...(chosen ? { whisper: { sessionId: chosen.sessionId, text: chosen.preview!, at: chosen.previewAt!, replying: chosen.busy } } : {}),
    };
  };
}

/** `GET /api/personal-coach/conversations`. */
export function personalCoachConversationRoutes(service: CoachStoreResolver, host: {
  forSpace(space: SpaceContext): { sessions: Pick<SessionService, "list" | "events"> };
}): RouteHandler {
  const list = createCoachConversations({
    store: (space, projectId) => service.forProject(space, projectId),
    sessions: (space) => host.forSpace(space).sessions,
  });
  return async (request) => {
    if (request.path !== "/api/personal-coach/conversations" || request.method !== "GET") return false;
    const projectId = await coachProjectIdOf(request, service);
    request.json(200, await list(request.space, projectId));
    return true;
  };
}
