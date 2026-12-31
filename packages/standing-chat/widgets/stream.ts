// The conversation in the browser: which days there are, which are open, what
// they hold, and the words on their way. No React and no clock of its own.
import type { AttachmentRef, JsonObject } from "@polyth/contracts";
import type { StandingContentsDto, StandingDayDto, StandingEntryDto, StandingMatterDto, StandingMatterPageDto, StandingResultDto, StandingSearchDto } from "@polyth/contracts/standing";
import { dayOf } from "../src/days.ts";
import type { OutgoingWords } from "../src/live.ts";
import type { StandingUnread } from "../src/rhythm.ts";
import { pathToDay, telescope, unfold, type StandingSpan } from "../src/telescope.ts";
import type { StandingSpot } from "./scroll.ts";
import type { StandingQuery, StandingSource } from "./source.ts";

export interface StandingStreamState {
  phase: "loading" | "ready" | "failed";
  timeZone: string;
  today: string;
  /** Days that hold something, oldest first. */
  days: readonly StandingDayDto[];
  /** The owner's facts for weeks and months. */
  facts: Readonly<Record<string, JsonObject>>;
  /** Where older months begin; null when the beginning is here. */
  before: string | null;
  entries: ReadonlyMap<string, readonly StandingEntryDto[]>;
  /** Parts open now, by span key. */
  open: ReadonlySet<string>;
  /** Parts on their way to opening, and those that could not be read. */
  opening: ReadonlySet<string>;
  failed: ReadonlySet<string>;
  /** The person's words before the page has them; the entry that comes back carries their id as `clientId`. */
  outgoing: readonly OutgoingWords[];
  /** What came while the person was away: after what they had read, up to when they came. */
  unread: StandingUnread | null;
  /** What branched off it, oldest first; null when its owner has no matters. */
  matters: readonly StandingMatterDto[] | null;
  /** What is being written in each of them and is neither sent nor saved yet. */
  notes: ReadonlyMap<string, MatterNote>;
}

/** A result corrected by hand and not kept yet; `from` is the version under the pen. */
export interface MatterEdit { from: string; kind: string; value: JsonObject }
export interface MatterNote { words?: string; edit?: MatterEdit }

export interface StandingStream {
  getState(): StandingStreamState;
  subscribe(listener: () => void): () => void;
  /** The server's time now. */
  now(): number;
  /** Read it from the start; what is on screen stays until the answer is here. */
  load(): Promise<void>;
  /** The conversation comes on screen again: what was read by then is no longer new. */
  enter(): Promise<void>;
  /** Something was said or written down: read today again, or the day it belongs to. */
  refresh(day?: string): Promise<void>;
  /** Read older months, all of them or until this day is here. */
  readBack(until?: string): Promise<void>;
  toggle(span: StandingSpan): Promise<void>;
  /** Open every part around a day, or only down to one of them (a week, a
   *  month); true when it is in the stream. */
  reveal(day: string, part?: string): Promise<boolean>;
  /** Leave only these parts open: the way back from a jump. */
  refold(open: ReadonlySet<string>): void;
  /** Show words at once and deliver them; `{ queued: true }` from the delivery
   *  means they are answered after what is being said now. */
  say(words: { text: string; attachments?: readonly AttachmentRef[] }, deliver: (id: string) => Promise<unknown>): Promise<boolean>;
  /** Try again, or take back, words that did not go out. */
  retry(id: string): Promise<boolean>;
  drop(id: string): void;
  seen(at: number): void;
  search(query: StandingQuery, signal?: AbortSignal): Promise<StandingSearchDto>;
  /** Begin a matter with these words; `from` is the entry it grows out of. */
  startMatter(text: string, from?: string): Promise<StandingMatterDto>;
  /** Put a matter away, or take it back: shown at once, undone if it could not be kept. */
  closeMatter(id: string): Promise<void>;
  reopenMatter(id: string): Promise<void>;
  /** Absent where nobody reminds of a matter. */
  muteMatter?: ((id: string, muted: boolean) => Promise<void>) | undefined;
  matterPage(id: string): Promise<StandingMatterPageDto>;
  editMatter(id: string, version: MatterEdit): Promise<StandingResultDto>;
  chooseInMatter(id: string, result: string, option: string, words?: string): Promise<{ result: StandingResultDto; said: boolean }>;
  /** Keep what is being written in a matter; undefined takes it away. */
  note(id: string, change: { words?: string; edit?: MatterEdit | undefined }): void;
  /** Where the reader was, while another view of the page is open. */
  place: (StandingSpot & { at: number }) | null;
  /** What they were writing, so that coming back finds it. */
  draft: string;
  /** Files that wait with it. */
  files: AttachmentRef[];
}

export interface StandingStreamOptions {
  now?(): number;
  newId?(): string;
  /** Keep what is being written under this name on this device, past a reload. */
  keep?: string;
  /** Waits for a quiet moment between two pages of old months. */
  idle?(): Promise<void>;
}

/** Pages of old months read in one go: a page holds 45 days or more. */
const BACK_PAGES = 60;

const EMPTY: StandingStreamState = {
  phase: "loading", timeZone: "UTC", today: "", days: [], facts: {}, before: null, entries: new Map(),
  open: new Set(), opening: new Set(), failed: new Set(), outgoing: [], unread: null, matters: null, notes: new Map(),
};

const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/** The new page with every unchanged entry kept as the same object, so its row is not drawn again. */
export function keepSame<T extends { id: string }>(before: readonly T[] | null | undefined, after: readonly T[]): readonly T[] {
  if (!before) return after;
  const known = new Map(before.map((entry) => [entry.id, entry]));
  const next = after.map((entry) => {
    const old = known.get(entry.id);
    return old && same(old, entry) ? old : entry;
  });
  return next.length === before.length && next.every((entry, index) => entry === before[index]) ? before : next;
}

const withDays = (known: readonly StandingDayDto[], more: readonly StandingDayDto[]): StandingDayDto[] => {
  const days = new Map(known.map((day) => [day.day, day]));
  for (const day of more) days.set(day.day, day);
  return [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
};

/** The line of a day whose entries were read after its contents. */
function lineOf(day: string, entries: readonly StandingEntryDto[], known: StandingDayDto | undefined): StandingDayDto {
  const kinds: Record<string, number> = {};
  for (const entry of entries) kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;
  return { ...known, day, from: entries[0]!.at, to: entries.at(-1)!.at, kinds };
}

const DRAFTS = "polyth.standing.drafts.v1";
const drafts = (): Record<string, unknown> => {
  try { return Object(JSON.parse(localStorage.getItem(DRAFTS) ?? "{}")) as Record<string, unknown>; } catch { return {}; }
};
const keptDraft = (name: string | undefined): string => {
  const kept = name === undefined ? "" : drafts()[name];
  return typeof kept === "string" ? kept : "";
};
const keepDraft = (name: string | undefined, text: string): void => {
  if (name === undefined) return;
  const { [name]: _, ...rest } = drafts();
  // A private window keeps the field only.
  try { localStorage.setItem(DRAFTS, JSON.stringify(text.trim() ? { ...rest, [name]: text } : rest)); } catch { /* as above */ }
};

const keptNotes = (name: string | undefined): ReadonlyMap<string, MatterNote> => {
  try { return new Map(Object.entries(Object(JSON.parse(keptDraft(name) || "{}")) as Record<string, MatterNote>)); } catch { return new Map(); }
};

export function createStandingStream(source: StandingSource, options: StandingStreamOptions = {}): StandingStream {
  const clock = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const idle = options.idle ?? (() => new Promise<void>((done) => { setTimeout(done, 60); }));
  const listeners = new Set<() => void>();
  const deliveries = new Map<string, (id: string) => Promise<unknown>>();
  const notesName = options.keep === undefined ? undefined : `${options.keep}#matters`;
  let state: StandingStreamState = source.matters ? { ...EMPTY, matters: [], notes: keptNotes(notesName) } : EMPTY;
  /** Those that ended long ago and stand on a day that was opened: the list leaves them out. */
  const old = new Map<string, StandingMatterDto>();
  const askedFor = new Set<string>();
  /** Grows with every change made here: a list read before it is not the last word. */
  let mattersMade = 0;
  /** The server's clock against this one, so that words sent now stand after the last answer. */
  let ahead = 0;
  let seenAt = 0;
  /** How far this stream has told the owner. */
  let toldAt = 0;
  let refreshing: Promise<void> | null = null;
  let again = false;
  let backwards: Promise<void> | null = null;

  const set = (patch: Partial<StandingStreamState>): void => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };
  const now = (): number => clock() + ahead;

  /** Entries of these days, and the words that are now among them. */
  const take = (pages: ReadonlyArray<{ day: string; entries: readonly StandingEntryDto[] }>, base = state): Partial<StandingStreamState> => {
    let entries = base.entries;
    let days = base.days;
    const landed = new Set<string>();
    for (const page of pages) {
      const next = keepSame(base.entries.get(page.day), page.entries);
      for (const entry of next) if (entry.clientId) landed.add(entry.clientId);
      if (next === base.entries.get(page.day)) continue;
      entries = new Map(entries).set(page.day, next);
      if (next.length) days = withDays(days, [lineOf(page.day, next, days.find((day) => day.day === page.day))]);
    }
    const outgoing = base.outgoing.some((words) => landed.has(words.id)) ? base.outgoing.filter((words) => !landed.has(words.id)) : base.outgoing;
    for (const id of landed) deliveries.delete(id);
    return { entries, days, outgoing };
  };

  /** The matters now, for the same drawing as the entries that stand for them.
   *  Unreadable ones leave what is known. */
  const readMatters = async (): Promise<() => Partial<StandingStreamState>> => {
    const made = mattersMade;
    const matters = await source.matters?.list().catch(() => null);
    return () => {
      if (!matters || made !== mattersMade) return {};
      const listed = new Set(matters.map(({ id }) => id));
      const more = [...old.values()].filter(({ id }) => !listed.has(id));
      return { matters: keepSame(state.matters, more.length ? [...more, ...matters].sort((a, b) => a.at - b.at) : matters) };
    };
  };

  /** What stands on the days that were read and is not among the matters known here. */
  const readOld = async (): Promise<void> => {
    if (!source.matters || !state.matters) return;
    const known = new Set(state.matters.map(({ id }) => id));
    const missing = new Set<string>();
    for (const entries of state.entries.values()) {
      for (const { kind, data } of entries) {
        if (kind === "matter" && typeof data?.matter === "string" && !known.has(data.matter) && !askedFor.has(data.matter)) missing.add(data.matter);
      }
    }
    const ids = [...missing].slice(0, 100);
    if (!ids.length) return;
    for (const id of ids) askedFor.add(id);
    const found = await source.matters.list(ids).catch(() => { for (const id of ids) askedFor.delete(id); return []; });
    for (const matter of found) old.set(matter.id, matter);
    if (found.length) set({ matters: [...found.filter(({ id }) => !state.matters!.some((one) => one.id === id)), ...state.matters].sort((a, b) => a.at - b.at) });
  };

  const putMatter = (matter: StandingMatterDto): void => {
    mattersMade += 1;
    if (old.has(matter.id)) old.set(matter.id, matter);
    const known = state.matters ?? [];
    set({ matters: known.some(({ id }) => id === matter.id) ? known.map((one) => (one.id === matter.id ? matter : one)) : [...known, matter] });
  };

  const changeMatter = async (id: string, changed: (matter: StandingMatterDto) => StandingMatterDto, keep: (id: string) => Promise<StandingMatterDto>): Promise<void> => {
    const before = state.matters?.find((matter) => matter.id === id);
    if (!before) return;
    putMatter(changed(before));
    try {
      putMatter(await keep(id));
    } catch (error) {
      putMatter(before);
      throw error;
    }
  };

  const read = async (days: readonly string[]): Promise<void> => {
    const missing = days.filter((day) => !state.entries.has(day));
    if (missing.length) set(take(await source.days(missing)));
    void readOld();
  };

  const load = async (): Promise<void> => {
    let page: StandingContentsDto;
    let matters: Awaited<ReturnType<typeof readMatters>>;
    const asked = clock();
    try {
      [page, matters] = await Promise.all([source.contents(), readMatters()]);
    } catch (error) {
      if (state.phase !== "ready") set({ phase: "failed" });
      throw error;
    }
    // It was read about half way between asking and hearing.
    ahead = page.now - (asked + clock()) / 2;
    const first = state.phase !== "ready";
    // A new day begins under the reader: the one that ended stays open.
    const opened = first ? (page.open ?? []).map((day) => day.day) : page.today !== state.today ? [state.today, page.today] : [];
    const base: StandingStreamState = {
      ...state,
      phase: "ready",
      timeZone: page.timeZone,
      today: page.today,
      days: withDays(state.days, page.days),
      facts: { ...state.facts, ...page.spans },
      before: first ? page.before : state.before,
      open: opened.length ? new Set([...state.open, ...opened.map((day) => `day:${day}`)]) : state.open,
      unread: first && page.seenAt ? { after: page.seenAt, until: page.now } : state.unread,
    };
    seenAt = Math.max(seenAt, page.seenAt ?? 0);
    set({ ...base, ...take(page.open ?? [], base), ...matters() });
    void readOld();
  };

  const refresh = (day?: string): Promise<void> => {
    if (day && day !== state.today) return state.entries.has(day) ? source.days([day]).then((pages) => set(take(pages))) : Promise.resolve();
    if (refreshing) { again = true; return refreshing; }
    refreshing = (async () => {
      do {
        again = false;
        if (state.phase !== "ready" || dayOf(now(), state.timeZone) !== state.today) await load();
        else {
          const [pages, matters] = await Promise.all([source.days([state.today]), readMatters()]);
          set({ ...take(pages), ...matters() });
        }
      } while (again);
    })().finally(() => { refreshing = null; });
    return refreshing;
  };

  const readBack = async (until?: string): Promise<void> => {
    for (let page = 0; page < BACK_PAGES && state.before !== null; page += 1) {
      if (until && `${state.before}-01` <= until) return;
      backwards ??= (async () => {
        const older = await source.contents(state.before!);
        set({ days: withDays(state.days, older.days), facts: { ...older.spans, ...state.facts }, before: older.before });
      })().finally(() => { backwards = null; });
      await backwards;
      if (!until) await idle();
    }
  };

  /** A part that holds one part only opens straight through to it. */
  const through = (span: StandingSpan): StandingSpan[] => {
    const parts = unfold(span);
    return parts.length === 1 ? [span, ...through(parts[0]!)] : [span];
  };

  const mark = (key: string, where: "opening" | "failed", on: boolean): ReadonlySet<string> => {
    const next = new Set(state[where]);
    if (on) next.add(key); else next.delete(key);
    return next;
  };

  const deliver = async (id: string): Promise<boolean> => {
    const send = deliveries.get(id);
    if (!send) return false;
    const move = (to: OutgoingWords["state"]): void => {
      set({ outgoing: state.outgoing.map((words) => (words.id === id ? { ...words, state: to } : words)) });
    };
    move("sending");
    try {
      const result = await send(id) as { queued?: unknown } | null | undefined;
      move(result?.queued === true ? "queued" : "sent");
    } catch {
      move("failed");
      return false;
    }
    await refresh().catch(() => undefined);
    return true;
  };

  let draft = keptDraft(options.keep);
  return {
    place: null,
    get draft() { return draft; },
    set draft(text) {
      if (text === draft) return;
      draft = text;
      keepDraft(options.keep, text);
    },
    files: [],
    search: (query, signal) => source.search(query, signal),
    async startMatter(text, from) {
      if (!source.matters) throw new Error("this conversation has no matters");
      const matter = await source.matters.start(text, from);
      putMatter(matter);
      // Its line stands in today; what could not be read now comes with the next reading.
      await refresh().catch(() => undefined);
      return matter;
    },
    closeMatter: (id) => changeMatter(id, (matter) => ({ ...matter, closedAt: now() }), (one) => source.matters!.close(one)),
    reopenMatter: (id) => changeMatter(id, ({ closedAt: _, ...matter }) => matter, (one) => source.matters!.reopen(one)),
    ...(source.matters?.mute ? { muteMatter: (id: string, muted: boolean) => changeMatter(id, ({ muted: _, ...matter }) => (muted ? { ...matter, muted } : matter), (one) => source.matters!.mute!(one, muted)) } : {}),
    matterPage: (id) => source.matters!.page(id),
    editMatter: (id, version) => source.matters!.edit(id, version),
    chooseInMatter: (id, result, option, words) => source.matters!.choose(id, result, option, words),
    note(id, change) {
      const before = state.notes.get(id);
      const { words, edit } = { ...before, ...change };
      if (words === before?.words && edit === before?.edit) return;
      const notes = new Map(state.notes);
      if (words || edit) notes.set(id, { ...(words ? { words } : {}), ...(edit ? { edit } : {}) }); else notes.delete(id);
      set({ notes });
      keepDraft(notesName, notes.size ? JSON.stringify(Object.fromEntries(notes)) : "");
    },
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    now,
    load,
    async enter() {
      if (state.phase !== "ready") return load();
      const after = seenAt;
      if (after) set({ unread: { after, until: Infinity } });
      try {
        await refresh();
      } finally {
        // Whatever comes from now on comes before their eyes.
        if (state.unread?.until === Infinity) set({ unread: { after, until: now() } });
      }
    },
    refresh,
    readBack,
    async toggle(span) {
      const { key } = span;
      if (state.open.has(key)) {
        const open = new Set(state.open);
        open.delete(key);
        set({ open });
        return;
      }
      if (state.opening.has(key)) return;
      const parts = through(span);
      const days = parts.filter((part) => part.unit === "day").map((part) => part.start);
      if (days.some((day) => !state.entries.has(day))) {
        set({ opening: mark(key, "opening", true), failed: mark(key, "failed", false) });
        try {
          await read(days);
        } catch {
          set({ opening: mark(key, "opening", false), failed: mark(key, "failed", true) });
          return;
        }
      }
      set({ opening: mark(key, "opening", false), open: new Set([...state.open, ...parts.map((part) => part.key)]) });
    },
    async reveal(day, part) {
      await readBack(day);
      const whole = pathToDay(telescope(state.days, state.today), day);
      const path = part ? whole.slice(0, whole.indexOf(part) + 1) : whole;
      if (!path.length) return false;
      if (path.length === whole.length) await read([day]);
      if (path.some((key) => !state.open.has(key))) set({ open: new Set([...state.open, ...path]) });
      return true;
    },
    refold(open) {
      set({ open });
    },
    say({ text, attachments }, send) {
      const id = newId();
      deliveries.set(id, send);
      // Answering is having read.
      set({ unread: null, outgoing: [...state.outgoing, { id, at: now(), text, state: "sending", ...(attachments?.length ? { attachments } : {}) }] });
      return deliver(id);
    },
    retry: deliver,
    drop(id) {
      deliveries.delete(id);
      set({ outgoing: state.outgoing.filter((words) => words.id !== id) });
    },
    // Told once by each stream even when the owner's mark is there already:
    // marks that follow it (the chats behind the page) may have stayed behind.
    seen(at) {
      if (at <= toldAt) return;
      toldAt = at;
      seenAt = Math.max(seenAt, at);
      void source.seen(seenAt).catch(() => { toldAt = 0; });
    },
  };
}
