import type { CoachOutreach, CoachRoutine, CoachStore } from "./index.ts";
import { clock, message, messageN } from "./outreachCopy.ts";
import { momentContent, weekIntent } from "./moments.ts";

/** A notification button, as the host's `NotificationAction`. */
export interface NoticeAction { id: string; title: string; mode: "background" | "open" }

const TITLE_MAX = 120;
const clip = (text: string, max = TITLE_MAX): string => text.trim().slice(0, max);

export interface NoticeContent {
  title: string;
  body: string;
  /** The Today card's buttons. */
  actions: NoticeAction[];
  /** The notification's buttons (at most 2), when they differ from the card's. */
  noticeActions?: NoticeAction[];
}

/** Buttons of a practice reminder: Start, and the easy version when the routine has one. */
export function practiceActions(routine: CoachRoutine, locale: string): NoticeAction[] {
  const actions: NoticeAction[] = [{ id: "start", title: message(locale, "coach.notice.start"), mode: "open" }];
  if (routine.easy) {
    actions.push({ id: "easy", title: clip(message(locale, "coach.notice.easy", { minutes: routine.easy.minutes }), 24), mode: "open" });
  }
  return actions;
}

/** Buttons of a task reminder. */
export const taskActions = (locale: string): NoticeAction[] => [
  { id: "done", title: message(locale, "coach.notice.done"), mode: "background" },
  { id: "in-hour", title: message(locale, "coach.notice.inHour"), mode: "background" },
];

const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** The text and buttons of one outreach row, from its record only. */
export function outreachContent(store: CoachStore, row: CoachOutreach, locale: string): NoticeContent {
  if (row.kind === "morning" || row.kind === "evening" || row.kind === "weekly") return momentContent(row, locale);
  const routine = row.routineId ? store.getRoutine(row.routineId) : undefined;
  const practice = routine?.title.trim() ?? "";
  const minutes = num(row.payload.minutes);
  if (row.kind === "after-skip") {
    const slotMinute = num(row.payload.slotMinute) ?? 13 * 60;
    return {
      title: clip(message(locale, "coach.outreach.skip.title", { practice })),
      body: message(locale, row.payload.variant === "evening" ? "coach.outreach.skip.bodyEvening" : "coach.outreach.skip.bodyNoon", { minutes: minutes ?? 0 }),
      actions: [
        { id: "later", title: clip(message(locale, "coach.outreach.at", { time: clock(slotMinute) }), 24), mode: "background" },
        { id: "skip", title: message(locale, "coach.outreach.notToday"), mode: "background" },
      ],
    };
  }
  if (row.kind === "easy-later") {
    return {
      title: clip(message(locale, "coach.outreach.later.title", { practice })),
      body: message(locale, "coach.outreach.later.body", { minutes: minutes ?? 0 }),
      actions: [
        { id: "start", title: message(locale, "coach.notice.start"), mode: "open" },
        { id: "skip", title: message(locale, "coach.outreach.notToday"), mode: "background" },
      ],
    };
  }
  const days = num(row.payload.days) ?? 0;
  return {
    title: clip(messageN(locale, "coach.outreach.silence.title", days)),
    body: minutes !== undefined ? messageN(locale, "coach.outreach.silence.body", minutes) : message(locale, "coach.outreach.silence.bodyStep"),
    actions: [
      routine && minutes !== undefined
        ? { id: "start", title: clip(message(locale, "coach.outreach.startMinutes", { minutes }), 24), mode: "open" }
        : { id: "start", title: message(locale, "coach.outreach.open"), mode: "open" },
      { id: "not-now", title: message(locale, "coach.outreach.notNow"), mode: "background" },
    ],
  };
}

/** The intent a `start` press on an outreach row hands to the app. */
export function startIntent(row: CoachOutreach): string {
  if (row.kind === "weekly") return weekIntent(row);
  if (!row.routineId) return "today";
  return `run:${row.routineId}:${row.kind === "after-skip" ? "full" : "easy"}`;
}
