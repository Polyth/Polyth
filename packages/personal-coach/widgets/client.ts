import type { CoachApi, CoachCommitmentDto, CoachHomeDto } from "./api.ts";
import type { CoachJourneyApi, CoachSessionOptions, CoachSessionReply, CoachSetupPreferences } from "./journeyApi.ts";
import { t } from "./strings.ts";

export interface CoachClientSnapshot {
  status: "idle" | "loading" | "ready" | "error";
  home?: CoachHomeDto;
  error?: string;
  busy: ReadonlySet<string>;
  talkStage?: "starting" | "opening";
  sessionId?: string;
  /** The coach conversation sheet is open on this session. */
  sheet?: { sessionId: string };
}

export interface MoveResult { ok: boolean; reminderCleared: boolean }

export interface CoachClient {
  getSnapshot(): CoachClientSnapshot;
  subscribe(listener: () => void): () => void;
  ensureLoaded(): Promise<void>;
  refresh(): Promise<void>;
  complete(id: string): Promise<void>;
  skip(id: string, reason?: string): Promise<void>;
  checkIn(energy: number, focus: number, note?: string): Promise<void>;
  /** One-tap mood (1 low … 4 great); the check-in joins the shared projection. */
  mood(mood: 1 | 2 | 3 | 4): Promise<void>;
  /** Open (or continue) the one Coach conversation, optionally with context. */
  talk(context?: string): Promise<void>;
  /** Say something in the one coach thread and present it (the sheet, else the host chat). `false` = nothing was sent. */
  sendToThread(text: string, timeZone?: string, clientId?: string): Promise<boolean>;
  /** Open the coach thread without sending anything. */
  openThread(): Promise<boolean>;
  /** The View's send: deliver into the thread (hidden state attached); rejects when not confirmed. */
  sendThread(text: string, clientId: string): Promise<void>;
  closeSheet(): void;
  /** Records the live coach thread, so opening that chat (the whisper) shows the sheet. */
  noteThread(sessionId: string): void;
  /** A mounted sheet announces itself; without one the thread opens as a host chat. */
  registerSheet(): () => void;
  start(text: string, timeZone: string): Promise<boolean>;
  finishSetup(input: CoachSetupPreferences): Promise<boolean>;
  reschedule(id: string, plannedFor: number, dueAt?: number | null): Promise<boolean>;
  /** Tick a task: it leaves the open lists at once and the count follows. `false` = refused, rolled back. */
  tick(id: string, options?: { variant?: "easy" }): Promise<boolean>;
  /** Undo of a tick; `reminderAt` sets the task's previous reminder again. */
  untick(id: string, reminderAt?: string | null): Promise<boolean>;
  tickRoutine(id: string, options?: { variant?: "easy" }): Promise<boolean>;
  untickRoutine(id: string): Promise<boolean>;
  edit(id: string, patch: { title?: string; dueAt?: number | null; plannedFor?: number }): Promise<MoveResult>;
  setReminder(id: string, at: string | null): Promise<boolean>;
  /** Say something in today's conversation and open it. `false` = nothing was sent. */
  sendToDay(text: string, timeZone?: string, clientId?: string): Promise<boolean>;
  /** Move a task (day, and time when it has one); `reminderCleared` says the notice had to go. */
  move(id: string, target: { plannedFor: number; dueAt?: number | null }): Promise<MoveResult>;
  /** Open today's conversation without sending anything. */
  openToday(): Promise<boolean>;
  /** Open one of the Coach's chats. */
  openChat(sessionId: string): Promise<void>;
  resolveRoutine(id: string, action: "done" | "skip" | "reopen", reason?: string): Promise<boolean>;
  dispose(): void;
}

type CommitmentBucket = "today" | "overdue" | "upcoming";
const BUCKETS: readonly CommitmentBucket[] = ["today", "overdue", "upcoming"];

/** The three semantic lists as flat arrays, so one optimistic path serves all
 *  of them instead of Today having rollback and the other two silently not. */
function bucketList(home: CoachHomeDto, bucket: CommitmentBucket): CoachCommitmentDto[] {
  if (bucket === "today") return home.today.actions;
  if (bucket === "overdue") return home.attention.overdue;
  return [...(home.upcoming.next ? [home.upcoming.next] : []), ...home.upcoming.items];
}

function withBucket(
  home: CoachHomeDto,
  bucket: CommitmentBucket,
  items: CoachCommitmentDto[],
  totalDelta: number,
): CoachHomeDto {
  if (bucket === "today") {
    // Focus is always today's first action. Completing the focus promotes the
    // next one; emptying the day shows the honest empty state rather than
    // reaching into upcoming work for something to display.
    const today = { ...home.today, actions: items, total: Math.max(items.length, home.today.total + totalDelta) };
    if (items[0]) today.focus = items[0];
    else delete today.focus;
    return { ...home, today };
  }
  if (bucket === "overdue") {
    return {
      ...home,
      attention: {
        ...home.attention,
        overdue: items,
        overdueTotal: Math.max(items.length, home.attention.overdueTotal + totalDelta),
      },
    };
  }
  const [next, ...rest] = items;
  const upcoming = {
    ...home.upcoming,
    items: rest,
    total: Math.max(items.length, home.upcoming.total + totalDelta),
  };
  if (next) upcoming.next = next;
  else delete upcoming.next;
  return { ...home, upcoming };
}

export interface CommitmentSlot {
  bucket: CommitmentBucket;
  index: number;
  item: CoachCommitmentDto;
}

function locate(home: CoachHomeDto, id: string): CommitmentSlot | undefined {
  for (const bucket of BUCKETS) {
    const items = bucketList(home, bucket);
    const index = items.findIndex((item) => item.id === id);
    if (index >= 0) return { bucket, index, item: items[index]! };
  }
  return undefined;
}

function removeCommitment(home: CoachHomeDto, slot: CommitmentSlot): CoachHomeDto {
  const items = bucketList(home, slot.bucket).filter((item) => item.id !== slot.item.id);
  return withBucket(home, slot.bucket, items, -1);
}

function restoreCommitment(home: CoachHomeDto, slot: CommitmentSlot): CoachHomeDto {
  const items = bucketList(home, slot.bucket);
  if (items.some((item) => item.id === slot.item.id)) return home;
  const next = [...items];
  next.splice(Math.min(slot.index, next.length), 0, slot.item);
  return withBucket(home, slot.bucket, next, 1);
}

const todayCount = (home: CoachHomeDto): { done: number; total: number } => home.today.count
  ?? { done: home.today.done?.length ?? 0, total: (home.today.done?.length ?? 0) + home.today.actions.length };

/** A tick, shown at once: the task leaves its open list, joins today's done and the count follows. */
export function tickHome(home: CoachHomeDto, slot: CommitmentSlot, now: number): CoachHomeDto {
  const next = removeCommitment(home, slot);
  const count = todayCount(home);
  const doneItem: CoachCommitmentDto = { ...slot.item, status: "done", completedAt: now };
  return {
    ...next,
    today: {
      ...next.today,
      done: [doneItem, ...(next.today.done ?? []).filter((item) => item.id !== slot.item.id)],
      count: { done: count.done + 1, total: count.total + (slot.bucket === "today" ? 0 : 1) },
    },
  };
}

/** The inverse of `tickHome`: the task returns to where it was and the count steps back. */
export function untickHome(home: CoachHomeDto, slot: CommitmentSlot): CoachHomeDto {
  const count = todayCount(home);
  const without: CoachHomeDto = {
    ...home,
    today: { ...home.today, done: (home.today.done ?? []).filter((item) => item.id !== slot.item.id) },
  };
  const restored = restoreCommitment(without, slot);
  return {
    ...restored,
    today: {
      ...restored.today,
      count: { done: Math.max(0, count.done - 1), total: Math.max(0, count.total - (slot.bucket === "today" ? 0 : 1)) },
    },
  };
}

function setRoutineStatus(home: CoachHomeDto, id: string, status: "done" | undefined): CoachHomeDto {
  const count = todayCount(home);
  const was = home.today.routines.find((due) => due.routine.id === id)?.status;
  if (was === status) return home;
  const routines = home.today.routines.map((due) => {
    if (due.routine.id !== id) return due;
    const { status: _drop, ...rest } = due;
    return status ? { ...rest, status } : rest;
  });
  const delta = (status === "done" ? 1 : 0) - (was === "done" ? 1 : 0);
  return { ...home, today: { ...home.today, routines, count: { done: Math.max(0, count.done + delta), total: count.total } } };
}

export function createCoachClient(input: {
  api: CoachApi & Partial<CoachJourneyApi>;
  openSession(sessionId: string): Promise<void>;
  friendlyError(action: string, cause: unknown): string;
  navigationToken?(): unknown;
}): CoachClient {
  const listeners = new Set<() => void>();
  let snapshot: CoachClientSnapshot = { status: "idle", busy: new Set() };
  let load: Promise<void> | null = null;
  let sheetHosts = 0;
  const threads = new Set<string>();
  let disposed = false;
  const publish = (next: CoachClientSnapshot): void => {
    if (disposed) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const setBusy = (key: string, value: boolean): void => {
    const busy = new Set(snapshot.busy);
    if (value) busy.add(key); else busy.delete(key);
    publish({ ...snapshot, busy });
  };
  const fail = (action: string, cause: unknown): void => publish({
    ...snapshot, status: snapshot.home ? "ready" : "error",
    error: input.friendlyError(action, cause),
  });
  const refresh = async (): Promise<void> => {
    if (disposed) return;
    if (load) return load;
    if (!snapshot.home) publish({ ...snapshot, status: "loading", error: undefined });
    load = input.api.home()
      .then((home) => publish({ ...snapshot, status: "ready", home, error: undefined }))
      .catch((cause) => fail(t("coach.error.loadHome"), cause))
      .finally(() => { load = null; });
    return load;
  };
  // A GET started before a mutation cannot satisfy that mutation's refresh.
  const reconcile = async () => { if (load) await load; await refresh(); };

  const ticks = new Map<string, CommitmentSlot>();
  const inflight = new Map<string, Promise<unknown>>();
  const locateDone = (home: CoachHomeDto, id: string): CommitmentSlot | undefined => {
    const item = home.today.done?.find((entry) => entry.id === id);
    return item ? { bucket: "today", index: 0, item: { ...item, status: "open" } } : undefined;
  };
  /** A call whose failure is the caller's to report (it returns `false`, no banner). */
  const plain = async (key: string, run: () => Promise<unknown>): Promise<boolean> => {
    if (disposed || snapshot.busy.has(key)) return false;
    setBusy(key, true);
    try { await run(); await reconcile(); return true; }
    catch { return false; }
    finally { setBusy(key, false); }
  };
  const changed = async (key: string, run: () => Promise<CoachCommitmentDto>): Promise<MoveResult> => {
    if (disposed || snapshot.busy.has(key)) return { ok: false, reminderCleared: false };
    setBusy(key, true);
    try {
      const result = await run();
      await reconcile();
      return { ok: true, reminderCleared: result.reminderCleared === true };
    } catch { return { ok: false, reminderCleared: false }; }
    finally { setBusy(key, false); }
  };
  const routineStep = async (id: string, action: "done" | "reopen", reason?: string): Promise<boolean> => {
    const key = `routine:${id}`;
    const before = snapshot.home;
    if (!before || disposed || snapshot.busy.has(key)) return false;
    publish({ ...snapshot, home: setRoutineStatus(before, id, action === "done" ? "done" : undefined), error: undefined });
    setBusy(key, true);
    try { await input.api.resolveRoutineDay(id, action, reason); await reconcile(); return true; }
    catch {
      const current = snapshot.home;
      if (current) publish({ ...snapshot, home: setRoutineStatus(current, id, action === "done" ? undefined : "done") });
      return false;
    } finally { setBusy(key, false); }
  };

  const mutateCommitment = async (id: string, run: () => Promise<unknown>, action: string) => {
    const before = snapshot.home;
    if (!before || disposed || snapshot.busy.has(`commitment:${id}`)) return;
    // The row may have been rendered from Today, from overdue attention, or
    // from Next up. Optimism and rollback follow wherever it actually lives.
    const slot = locate(before, id);
    if (slot) publish({ ...snapshot, home: removeCommitment(before, slot), error: undefined });
    setBusy(`commitment:${id}`, true);
    try { await run(); await reconcile(); }
    catch (cause) {
      // Roll back only this row, not a newer check-in or another mutation.
      const current = snapshot.home;
      if (current && slot) publish({ ...snapshot, home: restoreCommitment(current, slot) });
      fail(action, cause);
    } finally { setBusy(`commitment:${id}`, false); }
  };

  const launch = async (options: CoachSessionOptions, title?: string): Promise<boolean> => {
    if (disposed || snapshot.busy.has("talk")) return false;
    const navigation = input.navigationToken?.();
    publish({ ...snapshot, error: undefined, talkStage: "starting" });
    setBusy("talk", true);
    try {
      const result: CoachSessionReply = await input.api.createSession(title, options);
      if (disposed) return false;
      publish({ ...snapshot, sessionId: result.sessionId, talkStage: "opening" });
      // A slow provider must not drag the user away from a newer navigation.
      if (!result.startError && (!input.navigationToken || input.navigationToken() === navigation)) {
        if (options.thread) threads.add(result.sessionId);
        if (options.thread && sheetHosts > 0) publish({ ...snapshot, sheet: { sessionId: result.sessionId } });
        else await input.openSession(result.sessionId);
      }
      await reconcile();
      if (result.startError) {
        fail(t("coach.error.startCoach"), new Error(result.startError));
        return false;
      }
      return true;
    } catch (cause) {
      fail(t("coach.error.openCoachChat"), cause);
      return false;
    } finally {
      publish({ ...snapshot, talkStage: undefined });
      setBusy("talk", false);
    }
  };

  const client: CoachClient = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async ensureLoaded() { if (!snapshot.home) await refresh(); },
    refresh,
    complete: (id) => mutateCommitment(id, () => input.api.completeCommitment(id), t("coach.error.completeCommitment")),
    skip: (id, reason) => mutateCommitment(id, () => input.api.skipCommitment(id, reason), t("coach.error.skipCommitment")),
    async checkIn(energy, focus, note) {
      if (disposed || snapshot.busy.has("checkin")) return;
      setBusy("checkin", true);
      try {
        const checkIn = await input.api.recordCheckIn({ energy, focus, ...(note ? { note } : {}) });
        if (snapshot.home) publish({ ...snapshot, home: { ...snapshot.home, checkIn }, error: undefined });
      } catch (cause) { fail(t("coach.error.saveCheckIn"), cause); }
      finally { setBusy("checkin", false); }
    },
    async mood(mood) {
      if (disposed || snapshot.busy.has("checkin")) return;
      setBusy("checkin", true);
      try {
        const checkIn = await input.api.recordMood(mood);
        if (snapshot.home) publish({ ...snapshot, home: { ...snapshot.home, checkIn }, error: undefined });
      } catch (cause) { fail(t("coach.error.saveCheckIn"), cause); }
      finally { setBusy("checkin", false); }
    },
    // One resumable Coach conversation. Context travels as the message the user
    // is effectively sending, never as a second competing session.
    async talk(context) {
      // Setup still runs its own flow; once the plan is made every ask joins the one thread.
      if (!snapshot.home) await client.ensureLoaded().catch(() => undefined);
      if (snapshot.home?.profile.onboardingState === "complete") {
        await launch({ thread: true, ...(context ? { text: context } : {}) });
        return;
      }
      await launch({ resume: true, ...(context ? { text: context } : {}) });
    },
    sendToThread: (text, timeZone, clientId) => launch({ thread: true, text, ...(timeZone ? { timeZone } : {}), ...(clientId ? { clientId } : {}) }),
    openThread: () => launch({ thread: true }),
    async sendThread(text, clientId) {
      const result = await input.api.createSession(undefined, { thread: true, text, clientId });
      if (result.startError) throw new Error(result.startError);
      threads.add(result.sessionId);
      // The thread may have been replaced (deleted or archived): follow it.
      if (!disposed && snapshot.sheet && snapshot.sheet.sessionId !== result.sessionId) publish({ ...snapshot, sheet: { sessionId: result.sessionId } });
    },
    noteThread(sessionId) { threads.add(sessionId); },
    closeSheet() { if (snapshot.sheet) publish({ ...snapshot, sheet: undefined }); },
    registerSheet() {
      sheetHosts += 1;
      let released = false;
      return () => { if (!released) { released = true; sheetHosts -= 1; } };
    },
    start: (text, timeZone) => launch({ resume: true, text, timeZone }),
    async finishSetup(preferences) {
      if (disposed || snapshot.busy.has("setup")) return false;
      setBusy("setup", true);
      try {
        if (!input.api.finishSetup) throw new Error(t("coach.client.outdatedSetup"));
        const profile = await input.api.finishSetup(preferences);
        if (snapshot.home) publish({ ...snapshot, home: { ...snapshot.home, profile }, error: undefined });
        await reconcile();
        return true;
      } catch (cause) { fail(t("coach.error.finishSetup"), cause); return false; }
      finally { setBusy("setup", false); }
    },
    async reschedule(id, plannedFor, dueAt) {
      const key = `commitment:${id}`;
      if (disposed || snapshot.busy.has(key)) return false;
      setBusy(key, true);
      try {
        if (!input.api.rescheduleCommitment) throw new Error(t("coach.client.rescheduleUnavailable"));
        await input.api.rescheduleCommitment(id, plannedFor, dueAt);
        await reconcile();
        return true;
      } catch (cause) { fail(t("coach.error.moveCommitment"), cause); return false; }
      finally { setBusy(key, false); }
    },
    async tick(id, options) {
      const before = snapshot.home;
      const key = `commitment:${id}`;
      if (!before || disposed || snapshot.busy.has(key)) return false;
      const slot = locate(before, id);
      if (!slot) return false;
      publish({ ...snapshot, home: tickHome(before, slot, Date.now()), error: undefined });
      ticks.set(id, slot);
      setBusy(key, true);
      const run = (async () => {
        try { await input.api.completeCommitment(id, options); await reconcile(); return true; }
        catch {
          // Roll back only this row, not a newer check-in or another mutation.
          const current = snapshot.home;
          if (current) publish({ ...snapshot, home: untickHome(current, slot) });
          ticks.delete(id);
          return false;
        } finally { setBusy(key, false); }
      })();
      inflight.set(key, run);
      try { return await run; } finally { if (inflight.get(key) === run) inflight.delete(key); }
    },
    async untick(id, reminderAt) {
      const key = `commitment:${id}`;
      if (disposed) return false;
      await inflight.get(key);
      const before = snapshot.home;
      const slot = ticks.get(id) ?? (before ? locateDone(before, id) : undefined);
      if (!before || !slot || !input.api.reopenCommitment) return false;
      publish({ ...snapshot, home: untickHome(before, slot), error: undefined });
      setBusy(key, true);
      const run = (async () => {
        try { await input.api.reopenCommitment!(id, reminderAt ?? null); ticks.delete(id); await reconcile(); return true; }
        catch {
          const current = snapshot.home;
          if (current) publish({ ...snapshot, home: tickHome(current, slot, Date.now()) });
          return false;
        } finally { setBusy(key, false); }
      })();
      inflight.set(key, run);
      try { return await run; } finally { if (inflight.get(key) === run) inflight.delete(key); }
    },
    async tickRoutine(id, options) { return routineStep(id, "done", options?.variant); },
    async untickRoutine(id) { return routineStep(id, "reopen"); },
    async edit(id, patch) {
      return changed(`commitment:${id}`, async () => {
        if (!input.api.editCommitment) throw new Error(t("coach.client.rescheduleUnavailable"));
        return input.api.editCommitment(id, patch);
      });
    },
    async move(id, target) {
      return changed(`commitment:${id}`, async () => {
        if (!input.api.rescheduleCommitment) throw new Error(t("coach.client.rescheduleUnavailable"));
        return input.api.rescheduleCommitment(id, target.plannedFor, target.dueAt);
      });
    },
    async setReminder(id, at) {
      return plain(`commitment:${id}`, async () => {
        if (!input.api.setReminder) throw new Error(t("coach.client.rescheduleUnavailable"));
        await input.api.setReminder(id, at);
      });
    },
    sendToDay: (text, timeZone, clientId) => launch({ day: true, text, ...(timeZone ? { timeZone } : {}), ...(clientId ? { clientId } : {}) }),
    openToday: () => launch({ day: true }),
    openChat: async (sessionId) => {
      if (sheetHosts > 0 && threads.has(sessionId) && !disposed) { publish({ ...snapshot, sheet: { sessionId } }); return; }
      await input.openSession(sessionId);
    },
    async resolveRoutine(id, action, reason) {
      const key = `routine:${id}`;
      if (disposed || snapshot.busy.has(key)) return false;
      setBusy(key, true);
      try {
        await input.api.resolveRoutineDay(id, action, reason);
        await reconcile();
        return true;
      } catch (cause) { fail(t("coach.error.resolveRoutine"), cause); return false; }
      finally { setBusy(key, false); }
    },
    dispose() { disposed = true; listeners.clear(); },
  };
  return client;
}
