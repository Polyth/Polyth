// When a spoken reminder is due: the `inMinutes` / `at` / `timeZone` forms of
// `polyth_say`. The wall-clock rules match `polyth_planner`'s; they are copied
// because removable packages do not depend on each other.

/** How far ahead a spoken reminder may be set. */
export const SAY_MAX_AHEAD_MINUTES = 7 * 24 * 60;

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

export const isZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

export const serverZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** Wall-clock fields of `epoch` in `zone`. */
function wallOf(epoch: number, zone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(epoch));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

/** Milliseconds `zone` is ahead of UTC at `epoch`. */
function offsetAt(epoch: number, zone: string): number {
  const whole = Math.floor(epoch / 1000) * 1000;
  const w = wallOf(whole, zone);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - whole;
}

/** Epoch of a wall-clock time in `zone` (day overflow rolls over). A time
 *  skipped by a DST jump lands after the jump; a repeated one resolves to its
 *  first occurrence. */
function zonedEpoch(y: number, mo: number, d: number, h: number, mi: number, s: number, zone: string): number {
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  const first = asUtc - offsetAt(asUtc, zone);
  const second = asUtc - offsetAt(first, zone);
  const exact = [first, second].filter((epoch) => epoch + offsetAt(epoch, zone) === asUtc);
  return exact.length ? Math.min(...exact) : Math.max(first, second);
}

/** `at` → epoch ms. An explicit offset/Z wins; otherwise the time is a wall
 *  clock in `zone`; a bare `HH:MM` is its next occurrence after `now`. */
export function parseAt(raw: string, zone: string, now: number): number {
  const text = raw.trim();
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (clock) {
    const [h, mi, s] = [Number(clock[1]), Number(clock[2]), Number(clock[3] ?? 0)];
    if (h > 23 || mi > 59 || s > 59) throw invalid(`at: ${text} is not a valid time of day`);
    const today = wallOf(now, zone);
    const at = zonedEpoch(today.y, today.mo, today.d, h, mi, s, zone);
    return at > now ? at : zonedEpoch(today.y, today.mo, today.d + 1, h, mi, s, zone);
  }
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (local) {
    const [y, mo, d, h, mi, s] = local.slice(1).map((value) => Number(value ?? 0)) as [number, number, number, number, number, number];
    const date = new Date(Date.UTC(y, mo - 1, d));
    if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) throw invalid(`at: ${text} is not a valid date`);
    if (h > 23 || mi > 59 || s > 59) throw invalid(`at: ${text} is not a valid time of day`);
    return zonedEpoch(y, mo, d, h, mi, s, zone);
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(text)) {
    const at = Date.parse(text);
    if (Number.isFinite(at)) return at;
  }
  throw invalid("at must be HH:MM, YYYY-MM-DDTHH:MM (wall clock in timeZone) or RFC 3339 with an offset");
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** `2026-11-30T18:30:00+02:00`: the instant, written with `zone`'s offset. */
export function isoWithOffset(epoch: number, zone: string): string {
  const w = wallOf(epoch, zone);
  const minutes = Math.round(offsetAt(epoch, zone) / 60_000);
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** `2026-11-30 18:30 Europe/Kyiv`: what the person's clock will read. */
export function wallTime(epoch: number, zone: string): string {
  const w = wallOf(epoch, zone);
  return `${w.y}-${pad(w.mo)}-${pad(w.d)} ${pad(w.h)}:${pad(w.mi)} ${zone}`;
}

/** The due time of a create call: neither `inMinutes` nor `at` means now. */
export function resolveDeliverAt(
  input: { inMinutes?: unknown; at?: unknown },
  zone: string,
  now: number,
): { deliverAt: number; immediate: boolean } {
  const given = (value: unknown) => value !== undefined && value !== null && value !== "";
  if (given(input.inMinutes) && given(input.at)) throw invalid("give at most one of inMinutes or at");
  if (given(input.inMinutes)) {
    const minutes = typeof input.inMinutes === "number" || typeof input.inMinutes === "string" ? Number(input.inMinutes) : NaN;
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > SAY_MAX_AHEAD_MINUTES) {
      throw invalid(`inMinutes must be a number above 0 and at most ${SAY_MAX_AHEAD_MINUTES}`);
    }
    return { deliverAt: now + Math.round(minutes * 60_000), immediate: false };
  }
  if (given(input.at)) {
    if (typeof input.at !== "string") throw invalid("at must be a string");
    const at = parseAt(input.at, zone, now);
    if (at <= now) throw invalid(`at is in the past (${wallTime(at, zone)}); now is ${wallTime(now, zone)}`);
    if (at - now > SAY_MAX_AHEAD_MINUTES * 60_000) throw invalid("at must be within 7 days");
    return { deliverAt: at, immediate: false };
  }
  return { deliverAt: now, immediate: true };
}
