import type { CalendarSource, ServerCalendarSources } from "@polyth/plugins";

/** The registry behind `SERVER_CALENDAR_SOURCES`: calendar packages register a
 *  source, consumers list them. The host stores the sources and nothing of
 *  what they return. */
export function createCalendarSources(): ServerCalendarSources {
  const sources = new Map<string, CalendarSource>();
  return {
    register(source) {
      const id = source?.id;
      if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
        throw Object.assign(new Error("invalid calendar source id"), { code: "invalid-input" });
      }
      sources.set(id, source);
      // Only the registration that is still current removes the entry.
      return { dispose: () => { if (sources.get(id) === source) sources.delete(id); } };
    },
    list: () => [...sources.values()],
    get: (id) => sources.get(id),
  };
}
