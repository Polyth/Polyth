/** The sections of the coach's page, as the navigator's menu lists them. */
export type CoachPlaceId = "talk" | "path" | "about" | "chats";

/** Which section is in sight, null while the page is closed: the page says it, the navigator's menu marks it. */
export interface CoachPlace {
  get(): CoachPlaceId | null;
  set(next: CoachPlaceId | null): void;
  subscribe(listener: () => void): () => void;
}

export function createCoachPlace(): CoachPlace {
  let now: CoachPlaceId | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => now,
    set(next) {
      if (next === now) return;
      now = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
