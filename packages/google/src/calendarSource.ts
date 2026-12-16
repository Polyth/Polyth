// A read-only view of the person's own Google calendars for other packages
// (the host's calendar-source registry, `SERVER_CALENDAR_SOURCES`). It reuses the
// package's account, grant and calendar code; it caches and stores nothing.
import type { CalendarEventSummary, CalendarSource } from "@polyth/plugins";
import type { GoogleConnector } from "./accounts.ts";
import { createCalendarService } from "./calendar.ts";

const MAX_CALENDARS = 12;
const MAX_EVENTS_PER_CALENDAR = 250;
const MAX_WINDOW_MS = 62 * 24 * 60 * 60 * 1000;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

type Person = { userId: string; spaceId: string };

const refuse = (code: "not-found" | "invalid-input" | "unavailable", message: string): never => {
  throw Object.assign(new Error(message), { code });
};

const instant = (value: unknown, label: string): number => {
  const ms = typeof value === "string" && INSTANT.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? refuse("invalid-input", `${label} must be an ISO-8601 instant with an offset.`) : ms;
};

const sortKey = (start: string, allDay: boolean): number => Date.parse(allDay ? `${start}T00:00:00Z` : start);

export function createGoogleCalendarSource(connector: GoogleConnector): CalendarSource {
  // Only the person's OWN accounts turned on in this Space and holding calendar.read.
  const ownAccounts = (person: Person) => {
    try {
      return connector.listAccounts(person.spaceId, { kind: "person", userId: person.userId })
        .filter((row) => row.enabled === true && row.capabilities.includes("calendar.read"));
    } catch {
      return [];
    }
  };

  return {
    id: "google",
    label: "Google Calendar",
    async accounts(person) {
      return ownAccounts(person).map((row) => ({ id: row.id, label: row.email }));
    },
    async listEvents(person, input) {
      const account = ownAccounts(person).find((row) => row.id === input?.accountId);
      if (!account) return refuse("not-found", "That calendar account is not available.");
      const min = instant(input.timeMin, "timeMin");
      const max = instant(input.timeMax, "timeMax");
      if (min >= max) refuse("invalid-input", "timeMin must be earlier than timeMax.");
      if (max - min > MAX_WINDOW_MS) refuse("invalid-input", "The window may span at most 62 days.");
      const signal = input.signal;
      const unavailable = (): never => refuse("unavailable", "Google Calendar could not be read for this account.");

      let calendars;
      let service;
      try {
        service = createCalendarService(connector.client(person.spaceId, { kind: "person", userId: person.userId }, account.id));
        calendars = await service.listCalendars(signal ? { signal } : {});
      } catch {
        return unavailable();
      }
      const timeZone = calendars.find((row) => row.primary)?.timeZone;
      const visible = calendars.filter((row) => row.selected && row.id).sort((a, b) => Number(b.primary) - Number(a.primary));
      let complete = visible.length <= MAX_CALENDARS;
      const chosen = visible.slice(0, MAX_CALENDARS);

      const settled = await Promise.allSettled(chosen.map((calendar) => service.listEvents({
        calendarId: calendar.id,
        timeMin: input.timeMin,
        timeMax: input.timeMax,
        maxResults: MAX_EVENTS_PER_CALENDAR,
        ...(signal ? { signal } : {}),
      })));
      const rows: Array<{ key: number; event: CalendarEventSummary }> = [];
      let worked = 0;
      for (const result of settled) {
        if (result.status === "rejected") { complete = false; continue; }
        worked += 1;
        if (result.value.nextPageToken) complete = false;
        for (const raw of result.value.events) {
          if (raw.status === "cancelled" || raw.selfResponse === "declined") continue;
          const allDay = raw.allDay;
          const edge = (time: typeof raw.start): string => "date" in time ? time.date : new Date(time.dateTime).toISOString();
          const start = edge(raw.start);
          rows.push({
            key: sortKey(start, allDay),
            event: {
              id: raw.id,
              calendarId: raw.calendarId,
              title: raw.summary ?? "",
              start,
              end: edge(raw.end),
              allDay,
              status: raw.status === "tentative" || (raw.selfResponse !== undefined && raw.selfResponse !== "accepted") ? "tentative" : "confirmed",
              busy: raw.transparency !== "transparent",
            },
          });
        }
      }
      if (chosen.length > 0 && worked === 0) return unavailable();
      rows.sort((a, b) => a.key - b.key || (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0));
      return { events: rows.map((row) => row.event), ...(timeZone ? { timeZone } : {}), complete };
    },
  };
}
