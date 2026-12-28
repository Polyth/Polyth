import type { RouteHandler } from "@polyth/contracts";
import type { CoachOutreach, CoachStore } from "./index.ts";
import { isCoachTimeZone, localDateAt, localDayWindow } from "./home.ts";
import { createCoachActionHandler, accountOf, type CoachActionOutcome } from "./outreachActions.ts";
import { eveningItems, type EveningItem } from "./moments.ts";
import { outreachContent, type NoticeAction } from "./outreachNotice.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachStoreResolver } from "./routes.ts";
import type { ReminderNotices } from "./taskReminders.ts";

/** A coach-initiated message as the Today card shows it. */
export interface CoachOutreachCardDto {
  id: string;
  kind: CoachOutreach["kind"];
  title: string;
  body: string;
  /** When it was sent. */
  at: number;
  actions: NoticeAction[];
  /** The weekly card: the built week it points to (`weeks.ts`); absent when the week had no records. */
  weekId?: string;
  /** The evening card: what the day's records say, as items; `body` stays for notices and old clients. */
  evening?: { items: EveningItem[]; doneCount: number; leftCount: number };
  /** Set once a button was pressed; the card shows this line instead of the buttons. */
  answered?: { actionId: string; message: string };
}

/** Today's open and answered outreach rows, newest first. */
export function outreachCards(store: CoachStore, nowMs: number): CoachOutreachCardDto[] {
  const zone = isCoachTimeZone(store.profile().timeZone) ? store.profile().timeZone : "UTC";
  const window = localDayWindow(localDateAt(nowMs, zone), zone);
  const locale = store.locale() ?? "en";
  return store.listOutreach({ status: "sent", sinceMs: window.start - 24 * 3_600_000, limit: 50 })
    .filter((row) => (row.sentAt ?? 0) >= window.start && (row.sentAt ?? 0) < window.end)
    .filter((row) => row.action !== undefined || row.expiresAt === undefined || row.expiresAt > nowMs)
    .sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0))
    .map((row) => {
      const content = outreachContent(store, row, locale);
      const evening = eveningItems(row, locale);
      return {
        id: row.id, kind: row.kind, title: content.title, body: content.body, at: row.sentAt!,
        actions: row.action ? [] : content.actions,
        ...(evening ? { evening } : {}),
        ...(row.kind === "weekly" && typeof row.payload.weekId === "string" ? { weekId: row.payload.weekId } : {}),
        ...(row.action ? { answered: { actionId: row.action, message: row.outcomeMessage ?? "" } } : {}),
      };
    });
}

/** One press on a card, for the route and the companion service alike: the same handler, and the host notice settled. */
export async function pressOutreachCard(input: {
  store: CoachStore;
  account: { userId: string; spaceId: string };
  projectId: string;
  outreachId: string;
  actionId: string;
  now: () => number;
  notices?: (() => ReminderNotices | undefined) | undefined;
}): Promise<CoachActionOutcome> {
  const { store, account, projectId, outreachId, actionId, now, notices } = input;
  const handler = createCoachActionHandler({ storeFor: async () => store, now });
  const outcome = await handler.handle({ account, projectId, target: { type: "outreach", outreachId }, actionId });
  // The host notice for this outreach is answered too: its buttons go.
  if (outcome.status !== "stale") {
    const decided = outcome.status === "answered" ? outcome.actionId ?? actionId : actionId;
    try {
      await notices?.()?.resolve?.(account, `personal-coach:outreach:${projectId}:${outreachId}`, {
        actionId: decided, ...(outcome.message ? { message: outcome.message } : {}),
      });
    } catch { /* the card is answered either way; never log the notice */ }
  }
  return outcome;
}

/**
 * `POST /api/personal-coach/outreach/:id/action` `{ projectId, actionId }`, the
 * Today card's route into the one handler the notification buttons use, and
 * `PUT /api/personal-coach/locale` `{ projectId, locale }`, the language the
 * server writes outreach in.
 */
export function personalCoachOutreachRoutes(
  service: CoachStoreResolver,
  now: () => number = Date.now,
  /** Resolved when a press lands, never at registration. */
  notices?: () => ReminderNotices | undefined,
): RouteHandler {
  return async (request) => {
    const match = /^\/api\/personal-coach\/outreach\/([^/]+)\/action$/.exec(request.path);
    const localePath = request.path === "/api/personal-coach/locale";
    if (!match && !localePath) return false;
    if (match && request.method !== "POST") return false;
    if (localePath && request.method !== "PUT") return false;
    const projectId = await coachProjectIdOf(request, service);
    const store = await service.forProject(request.space, projectId);
    const input = await request.body();
    if (localePath) {
      if (typeof input.locale !== "string") throw Object.assign(new Error("locale must be a language tag"), { code: "invalid-input" });
      if (store.locale() !== input.locale) store.setLocale(input.locale);
      request.json(200, { locale: store.locale() });
      return true;
    }
    if (typeof input.actionId !== "string") throw Object.assign(new Error("actionId is required"), { code: "invalid-input" });
    // A malformed percent-encoding is an id nobody has: the same answer as an unknown one.
    let outreachId: string;
    try { outreachId = decodeURIComponent(match![1]!); } catch { outreachId = ""; }
    const outcome = await pressOutreachCard({ store, account: accountOf(request.space), projectId, outreachId, actionId: input.actionId, now, notices });
    const { actionId: _decided, ...rest } = outcome;
    request.json(200, { actionId: input.actionId, ...rest });
    return true;
  };
}
