// Browser-safe shapes shared by Start's server and web entries.
export interface StartNewsItemDto {
  key: string;
  packageId: string;
  date: string;
  title: string;
  body: string;
  media?: { kind: "image"; src: string } | { kind: "pattern"; pattern: string };
  /** The control's own glyph and where it lives, for the card. */
  icon?: string;
  where?: string;
  /** Announced on this kind of device only. */
  device?: "phone" | "desktop";
  badge?: string[];
  spotlight?: Array<{ anchors: string[]; title: string; body: string; prefer?: "right" | "left" | "bottom" | "top"; place?: string }>;
  seen: boolean;
}

export interface StartNewsResponse {
  items: StartNewsItemDto[];
  agentId: string | null;
  declined: boolean;
  /** When Start met this person (ms), null before the first visit. */
  metAt: number | null;
}

/** How long the Start compass stays on the rail after Start meets someone. */
export const COMPASS_DAYS = 14;
const DAY_MS = 86_400_000;

/** The compass is a way in for newcomers and the home of the "New" mark: it
 *  sits on the rail for the first COMPASS_DAYS, or while news is unseen, and
 *  afterwards Start lives on the Agents page (and in search) only. */
export function compassOnRail(input: { metAt: number | null | undefined; unseen: number; now: number }): boolean {
  if (input.unseen > 0) return true;
  if (typeof input.metAt !== "number" || !Number.isFinite(input.metAt)) return true;
  return input.now - input.metAt < COMPASS_DAYS * DAY_MS;
}

export interface StartEnsureResponse {
  agentId?: string;
  projectId?: string;
  created?: boolean;
  declined?: boolean;
}
