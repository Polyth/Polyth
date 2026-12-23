/**
 * The coach's book: everything it did and learned, as entries of one endless
 * conversation. The standing-chat package owns the stream, days, search and
 * routes; this file maps the coach's own store records and day facts onto it.
 */
import { isMatterPurpose } from "@polyth/contracts/standing";
import { delegatedChildRunning, type JsonObject, type RouteHandler, type RouteRequest, type SessionProjection, type SessionService, type SpaceContext } from "@polyth/contracts";
import { standingRoutes, type StandingBook, type StandingMatters, type StandingRecord } from "@polyth/standing-chat/server";
import { daysBetween, monthOf, shiftDay, startOfDay, weekOf } from "@polyth/standing-chat";
import type {
  CoachAboutFact, CoachGoal, CoachLine, CoachMeasureEntry, CoachOutreach, CoachPracticeResult, CoachProposal, CoachStore, CoachWeekRecord,
} from "./index.ts";
import { isAboutGuardTopic } from "./about.ts";
import { isCoachTimeZone, localDateAt } from "./home.ts";
import { outreachContent, startIntent } from "./outreachNotice.ts";
import { questionOf, weekIntent } from "./moments.ts";
import { offerFor, resultItem } from "./results.ts";
import { milestonesOf } from "./facts.ts";
import { resolveCoachLocale } from "./outreachCopy.ts";
import { liveThreadSession, threadKey } from "./thread.ts";
import { planStarted } from "./lines.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { PersonalCoachService } from "./service.ts";

const FACT_GROUP_MS = 90_000;
const SERIES_MAX = 60;
const DAY_MS = 86_400_000;
const joinWords = (...parts: Array<string | undefined>): string => parts.filter((part): part is string => Boolean(part && part.trim())).join(" ");

const dateKeyOf = (at: number, timeZone: string): string => localDateAt(at, timeZone).key;

function isoWeekKeyOfMonday(monday: string): string {
  const thursday = shiftDay(monday, 3);
  const year = Number(thursday.slice(0, 4));
  const ordinal = (d: string): number => Math.trunc(Date.parse(`${d}T00:00:00Z`) / DAY_MS);
  const jan1 = ordinal(`${year}-01-01`);
  const week = Math.floor((ordinal(thursday) - jan1) / 7) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

const numberFormatters = new Map<string, Intl.NumberFormat>();
function measureText(value: number, unit: string | undefined, locale: string): string {
  let formatter = numberFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
    numberFormatters.set(locale, formatter);
  }
  return `${formatter.format(value)}${unit ? ` ${unit}` : ""}`;
}

interface GoalMeasureInfo { goal: CoachGoal; entries: CoachMeasureEntry[]; direction: number; best: (a: number, b: number) => boolean }

function goalMeasures(store: CoachStore, to: number): Map<string, GoalMeasureInfo> {
  const goals = store.listGoals();
  const entries = store.listMeasureEntriesBetween(0, to);
  const byGoal = new Map<string, CoachMeasureEntry[]>();
  for (const entry of entries) {
    const list = byGoal.get(entry.goalId) ?? [];
    list.push(entry);
    byGoal.set(entry.goalId, list);
  }
  const map = new Map<string, GoalMeasureInfo>();
  for (const goal of goals) {
    const measure = goal.measure;
    const direction = measure ? Math.sign(measure.target - measure.baseline) : 0;
    map.set(goal.id, {
      goal,
      entries: byGoal.get(goal.id) ?? [],
      direction,
      best: (a, b) => direction > 0 ? a > b : direction < 0 ? a < b : a > b,
    });
  }
  return map;
}

function measureRecord(
  store: CoachStore, timeZone: string, goal: CoachGoal, info: GoalMeasureInfo, entry: CoachMeasureEntry, index: number,
): StandingRecord {
  const measure = goal.measure;
  const prior = info.entries.slice(0, index);
  const previous = prior.length ? prior[prior.length - 1]!.value : undefined;
  const value = entry.value;
  const best = Boolean(measure) && prior.length >= 3 && prior.every((item) => info.best(value, item.value));
  let turn = false;
  if (index >= 5) {
    const lastDirection = Math.sign(info.entries[index]!.value - info.entries[index - 2]!.value);
    const beforeDirection = Math.sign(info.entries[index - 3]!.value - info.entries[index - 5]!.value);
    turn = lastDirection !== 0 && beforeDirection !== 0 && lastDirection !== beforeDirection;
  }
  const data: JsonObject = {
    goalId: goal.id,
    goal: goal.title,
    label: measure?.label ?? goal.title,
    ...(measure?.unit ? { unit: measure.unit } : {}),
    value,
    ...(previous !== undefined ? { previous } : {}),
    ...(measure ? { baseline: measure.baseline, target: measure.target } : {}),
    best,
    turn,
  };
  // Measured more than once on a day: one chart, at the last of them.
  const day = dateKeyOf(entry.createdAt, timeZone);
  const last = !info.entries.slice(index + 1).some((item) => dateKeyOf(item.createdAt, timeZone) === day);
  if ((best || turn) && measure && last) {
    data.series = info.entries.slice(0, index + 1).slice(-SERIES_MAX)
      .map((item) => [dateKeyOf(item.createdAt, timeZone), item.value]);
  }
  const label = measure?.label ?? goal.title;
  return {
    id: `measure:${entry.id}`,
    kind: "measure",
    at: entry.createdAt,
    text: `${label} ${measureText(value, measure?.unit, resolveCoachLocale(store.locale()))}`,
    words: joinWords(goal.title, label, measure?.unit, measureText(value, measure?.unit, resolveCoachLocale(store.locale()))),
    data,
  };
}

function momentRecord(store: CoachStore, row: CoachOutreach): StandingRecord {
  const locale = store.locale() ?? "en";
  const content = outreachContent(store, row, locale);
  const actions = content.actions.map((action) => {
    let intent: string | undefined;
    if (action.mode === "open") {
      if (row.kind === "weekly" && action.id === "open") intent = weekIntent(row);
      else if (action.id === "start") intent = startIntent(row);
      else intent = action.id;
    }
    return { id: action.id, ...(action.title ? { label: action.title } : {}), ...(intent ? { intent } : {}) };
  });
  const data: JsonObject = {
    outreachId: row.id,
    moment: row.kind,
    ...(content.title ? { title: content.title } : {}),
    body: content.body,
    actions,
    ...(row.action ? { action: row.action } : {}),
    ...(row.actedAt !== undefined ? { actedAt: row.actedAt } : {}),
    ...(row.outcomeMessage ? { outcome: row.outcomeMessage } : {}),
    ...(row.routineId ? { itemId: row.routineId } : {}),
    ...(row.expiresAt !== undefined ? { expiresAt: row.expiresAt } : {}),
  };
  return {
    id: `moment:${row.id}`,
    kind: "moment",
    at: row.sentAt ?? row.dueAt,
    text: content.body || content.title,
    words: joinWords(content.title, content.body, ...actions.map((action) => action.label), row.outcomeMessage),
    data,
  };
}

function practiceRecord(store: CoachStore, record: CoachPracticeResult): StandingRecord {
  const item = resultItem(store, record.kind, record.itemId);
  const title = item?.title ?? "";
  const data: JsonObject = {
    resultId: record.id,
    itemKind: record.kind,
    itemId: record.itemId,
    title,
    outcome: record.outcome,
    ...(record.activeSeconds !== undefined ? { activeSeconds: record.activeSeconds } : {}),
    ...(record.stepsDone !== undefined ? { stepsDone: record.stepsDone } : {}),
    ...(record.stepsTotal !== undefined ? { stepsTotal: record.stepsTotal } : {}),
    ...(record.feel ? { feel: record.feel } : {}),
    ...(record.note ? { note: record.note } : {}),
  };
  let offer: Record<string, unknown> | undefined;
  if (record.offerState === "accepted" && record.adjustment) {
    offer = {
      ...(record.adjustment.stepIndex !== undefined ? { stepIndex: record.adjustment.stepIndex } : {}),
      title: record.adjustment.title, from: record.adjustment.from, to: record.adjustment.to, state: "accepted",
    };
  } else {
    const routine = record.kind === "routine" ? store.getRoutine(record.itemId) : undefined;
    const pending = routine && (record.feel || record.offerState) ? offerFor(store, routine, record) : undefined;
    if (pending) offer = { ...pending, state: record.offerState ?? "pending" };
    else if (record.offerState) offer = { state: record.offerState };
  }
  if (offer) data.offer = offer as unknown as JsonObject;
  return {
    id: `practice:${record.id}`,
    kind: "practice",
    at: record.createdAt,
    text: title || record.note || "",
    words: joinWords(title, record.note, typeof offer?.title === "string" ? offer.title : undefined),
    data,
  };
}

function weekRecord(week: CoachWeekRecord): StandingRecord {
  const payload = week.payload;
  const cards = Array.isArray(payload.cards) ? payload.cards as Array<Record<string, unknown>> : [];
  const daysCard = cards.find((card) => card.id === "days") as { phrase?: string; practiceDays?: number; plannedDays?: number; days?: Array<{ dateKey?: string; state?: string }> } | undefined;
  const focusCard = cards.find((card) => card.id === "focus") as { proposals?: Array<{ summary?: string }> } | undefined;
  const headline = typeof daysCard?.phrase === "string" ? daysCard.phrase : "";
  const next = focusCard?.proposals?.find((item) => typeof item.summary === "string")?.summary;
  const days = (Array.isArray(daysCard?.days) ? daysCard!.days : []).map((item) => ({ day: String(item.dateKey ?? ""), state: String(item.state ?? "") }));
  const data: JsonObject = {
    weekId: week.id,
    weekKey: week.weekKey,
    from: String(payload.from ?? ""),
    to: String(payload.to ?? ""),
    headline,
    ...(next ? { next } : {}),
    days: days as unknown as JsonObject[],
    done: Number(daysCard?.practiceDays ?? 0),
    planned: Number(daysCard?.plannedDays ?? 0),
    ...(week.acceptedAt !== undefined ? { acceptedAt: week.acceptedAt } : {}),
  };
  return {
    id: `week:${week.id}`,
    kind: "week",
    at: week.createdAt,
    text: headline,
    words: joinWords(headline, next),
    data,
  };
}

const titleOf = ({ payload }: CoachProposal): string => (typeof payload.title === "string" && payload.title.trim() ? payload.title.trim()
  : typeof payload.summary === "string" && payload.summary.trim() ? payload.summary.trim()
    : "Coach proposal");
const newest = (list: readonly CoachProposal[]): CoachProposal | undefined =>
  list.reduce<CoachProposal | undefined>((best, one) => (!best || one.createdAt >= best.createdAt ? one : best), undefined);

function proposalRecord(proposal: CoachProposal): StandingRecord {
  const title = titleOf(proposal);
  const note = proposal.reason;
  const data: JsonObject = {
    proposalId: proposal.id,
    type: proposal.type,
    title,
    ...(note ? { note } : {}),
    state: proposal.replacedBy ? "replaced" : proposal.status,
  };
  return {
    id: `proposal:${proposal.id}`,
    kind: "proposal",
    at: proposal.createdAt,
    text: title,
    words: joinWords(title, note),
    data,
  };
}

/** One line said in set words; its ready answers only while it waits. */
function lineRecord(line: CoachLine): StandingRecord {
  const { replies, own } = line.data;
  const open = line.closedAt === undefined;
  return {
    id: `line:${line.id}`, kind: line.side, at: line.createdAt, text: line.text, words: line.text,
    ...(line.side === "you" && line.clientId ? { clientId: line.clientId } : {}),
    ...(line.side === "them" ? { data: { line: line.id, step: line.step, ...(line.clientId?.startsWith("review:") ? { review: true } : {}), ...(open && replies ? { replies } : {}), ...(open && own ? { own: true } : {}) } } : {}),
  };
}

/** Practices of one goal may be written down a moment before it. */
const SAME_PLAN_MS = 10_000;

/** The first plan: one entry of all it is made of, and the suggestions that are not entries of their own because of it. */
function firstPlan(store: CoachStore, making: boolean): { record?: StandingRecord; within: ReadonlySet<string> } {
  const started = planStarted(store);
  const talked = store.lastLine() !== undefined;
  const complete = store.profile().onboardingState === "complete";
  if (!started && complete) return { within: new Set() };
  const all = store.listProposals();
  let chosen: CoachProposal[];
  const within = new Set<string>();
  if (started) {
    chosen = all.filter(({ id }) => started.ids.includes(id));
    for (const one of all) if (one.status === "expired" && one.createdAt <= started.at) within.add(one.id);
  } else {
    const pending = all.filter(({ status }) => status === "pending");
    for (const { id } of pending) within.add(id);
    if (talked) for (const one of all) if (one.status === "expired") within.add(one.id);
    // Nothing is offered before the health question has had its answer.
    if (talked && !store.getIntake()?.health) return { within };
    // Asked to change, the coach proposes it whole again: the newest one counts.
    const goal = newest(pending.filter(({ type }) => type === "goal"));
    const since = goal ? pending.filter(({ type, createdAt }) => type !== "goal" && createdAt >= goal.createdAt - SAME_PLAN_MS) : [];
    const rest = since.some(({ type }) => type === "routine") ? since : pending.filter(({ type }) => type !== "goal");
    const byTitle = new Map(rest.toSorted((a, b) => a.createdAt - b.createdAt).map((one) => [`${one.type}:${titleOf(one).toLowerCase()}`, one]));
    chosen = [...(goal ? [goal] : []), ...byTitle.values()];
  }
  if (!chosen.length) return { within };
  for (const { id } of chosen) within.add(id);
  chosen.sort((a, b) => a.createdAt - b.createdAt);
  const goal = newest(chosen.filter(({ type }) => type === "goal"));
  const number = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
  const practices = chosen.filter(({ type }) => type === "routine").map((one) => ({
    title: titleOf(one), cadence: one.payload.cadence ?? { kind: "daily" },
    ...(number(one.payload.preferredMinuteOfDay) !== undefined ? { minutesOfDay: number(one.payload.preferredMinuteOfDay) } : {}),
    ...(number(one.payload.minutes) !== undefined ? { minutes: number(one.payload.minutes) } : {}),
  }));
  // Whatever else the start would accept is shown too.
  const also = chosen.filter(({ type }) => type !== "routine" && type !== "goal").map(titleOf);
  const data = {
    state: started ? "started" : "waiting",
    ...(goal ? { goal: { title: titleOf(goal), ...(number(goal.payload.targetAt) !== undefined ? { targetAt: number(goal.payload.targetAt) } : {}) } } : {}),
    practices, ...(also.length ? { also } : {}), proposalIds: chosen.map(({ id }) => id), ...(started ? { startedAt: started.at } : making ? { making: true } : {}),
  } as unknown as JsonObject;
  const text = goal ? titleOf(goal) : practices[0]?.title ?? also[0]!;
  return {
    within,
    record: { id: `plan:${chosen[0]!.id}`, kind: "plan", at: chosen.at(-1)!.createdAt, text, words: joinWords(text, ...practices.map(({ title }) => title), ...also), data },
  };
}

/** All records of the store in [from, to), with their search words. `making`: the coach is at work on the first plan. */
export function bookRecords(store: CoachStore, timeZone: string, from: number, to: number, making = false): StandingRecord[] {
  const out: StandingRecord[] = [];
  const inRange = (at: number): boolean => at >= from && at < to;

  for (const row of store.listOutreachBetween(from, to)) {
    // Its question stands in the conversation itself.
    if (questionOf(row)) continue;
    const record = momentRecord(store, row);
    if (inRange(record.at)) out.push(record);
  }
  for (const result of store.listPracticeResultsBetween(from, to)) {
    const record = practiceRecord(store, result);
    if (inRange(record.at)) out.push(record);
  }
  for (const item of store.listCompletedCommitmentsBetween(from, to)) {
    const at = item.completedAt ?? item.updatedAt;
    if (!inRange(at)) continue;
    out.push({
      id: `task:${item.id}`, kind: "task", at, text: item.title, words: item.title,
      data: { itemId: item.id, title: item.title },
    });
  }
  const measures = goalMeasures(store, to);
  for (const info of measures.values()) {
    info.entries.forEach((entry, index) => {
      if (!inRange(entry.createdAt)) return;
      out.push(measureRecord(store, timeZone, info.goal, info, entry, index));
    });
  }
  for (const info of measures.values()) {
    const goal = info.goal;
    if (goal.measure) {
      const hits = milestonesOf(goal.measure, info.entries.map((entry) => ({ at: entry.createdAt, value: entry.value })), timeZone);
      for (const hit of hits) {
        if (hit.reachedAt === null || !inRange(hit.reachedAt)) continue;
        const reached = info.entries.find((entry) => entry.createdAt === hit.reachedAt);
        out.push({
          id: `milestone:${goal.id}:${hit.pct}`, kind: "milestone", at: hit.reachedAt,
          text: reached ? measureText(reached.value, goal.measure.unit, resolveCoachLocale(store.locale())) : goal.title,
          words: joinWords(goal.title, reached ? measureText(reached.value, goal.measure.unit, resolveCoachLocale(store.locale())) : undefined),
          data: { goalId: goal.id, goal: goal.title, pct: hit.pct },
        });
      }
    }
    if (goal.status === "completed" && inRange(goal.updatedAt)) {
      out.push({
        id: `milestone:${goal.id}:done`, kind: "milestone", at: goal.updatedAt, text: goal.title, words: goal.title,
        data: { goalId: goal.id, goal: goal.title },
      });
    }
  }
  for (const week of store.listWeeksBetween(from, to)) {
    const record = weekRecord(week);
    if (inRange(record.at)) out.push(record);
  }
  for (const line of store.listLinesBetween(from, to)) if (line.data.replaced !== true) out.push(lineRecord(line));
  const plan = firstPlan(store, making);
  if (plan.record && inRange(plan.record.at)) out.push(plan.record);
  for (const proposal of store.listProposalsBetween(from, to)) {
    if (plan.within.has(proposal.id)) continue;
    const record = proposalRecord(proposal);
    if (inRange(record.at)) out.push(record);
  }

  // Facts saved within 90 seconds in one chat fold into one record.
  const facts = store.listAboutBetween(Math.max(0, from - FACT_GROUP_MS), to);
  const groups = new Map<string, CoachAboutFact[]>();
  for (const fact of facts) {
    const key = fact.sessionId ? `chat:${fact.sessionId}` : `one:${fact.id}`;
    const list = groups.get(key) ?? [];
    list.push(fact);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    const sorted = [...list].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    let run: CoachAboutFact[] = [];
    const flush = (): void => {
      if (run.length === 0) return;
      const at = run[run.length - 1]!.createdAt;
      if (inRange(at)) {
        const flat = run.map((fact) => ({
          id: fact.id, topic: fact.topic, text: fact.text,
          ...(fact.avoid ? { avoid: fact.avoid } : {}),
          ...(fact.since ? { since: fact.since } : {}),
          state: fact.state,
        }));
        out.push({
          id: `fact:${run[0]!.id}`,
          kind: "fact",
          at,
          text: run.map((fact) => fact.text).join("; "),
          words: joinWords(...run.flatMap((fact) => [fact.text, fact.avoid, fact.since])),
          data: { facts: flat as unknown as JsonObject[], pending: run.some((fact) => fact.state === "asked") },
        });
      }
      run = [];
    };
    for (const fact of sorted) {
      const last = run[run.length - 1];
      if (last && fact.createdAt - last.createdAt > FACT_GROUP_MS) flush();
      run.push(fact);
    }
    flush();
  }
  for (const event of store.listAboutForgetEventsBetween(from, to)) {
    if (!inRange(event.createdAt)) continue;
    const factId = typeof event.payload.id === "string" ? event.payload.id : event.entityId;
    // Brought back, it stands in its own place again: nothing is forgotten.
    if (store.getAbout(factId)) continue;
    out.push({
      id: `fact:${factId}`, kind: "fact", at: event.createdAt, text: "", words: "",
      data: { facts: [], pending: false, forgotten: true },
    });
  }
  for (const ask of store.listAsksBetween(from, to)) {
    if (!inRange(ask.createdAt)) continue;
    out.push({
      id: `ask:${ask.id}`, kind: "ask", at: ask.createdAt, text: ask.question,
      words: joinWords(ask.question, ...ask.answers),
      data: { askId: ask.id, topic: ask.topic, question: ask.question, answers: ask.answers, state: ask.state },
    });
  }
  for (const cheer of store.listCheersBetween(from, to)) {
    if (!inRange(cheer.createdAt)) continue;
    out.push({
      id: `cheer:${cheer.id}`, kind: "cheer", at: cheer.createdAt, text: cheer.text, words: cheer.text,
      data: { phrase: cheer.text, about: cheer.aboutDay },
    });
  }
  for (const checkIn of store.listCheckInsBetween(from, to)) {
    if (checkIn.kind !== "mood" || !inRange(checkIn.createdAt)) continue;
    const data: JsonObject = {
      id: checkIn.id, kind: checkIn.kind, energy: checkIn.energy, focus: checkIn.focus,
      ...(checkIn.note ? { note: checkIn.note } : {}), createdAt: checkIn.createdAt,
    };
    out.push({
      id: `checkin:${checkIn.id}`, kind: "checkin", at: checkIn.createdAt, text: checkIn.note ?? "", words: checkIn.note ?? "",
      data,
    });
  }
  return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

interface DayGist { text: string; rank: number }

function dayKeyList(from: string, to: string): string[] {
  const total = daysBetween(from, to);
  if (total < 0) return [];
  const out: string[] = [];
  for (let index = 0; index <= total; index += 1) out.push(shiftDay(from, index));
  return out;
}

/** The lines of folded days, weeks and months: what made that time different, never an attendance count. */
export function bookFacts(
  store: CoachStore,
  timeZone: string,
  input: { from: string; to: string; days: readonly string[] },
): { days?: Record<string, JsonObject>; spans?: Record<string, JsonObject> } {
  const locale = resolveCoachLocale(store.locale());
  const start = startOfDay(input.from, timeZone);
  const end = startOfDay(shiftDay(input.to, 1), timeZone);
  const allDays = dayKeyList(input.from, input.to);

  const measures = goalMeasures(store, end);
  const entryDay = new Map<string, string>();
  for (const info of measures.values()) {
    for (const entry of info.entries) entryDay.set(entry.id, dateKeyOf(entry.createdAt, timeZone));
  }
  const dayMilestones = new Map<string, string>();
  const dayBestMeasures = new Map<string, string>();
  for (const info of measures.values()) {
    const goal = info.goal;
    const measure = goal.measure;
    if (!measure) continue;
    for (const hit of milestonesOf(measure, info.entries.map((entry) => ({ at: entry.createdAt, value: entry.value })), timeZone)) {
      if (hit.reachedAt === null) continue;
      const key = entryDay.get(info.entries.find((entry) => entry.createdAt === hit.reachedAt)?.id ?? "") ?? dateKeyOf(hit.reachedAt, timeZone);
      if (key < input.from || key > input.to) continue;
      const reached = info.entries.find((entry) => entry.createdAt === hit.reachedAt);
      dayMilestones.set(key, reached
        ? measureText(reached.value, measure.unit, locale)
        : goal.title);
    }
    info.entries.forEach((entry, index) => {
      const key = entryDay.get(entry.id)!;
      if (key < input.from || key > input.to) return;
      const prior = info.entries.slice(0, index);
      if (prior.length >= 3 && prior.every((item) => info.best(entry.value, item.value))) {
        dayBestMeasures.set(key, measureText(entry.value, measure.unit, locale));
      }
    });
  }

  const resultsByDay = new Map<string, CoachPracticeResult[]>();
  for (const result of store.listPracticeResultsBetween(start, end)) {
    const key = result.date;
    const list = resultsByDay.get(key) ?? [];
    list.push(result);
    resultsByDay.set(key, list);
  }
  const routines = new Map(store.listRoutines().map((routine) => [routine.id, routine.title] as const));
  const commitments = new Map<string, string>();
  for (const item of store.listCommitments({ limit: 500 })) commitments.set(item.id, item.title);
  const itemTitle = (result: CoachPracticeResult): string => {
    if (result.kind === "routine") return routines.get(result.itemId) ?? "";
    return commitments.get(result.itemId) ?? "";
  };

  const completedByDay = new Map<string, string[]>();
  for (const item of store.listCompletedCommitmentsBetween(start, end)) {
    const at = item.completedAt ?? item.updatedAt;
    const key = dateKeyOf(at, timeZone);
    const list = completedByDay.get(key) ?? [];
    list.push(item.title);
    completedByDay.set(key, list);
  }

  const healthByDay = new Map<string, string>();
  for (const fact of store.listAboutBetween(start, end)) {
    if (fact.state === "past" || !isAboutGuardTopic(fact.topic)) continue;
    healthByDay.set(dateKeyOf(fact.createdAt, timeZone), fact.text);
  }

  const dayFacts = new Map<string, JsonObject>();
  const dayGestures = new Map<string, DayGist>();
  for (const day of allDays) {
    const gist: DayGist | undefined = dayMilestones.has(day)
      ? { text: dayMilestones.get(day)!, rank: 4 }
      : dayBestMeasures.has(day)
        ? { text: dayBestMeasures.get(day)!, rank: 4 }
        : healthByDay.has(day)
          ? { text: healthByDay.get(day)!, rank: 3 }
          : (resultsByDay.get(day)?.length ?? 0) > 0 && itemTitle(resultsByDay.get(day)![0]!)
            ? { text: itemTitle(resultsByDay.get(day)![0]!), rank: 2 }
            : (completedByDay.get(day)?.length ?? 0) > 0
              ? { text: completedByDay.get(day)![0]!, rank: 1 }
              : undefined;
    const dayResults = resultsByDay.get(day) ?? [];
    const practice = dayResults.some((result) => result.outcome === "done") ? "done"
      : dayResults.some((result) => result.outcome === "easy") ? "easy"
        : dayResults.length > 0 ? "partial" : undefined;
    if (gist) dayGestures.set(day, gist);
    if (gist || practice) {
      dayFacts.set(day, { ...(gist ? { gist: gist.text } : {}), ...(practice ? { practice } : {}) } as JsonObject);
    }
  }

  const weeks = new Map<string, CoachWeekRecord>();
  for (const week of store.listWeeks(104)) weeks.set(week.weekKey, week);

  interface WeekInfo { key: string; monday: string; weekKey: string; gist?: DayGist; gistDay?: string }
  const weekInfos = new Map<string, WeekInfo>();
  for (const day of allDays) {
    const monday = weekOf(day);
    const key = `week:${monday}`;
    let info = weekInfos.get(key);
    if (!info) {
      info = { key, monday, weekKey: isoWeekKeyOfMonday(monday) };
      weekInfos.set(key, info);
    }
    const gist = dayGestures.get(day);
    if (gist && (!info.gist || gist.rank > info.gist.rank)) {
      info.gist = gist;
      info.gistDay = day;
    }
  }
  const spans: Record<string, JsonObject> = {};
  for (const info of weekInfos.values()) {
    const stored = weeks.get(info.weekKey);
    const payload = stored?.payload;
    const cards = payload && Array.isArray(payload.cards) ? payload.cards as Array<Record<string, unknown>> : [];
    const daysCard = cards.find((card) => card.id === "days") as { phrase?: string; practiceDays?: number; plannedDays?: number } | undefined;
    const headline = typeof daysCard?.phrase === "string" && daysCard.phrase ? daysCard.phrase : undefined;
    const gist = headline ?? info.gist?.text;
    if (!stored && !gist) continue;
    spans[info.key] = {
      ...(gist ? { gist } : {}),
      ...(stored ? {
        weekId: stored.id,
        done: Number(daysCard?.practiceDays ?? 0),
        planned: Number(daysCard?.plannedDays ?? 0),
      } : {}),
    };
  }

  interface MonthInfo { milestone?: DayGist; milestoneDay?: string; bestDay?: DayGist; weeks: Array<{ weekKey: string; headline?: string; done: number }>; bestWeek?: { weekKey: string; headline: string; done: number } }
  const monthInfos = new Map<string, MonthInfo>();
  for (const day of allDays) {
    const month = monthOf(day);
    let info = monthInfos.get(month);
    if (!info) {
      info = { weeks: [] };
      monthInfos.set(month, info);
    }
    const gist = dayGestures.get(day);
    if (gist) {
      if (gist.rank === 4 && dayMilestones.has(day) && (!info.milestoneDay || day > info.milestoneDay)) {
        info.milestone = gist;
        info.milestoneDay = day;
      }
      if (gist.rank === 4 && !info.bestDay) info.bestDay = gist;
    }
  }
  for (const info of weekInfos.values()) {
    const stored = weeks.get(info.weekKey);
    if (!stored) continue;
    const payload = stored.payload;
    const cards = payload && Array.isArray(payload.cards) ? payload.cards as Array<Record<string, unknown>> : [];
    const daysCard = cards.find((card) => card.id === "days") as { phrase?: string; practiceDays?: number } | undefined;
    const month = monthOf(shiftDay(info.monday, 3));
    const monthInfo = monthInfos.get(month);
    if (!monthInfo) continue;
    const entry = { weekKey: info.weekKey, headline: typeof daysCard?.phrase === "string" && daysCard.phrase ? daysCard.phrase : undefined, done: Number(daysCard?.practiceDays ?? 0) };
    monthInfo.weeks.push(entry);
    if (entry.headline && (!monthInfo.bestWeek || entry.done > monthInfo.bestWeek.done)) {
      monthInfo.bestWeek = { weekKey: entry.weekKey, headline: entry.headline, done: entry.done };
    }
  }
  for (const [month, info] of monthInfos) {
    let bestMeasure: string | undefined;
    for (const goalInfo of measures.values()) {
      const goal = goalInfo.goal;
      if (!goal.measure) continue;
      const inMonth = goalInfo.entries.filter((entry) => {
        const key = entryDay.get(entry.id)!;
        return key >= input.from && key <= input.to && monthOf(key) === month;
      });
      if (inMonth.length === 0) continue;
      const best = inMonth.reduce((current, entry) => goalInfo.best(entry.value, current.value) ? entry : current);
      bestMeasure = measureText(best.value, goal.measure.unit, locale);
    }
    const gist = info.milestone?.text ?? bestMeasure ?? info.bestWeek?.headline;
    if (gist) spans[`month:${month}`] = { gist };
  }

  const requested = input.days.length > 0 ? [...new Set(input.days)] : allDays;
  const days: Record<string, JsonObject> = {};
  for (const day of requested) {
    const found = dayFacts.get(day);
    if (found) days[day] = found;
  }
  return { days, ...(Object.keys(spans).length ? { spans } : {}) };
}

/** The sessions of this coach conversation: the thread and every chat of this person and project, newest 400. */
export async function coachBookSessions(
  store: CoachStore,
  sessions: Pick<SessionService, "list">,
  space: Pick<SpaceContext, "spaceId" | "userId">,
  projectId: string,
): Promise<string[]> {
  const threadId = store.kvGet(threadKey(space.userId));
  const list = await sessions.list(projectId);
  const own = list
    .filter((session: SessionProjection) => session.projectId === projectId
      && session.id !== undefined
      && session.spaceId === space.spaceId
      && session.parentId === undefined
      // A matter stands in the conversation as one line, not with all that was said in it.
      && !isMatterPurpose(session.purpose)
      && (!session.actor || session.actor.userId === space.userId))
    .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
    .slice(0, 400)
    .map((session) => session.id);
  if (threadId && list.some((session) => session.id === threadId && session.projectId === projectId
    && session.spaceId === space.spaceId && (!session.actor || session.actor.userId === space.userId))) {
    return [threadId, ...own.filter((id) => id !== threadId)].slice(0, 400);
  }
  return own;
}

/**
 * Whoever has read the conversation up to `at` has read its chats up to there.
 * The navigator counts by each chat's own mark, and the project lists no chats
 * to open instead, so a mark left behind is news that nobody can find.
 */
async function readCoachChats(
  sessions: Pick<SessionService, "list" | "events" | "said" | "markRead">,
  projectId: string,
  ids: readonly string[],
  at: number,
): Promise<void> {
  if (!sessions.markRead || !sessions.said) return;
  const own = new Set(ids);
  const behind = (await sessions.list(projectId))
    .filter(({ id, status, attention }) => own.has(id) && status !== "archived" && (attention?.unread ?? 0) > 0);
  await Promise.all(behind.map(async ({ id }) => {
    // The end is read before the words: what comes in between stays unread.
    const end = (await sessions.events(id, undefined, { limit: 1 })).at(-1)?.seq ?? 0;
    const later = await sessions.said!({ sessionIds: [id], from: at + 1, limit: 500 });
    if (later.before) return;
    const seq = Math.min(end, ...later.messages.map((message) => message.seq - 1));
    if (seq > 0) await sessions.markRead!(id, seq);
  }));
}

export interface CoachBookInput {
  store: CoachStore;
  userId: string;
  timeZone: string;
  sessions: readonly string[];
  /** The coach's chat is at work: a first plan that is offered may still change. */
  making?: boolean;
  matters?: StandingMatters;
  /** The conversation was read up to `at`. */
  read?(at: number): Promise<void>;
  now?: () => number;
}

/** Build one person's coach book for one request. */
export function createCoachBook(input: CoachBookInput): StandingBook {
  const { store, userId } = input;
  const timeZone = isCoachTimeZone(input.timeZone) ? input.timeZone : "UTC";
  const seenKey = `standing:seen:${userId}`;
  return {
    timeZone,
    sessions: input.sessions,
    recordsSince: store.bookRecordsSince(),
    records: ({ from, to }) => bookRecords(store, timeZone, from, to, input.making),
    facts: ({ from, to, days }) => bookFacts(store, timeZone, { from, to, days }),
    ...(input.matters ? { matters: input.matters } : {}),
    seen: {
      at: () => {
        const raw = store.kvGet(seenKey);
        const value = raw === undefined ? undefined : Number(raw);
        return value !== undefined && Number.isFinite(value) ? value : null;
      },
      set: async (at) => {
        const until = Math.trunc(at);
        store.kvSet(seenKey, String(until));
        await input.read?.(until);
      },
    },
  };
}

export interface CoachBookRouteDeps {
  coach: PersonalCoachService;
  sessions(space: SpaceContext): Pick<SessionService, "list" | "events" | "said" | "searchSaid" | "saidDays" | "snapshot" | "markRead">;
  matters?(space: SpaceContext, projectId: string): Promise<StandingMatters>;
  now?: () => number;
}

/**
 * `/api/personal-coach/standing`: the wrapper over `standingRoutes` that opens
 * this person's Coach project store and nothing else. Outside a Coach project,
 * or for another person's store, `open` returns null (404).
 */
export function personalCoachStandingRoutes(deps: CoachBookRouteDeps): RouteHandler {
  return standingRoutes({
    prefix: "/api/personal-coach/standing",
    ...(deps.now ? { now: deps.now } : {}),
    open: async (request: RouteRequest) => {
      try {
        const projectId = await coachProjectIdOf(request, deps.coach);
        const store = await deps.coach.forProject(request.space, projectId);
        const sessions = deps.sessions(request.space);
        const ids = await coachBookSessions(store, sessions, request.space, projectId);
        // `unknown` is what a chat is left with by a restart: nothing is being made then.
        const thread = store.profile().onboardingState === "complete" ? undefined : await liveThreadSession(store, sessions, request.space, projectId);
        const making = !!thread && thread.status !== "unknown" && delegatedChildRunning(thread.status);
        const matters = await deps.matters?.(request.space, projectId);
        const read = (at: number) => readCoachChats(sessions, projectId, ids, at);
        return createCoachBook({ store, making, read, ...(matters ? { matters } : {}), userId: request.space.userId, timeZone: store.profile().timeZone, sessions: ids, ...(deps.now ? { now: deps.now } : {}) });
      } catch {
        return null;
      }
    },
    sessions: (request) => deps.sessions(request.space),
  });
}
