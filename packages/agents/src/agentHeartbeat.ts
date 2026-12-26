// Heartbeat: a light, frequent wake inside the agent's ongoing conversation.
// On every beat the agent walks its checklist and stays quiet unless something
// changed — the cheap way to be proactive. Pure and browser-safe: the service
// arms beats with it and the editor previews the same clock.
//
// A `random` heartbeat paces itself: the agent checks in a few times a day at
// moments nobody set, less often while its checks keep finding nothing, and
// not at all once it has nothing left to look after. It costs a turn only
// while there is something to watch.

export interface AgentHeartbeat {
  /** Minutes between beats; with `random`, the middle of the range a gap is
   *  drawn from. */
  everyMinutes: number;
  /** Self-paced: every gap is drawn at random around `everyMinutes`
   *  (`RANDOM_GAP_MIN`–`RANDOM_GAP_MAX` of it), stretches while beats stay
   *  quiet, and beats rest once nothing is left to look after (`beatsRest`). */
  random?: true;
  /** Every beat runs in a short conversation of its own that starts from the
   *  charter and the notebook, so its cost does not grow with the ongoing one.
   *  What it reports reaches that one with its next wake. */
  light?: true;
  /** Local active window in minutes after midnight, end exclusive. Both absent
   *  = around the clock; `activeTo` < `activeFrom` wraps past midnight. */
  activeFrom?: number;
  activeTo?: number;
  /** IANA zone of the active window. */
  timeZone: string;
  /** What to look at on every beat. Empty = the standing instructions. */
  checklist: string;
}

export const HEARTBEAT_MIN_MINUTES = 10;
export const HEARTBEAT_MAX_MINUTES = 24 * 60;
export const CHECKLIST_LIMIT = 2_000;
export const HEARTBEAT_STEPS = [15, 30, 60, 120, 240] as const;

/** A random gap is this share of `everyMinutes`, evenly drawn. */
export const RANDOM_GAP_MIN = 0.5;
export const RANDOM_GAP_MAX = 1.5;
/** Every this many quiet beats in a row, a random gap grows by one more
 *  `everyMinutes`, up to the stretch its need allows (`stretchOf`). */
export const QUIET_STRETCH_EVERY = 2;
/** How soon the agent must notice what it looks after. */
export type BeatUrgency = "urgent" | "normal" | "relaxed";
/** The longest a quiet streak stretches a random gap, in `everyMinutes`.
 *  Replayed over real heartbeat histories, four found news up to 16 hours
 *  late; two kept every find within minutes for 58% of the tokens. */
export const QUIET_STRETCH: Record<BeatUrgency, number> = { urgent: 1, normal: 2, relaxed: 4 };
export const QUIET_STRETCH_MAX = QUIET_STRETCH.relaxed;
/** After this many quiet beats in a row, a random heartbeat of an agent
 *  judged to have nothing to look after rests until it is active again. */
export const QUIET_REST_AFTER = 6;

/** What a decision model made of the agent's charter, checklist and duties.
 *  Code decides with it: it only ever moves the pace inside these bounds. */
export interface BeatNeed {
  /** `beatNeedKey` of the text it was judged from; another key is stale. */
  key: string;
  /** It has something to look after on its own, between conversations. */
  watches: boolean;
  urgency: BeatUrgency;
}

const NEED_CHARTER_LIMIT = 4_000;

/** What a need is judged from: the charter (cut), the checklist and the
 *  duties. Nothing else about the agent changes the answer. */
export function beatNeedText(task: { prompt: string; heartbeat?: AgentHeartbeat; duties?: readonly { text: string }[] }): string {
  const checklist = task.heartbeat?.checklist.trim();
  return [
    `Instructions:\n${task.prompt.trim().slice(0, NEED_CHARTER_LIMIT)}`,
    ...(checklist ? [`Checklist:\n${checklist}`] : []),
    ...(task.duties?.length ? [`Looks after all the time:\n${task.duties.map((duty) => `- ${duty.text}`).join("\n")}`] : []),
  ].join("\n\n");
}

/** Tells one `beatNeedText` from another (two FNV-1a hashes and the length);
 *  it guards nothing. */
export function beatNeedKey(task: Parameters<typeof beatNeedText>[0]): string {
  const text = beatNeedText(task);
  let a = 0x811c9dc5;
  let b = 0x9dc5811c;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ (code + i), 0x01000193);
  }
  return `${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}-${text.length.toString(36)}`;
}

/** What a new agent gets when nobody chose: about four checks a day at random
 *  moments of the waking hours, each in a short conversation of its own. */
export const DEFAULT_CHECK_INS = { everyMinutes: 240, random: true, activeFrom: 8 * 60, activeTo: 22 * 60, light: true } as const;

const DAY = 24 * 60;

const err = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

function validZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Validate untrusted input into a heartbeat; throws `invalid-input`. */
export function validateHeartbeat(raw: unknown): AgentHeartbeat {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw err("heartbeat must be an object");
  const input = raw as Record<string, unknown>;
  const every = Number(input.everyMinutes);
  if (!Number.isInteger(every) || every < HEARTBEAT_MIN_MINUTES || every > HEARTBEAT_MAX_MINUTES) {
    throw err(`heartbeat.everyMinutes must be a whole number from ${HEARTBEAT_MIN_MINUTES} to ${HEARTBEAT_MAX_MINUTES}`);
  }
  if (!validZone(input.timeZone)) throw err("heartbeat.timeZone must be an IANA time zone");
  const hasFrom = input.activeFrom !== undefined && input.activeFrom !== null;
  const hasTo = input.activeTo !== undefined && input.activeTo !== null;
  if (hasFrom !== hasTo) throw err("heartbeat.activeFrom and activeTo go together");
  let window: Pick<AgentHeartbeat, "activeFrom" | "activeTo"> = {};
  if (hasFrom) {
    const from = Number(input.activeFrom);
    const to = Number(input.activeTo);
    if (!Number.isInteger(from) || from < 0 || from >= DAY) throw err("heartbeat.activeFrom must be minutes after midnight (0–1439)");
    if (!Number.isInteger(to) || to < 1 || to > DAY) throw err("heartbeat.activeTo must be minutes after midnight (1–1440)");
    if (from === to % DAY) throw err("heartbeat active hours must not be empty");
    window = { activeFrom: from, activeTo: to };
  }
  const checklist = typeof input.checklist === "string" ? input.checklist.replace(/\r\n/g, "\n").trim() : "";
  if (checklist.length > CHECKLIST_LIMIT) throw err(`heartbeat.checklist is limited to ${CHECKLIST_LIMIT} characters`);
  return {
    everyMinutes: every,
    ...(input.random === true ? { random: true as const } : {}),
    ...(input.light === true ? { light: true as const } : {}),
    ...window,
    timeZone: input.timeZone as string,
    checklist,
  };
}

/** The check-ins a new agent starts with, in the person's time zone. */
export const defaultCheckIns = (timeZone: string): AgentHeartbeat => ({ ...DEFAULT_CHECK_INS, timeZone, checklist: "" });

/** Local minutes after midnight of `at` in `timeZone`. */
export function minuteOfDay(at: number, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
    const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
    const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
    return (hour % 24) * 60 + minute;
  } catch {
    const date = new Date(at);
    return date.getUTCHours() * 60 + date.getUTCMinutes();
  }
}

export function inActiveHours(minute: number, beat: Pick<AgentHeartbeat, "activeFrom" | "activeTo">): boolean {
  if (beat.activeFrom === undefined || beat.activeTo === undefined) return true;
  const from = beat.activeFrom;
  const to = beat.activeTo % DAY;
  return from < to ? minute >= from && minute < to : minute >= from || minute < to;
}

/** `at`, or the start of the next active window after it. A daylight-saving
 *  shift is corrected by re-checking the landing minute. */
export function nextActiveTime(at: number, beat: AgentHeartbeat): number {
  let candidate = at;
  for (let guard = 0; guard < 4; guard += 1) {
    const minute = minuteOfDay(candidate, beat.timeZone);
    if (inActiveHours(minute, beat)) return candidate;
    const wait = ((beat.activeFrom! - minute) + DAY) % DAY || DAY;
    candidate = Math.floor(candidate / 60_000) * 60_000 + wait * 60_000;
  }
  return candidate;
}

/** What decides the pace of a heartbeat besides its settings. */
export interface BeatPace {
  /** Beats in a row that found nothing; anything the agent reported, and
   *  anything the person wrote to it, starts the count again. */
  quietBeats?: number;
  /** What it looks after all the time. */
  duties?: readonly unknown[];
  /** Requests waiting for its next wake. */
  nextWake?: readonly unknown[];
  /** The judged need, when a decision model was there to give one. */
  need?: BeatNeed;
}

/** A random heartbeat rests: its checks kept finding nothing, a decision
 *  model judged that the agent looks after nothing on its own, and it has
 *  no duties, no checklist and no request waiting for its next wake. Without
 *  that judgment it never rests: a charter alone may say what to watch.
 *  Being active again (`quietBeats` back to 0) or getting something to look
 *  after ends the rest. */
export function beatsRest(task: BeatPace & { heartbeat?: AgentHeartbeat }): boolean {
  const beat = task.heartbeat;
  if (!beat?.random || (task.quietBeats ?? 0) < QUIET_REST_AFTER) return false;
  if (task.need?.watches !== false) return false;
  return !beat.checklist && !task.duties?.length && !task.nextWake?.length;
}

/** How far a quiet streak may stretch this agent's random gaps. */
export const stretchOf = (need: Pick<BeatNeed, "urgency"> | undefined): number => QUIET_STRETCH[need?.urgency ?? "normal"];

/** Minutes of active time (all day without a window). */
function activeMinutes(beat: Pick<AgentHeartbeat, "activeFrom" | "activeTo">): number {
  return beat.activeFrom === undefined || beat.activeTo === undefined
    ? DAY
    : ((beat.activeTo % DAY) - beat.activeFrom + DAY) % DAY || DAY;
}

/** Minutes to the next beat. A fixed heartbeat keeps its interval; a random
 *  one draws the gap and stretches it by the quiet streak. `random` returns
 *  [0, 1). */
export function beatGapMinutes(
  beat: AgentHeartbeat,
  quietBeats = 0,
  random: () => number = Math.random,
  need?: Pick<BeatNeed, "urgency">,
): number {
  if (!beat.random) return beat.everyMinutes;
  const stretch = Math.min(stretchOf(need), 1 + Math.floor(Math.max(0, quietBeats) / QUIET_STRETCH_EVERY));
  const share = RANDOM_GAP_MIN + (RANDOM_GAP_MAX - RANDOM_GAP_MIN) * random();
  const gap = Math.round(beat.everyMinutes * stretch * share);
  return Math.min(HEARTBEAT_MAX_MINUTES, Math.max(HEARTBEAT_MIN_MINUTES, gap));
}

/** When the next beat is due; null while it has none (off, stopped, resting).
 *  Never in the past: beats missed while Polyth was not running are not
 *  caught up. The result is drawn once and kept (`nextBeatAt`), so a random
 *  beat does not move until it has run. */
export function computeNextBeat(
  task: BeatPace & { heartbeat?: AgentHeartbeat; enabled: boolean; tripped?: unknown; lastBeatAt?: number },
  now: number,
  random: () => number = Math.random,
): number | null {
  const beat = task.heartbeat;
  if (!beat || !task.enabled || task.tripped || beatsRest(task)) return null;
  const step = beatGapMinutes(beat, task.quietBeats, random, task.need) * 60_000;
  const planned = (task.lastBeatAt ?? now) + step;
  // A random beat whose gap already passed (a rest ended, a streak broke)
  // is drawn from now, so it never follows on the heels of what moved it.
  const due = planned > now ? planned : beat.random ? now + step : now;
  const active = nextActiveTime(due, beat);
  if (!beat.random || active === due) return active;
  // Outside the active hours a random beat does not wait at the door: it
  // lands somewhere in the first part of the window, so agents do not all
  // check at its first minute.
  const room = Math.min(beat.everyMinutes, activeMinutes(beat) / 2);
  return nextActiveTime(active + Math.floor(room * random()) * 60_000, beat);
}

/** Beats in one day, for the editor's estimate. */
export function beatsPerDay(beat: Pick<AgentHeartbeat, "everyMinutes" | "activeFrom" | "activeTo">): number {
  return Math.max(1, Math.floor(activeMinutes(beat) / beat.everyMinutes));
}

/** "08:00" for 480; the end of the day reads "24:00". */
export const clockOf = (minutes: number): string =>
  minutes >= DAY ? "24:00" : `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
