// `POST /api/voice-mode/brief`: the spoken brief of one conversation
// (`brief.ts`) and its sentences in the language asked for. The server reads
// the newest history itself; no model is called and nothing is written.
//
// Scope comes first, as in `narrateRoutes.ts`: a session outside the request's
// Space answers exactly like one that does not exist, before anything else is
// read.
import type { RouteHandler, SessionEvent, SessionService, SpaceContext } from "@polyth/contracts";
import { effectiveHistory } from "@polyth/session";
import { briefSentences, buildBrief, type VoiceBrief } from "./brief.ts";
import { briefPhrases } from "./briefPhrases.ts";
import { narrationLocale } from "./narrationPhrases.ts";

export const BRIEF_PATH = "/api/voice-mode/brief";

/** At least this long between briefs of one conversation. */
export const BRIEF_SESSION_INTERVAL_MS = 1_000;
/** The newest history is read in pages, as far back as the brief needs. */
export const BRIEF_PAGE_EVENTS = 400;
export const BRIEF_MAX_PAGES = 4;

export interface BriefRequestBody {
  sessionId: string;
  lang: string;
}

export interface BriefAnswer {
  brief: VoiceBrief;
  sentences: string[];
}

export interface BriefRouteDeps {
  forSpace(space: SpaceContext): { sessions: Pick<SessionService, "snapshot" | "events"> };
  now(): number;
}

export function parseBriefRequest(body: unknown): BriefRequestBody | null {
  const data = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
  const lang = typeof data.lang === "string" ? data.lang : "";
  if (!sessionId || sessionId.length > 200) return null;
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(lang)) return null;
  return { sessionId, lang };
}

async function readBrief(sessions: Pick<SessionService, "events">, sessionId: string, now: () => number): Promise<VoiceBrief> {
  let events: SessionEvent[] = [];
  for (let page = 1; ; page++) {
    const before = events[0]?.seq;
    const older = await sessions.events(sessionId, 0, { limit: BRIEF_PAGE_EVENTS, ...(before === undefined ? {} : { beforeSeq: before }) });
    events = [...older, ...events];
    const truncated = older.length >= BRIEF_PAGE_EVENTS;
    const brief = buildBrief(effectiveHistory(events).events, { now: now(), truncated });
    const enough = !brief.partial && brief.answer && (brief.state === "idle" || brief.turnStartedAt !== undefined);
    if (!truncated || enough || page >= BRIEF_MAX_PAGES) return brief;
  }
}

export function briefRoutes(deps: BriefRouteDeps): RouteHandler & { dispose(): void } {
  const lastBySession = new Map<string, number>();
  const inFlight = new Set<string>();

  const handler: RouteHandler = async (rc) => {
    if (rc.path !== BRIEF_PATH || rc.method !== "POST") return false;
    const request = parseBriefRequest(await rc.body());
    if (!request) {
      rc.json(400, { error: "invalid-input", message: "sessionId and lang are required" });
      return true;
    }
    const sessions = deps.forSpace(rc.space).sessions;
    try {
      const projection = await sessions.snapshot(request.sessionId);
      if (projection.purpose === "conversation") throw new Error("Session unavailable");
    } catch {
      rc.json(404, { error: "not-found", message: "Session unavailable" });
      return true;
    }
    const key = `${rc.space.spaceId}:${rc.space.userId}:${request.sessionId}`;
    if (inFlight.has(key) || deps.now() - (lastBySession.get(key) ?? Number.NEGATIVE_INFINITY) < BRIEF_SESSION_INTERVAL_MS) {
      rc.json(429, { error: "rate-limited", message: "Too many brief requests" });
      return true;
    }
    // Claimed before anything is awaited: a second request cannot slip in.
    inFlight.add(key);
    lastBySession.set(key, deps.now());
    try {
      const brief = await readBrief(sessions, request.sessionId, deps.now);
      const phrases = briefPhrases(narrationLocale(request.lang, "en"));
      rc.json(200, { brief, sentences: briefSentences(brief, phrases) } satisfies BriefAnswer);
    } finally {
      inFlight.delete(key);
    }
    return true;
  };
  return Object.assign(handler, {
    dispose() {
      lastBySession.clear();
      inFlight.clear();
    },
  });
}
