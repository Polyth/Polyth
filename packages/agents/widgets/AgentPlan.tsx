// The agent's planner, beside its conversation: when it wakes next and what it
// is to do then, the week ahead, and one day at a time with what has been done
// and what is still to come. The same page for this agent or for all of them.
import { useEffect, useMemo, useReducer, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { AgentEventSourceDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { api } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { setUiError } from "../../../apps/web/src/store.ts";
import {
  AddIcon, Button, CloseIcon, EditIcon, HeartbeatIcon, Icon, IconButton, PauseIcon, PlayIcon, ScheduleIcon, SendIcon, StopIcon, SuccessIcon, Tabs, WarningIcon, ZapIcon,
  type LucideIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { cadenceToView, defaultWeeklyView, validateCadenceView, viewToCadence } from "../src/cadenceView.ts";
import { cadenceOfTask } from "../src/plannerTask.ts";
import { agentName, dropWakeNote, openAgent, pauseAgent, runAgent, setAsideForNextWake, stopAgent } from "./agentActions.ts";
import { agentLive, isScheduledMessage } from "./agentLive.ts";
import { agentState, heartbeatRests, triggerSentence } from "./agentModel.ts";
import { dayPast, dayWakes, firstSentence, planDays, planTask, waited, type PlanPast, type PlanWake } from "./agentPlan.ts";
import { putAgent, useAgents } from "./agentsStore.ts";
import { formatWake, trippedLine } from "./agentTime.ts";
import AgentDuties from "./AgentDuties.tsx";
import { AGENT_ICONS } from "./AgentGlyph.tsx";
import PlannerScheduleFields, { type EditableCadenceView } from "./PlannerScheduleFields.tsx";
import { dailyClock, recurrenceSummary } from "./plannerShared.ts";

const SCOPE_KEY = "polyth.agents.planScope";
type Scope = "this" | "all";
const readScope = (): Scope => {
  try { return globalThis.localStorage?.getItem(SCOPE_KEY) === "all" ? "all" : "this"; } catch { return "this"; }
};
/** The page counts minutes, not seconds. */
const TICK_MS = 15_000;

const clock = (at: number): string => new Date(at).toLocaleTimeString(getLocale(), { hour: "numeric", minute: "2-digit" });

function away(at: number, now: number): string {
  const format = new Intl.RelativeTimeFormat(getLocale(), { numeric: "always" });
  const minutes = Math.round((at - now) / 60_000);
  if (minutes < 1) return tr("agents.plan.now");
  if (minutes < 60) return format.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  return hours < 48 ? format.format(hours, "hour") : format.format(Math.round(hours / 24), "day");
}

function useTick(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

// ---- the cron runs of the week -------------------------------------------------

/** Counted by the server once per cadence and week; what has passed is left out by who reads it. */
const known = new Map<string, readonly number[]>();
const runsKey = (agent: ScheduleTaskDto, until: number): string | null => {
  const cadence = agent.manualOnly || agentState(agent) !== "active" ? null : cadenceOfTask(agent);
  return cadence?.kind === "cron" ? `${until}|${cadence.expression}|${cadence.timeZone}` : null;
};

function useWeekRuns(agents: readonly ScheduleTaskDto[], until: number) {
  const [, draw] = useReducer((count: number) => count + 1, 0);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const wanted = [...new Set(agents.flatMap((agent) => runsKey(agent, until) ?? []))].sort().join("\n");
  useEffect(() => {
    let live = true;
    for (const key of known.keys()) if (!key.startsWith(`${until}|`)) known.delete(key);
    const missing = wanted.split("\n").filter((key) => key && !known.has(key));
    setFailed(false);
    void Promise.allSettled(missing.map(async (key) => {
      const [, expression, timeZone] = key.split("|") as [string, string, string];
      const { runs } = await api.schedulePreview({ kind: "cron", expression, timeZone }, 100, until);
      known.set(key, runs);
    })).then((results) => {
      // `known` outlives this request: what came is drawn even when the page has
      // since asked for other agents.
      draw();
      if (live) setFailed(results.some(({ status }) => status === "rejected"));
    });
    return () => { live = false; };
  }, [wanted, until, attempt]);
  return {
    failed,
    /** Some wakes of the week are still on their way. */
    loading: !failed && !!wanted && wanted.split("\n").some((key) => !known.has(key)),
    retry: () => setAttempt((count) => count + 1),
    of: (agent: ScheduleTaskDto): readonly number[] | null => known.get(runsKey(agent, until) ?? "") ?? null,
  };
}

// ---- the next wake --------------------------------------------------------------

/** The agent's schedule as the fields can show it; null for one only Settings can. */
function fieldsOf(agent: ScheduleTaskDto): EditableCadenceView | null {
  const cadence = agent.manualOnly ? null : cadenceOfTask(agent);
  if (!cadence) return agent.heartbeat ? null : defaultWeeklyView();
  const view = cadenceToView(cadence, getLocale());
  if (view.mode === "once" || view.mode === "weekly" || view.mode === "monthly") return view;
  const daily = view.mode === "legacy-cron" ? dailyClock(view.expression) : null;
  return daily && view.mode === "legacy-cron" ? { mode: "weekly", days: [0, 1, 2, 3, 4, 5, 6], ...daily, timeZone: view.timeZone } : null;
}

/** The agent's glyph; the ring round it fills while it waits for its wake. */
function Dial({ agent, share, working }: { agent: ScheduleTaskDto; share: number | null; working: boolean }) {
  return (
    <span className="agent-plan-dial" data-color={agent.color ?? "neutral"} data-working={working || undefined} aria-hidden="true">
      <svg viewBox="0 0 48 48">
        <circle cx="24" cy="24" r="22" pathLength="1" />
        {(share !== null || working) && <circle cx="24" cy="24" r="22" pathLength="1" data-share="" style={{ strokeDasharray: `${working ? .25 : Math.max(.02, share!)} 1` }} />}
      </svg>
      <Icon icon={AGENT_ICONS[agent.icon as keyof typeof AGENT_ICONS] ?? AGENT_ICONS.bot} size="lg" />
    </span>
  );
}

function NextWake({ agent, named, now, blocked, inSettings, onSettings }: {
  agent: ScheduleTaskDto;
  /** Say whose wake it is. */
  named: boolean;
  now: number;
  blocked: boolean;
  /** Settings hold changes that are not saved: the schedule is changed there, among them. */
  inSettings: boolean;
  /** For what the fields here cannot hold. */
  onSettings: () => void;
}) {
  const live = agentLive(agent);
  const state = agentState(agent);
  const { nextWake: next, running } = live;
  const [draft, setDraft] = useState<EditableCadenceView | null>(null);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { setDraft(null); setText(""); }, [agent.id]);

  const cadence = agent.manualOnly ? null : cadenceOfTask(agent);
  const how = next?.kind === "heartbeat" && agent.heartbeat
    ? tr("scheduleview.everyMinutesValue", { minutes: agent.heartbeat.everyMinutes })
    : cadence ? recurrenceSummary(cadence, { includeTime: false }) : null;
  const [title, under] = running ? [tr("agents.plan.working"), tr("agents.plan.sinceValue", { time: clock(running.startedAt) })]
    : next ? [formatWake(next.at, now), [away(next.at, now), how].filter(Boolean).join(" · ")]
      : state === "tripped" ? [tr("agents.stateTripped"), trippedLine(agent)]
        : state === "review" ? [tr("agents.stateReview"), null]
          : state === "draft" ? [tr("agents.stateDraft"), tr("agents.plan.pausedHint")]
            : state === "paused" ? [tr("agents.statePaused"), tr("agents.plan.pausedHint")]
              : [tr("agents.plan.noTime"), tr(heartbeatRests(agent) ? "agents.heartbeatResting" : "agents.plan.noTimeHint")];
  const resting = state === "paused" || state === "draft" || state === "tripped";
  const own = agent.source !== "loop-file";

  const edit = () => {
    const fields = inSettings ? null : fieldsOf(agent);
    if (fields) setDraft(fields); else onSettings();
  };
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      putAgent(await api.scheduleUpdate(agent.id, { cadence: viewToCadence(draft), manualOnly: false }));
      setDraft(null);
    } catch (cause) {
      setUiError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const add = async (event: FormEvent) => {
    event.preventDefault();
    const words = text.trim();
    if (!words || busy) return;
    setBusy(true);
    const kept = await setAsideForNextWake(agent, words);
    setBusy(false);
    // What could not be kept stays in the field.
    if (kept) { setText(""); field.current?.focus(); }
  };

  return (
    <section className="agent-plan-next" aria-label={tr("agents.plan.next")}>
      <div className="agent-plan-next-head">
        <Dial agent={agent} working={!!running} share={next && !running ? waited(agent, next.at, now) : null} />
        <div className="agent-plan-when">
          {named && <span className="agent-plan-who">{agentName(agent)}</span>}
          <h2>{title}</h2>
          {under && <p>{under}</p>}
        </div>
        <div className="agent-plan-acts">
          {own && !blocked && <IconButton icon={EditIcon} size="lg" label={tr("scheduleview.changeSchedule")} pressed={!!draft} onClick={() => (draft ? setDraft(null) : edit())} />}
          {resting && <IconButton icon={PlayIcon} size="lg" label={tr("agents.resume")} onClick={() => void pauseAgent(agent, false)} />}
          {next && !running && <IconButton icon={PauseIcon} size="lg" label={tr("agents.pauseWakes")} onClick={() => void pauseAgent(agent, true)} />}
          {running
            ? <IconButton icon={StopIcon} size="lg" label={tr("agents.stop")} onClick={() => void stopAgent(agent)} />
            : state === "active" && <IconButton icon={PlayIcon} size="lg" label={tr("scheduleview.runNow")} onClick={() => void runAgent(agent)} />}
        </div>
      </div>
      {draft && (
        <div className="agent-plan-edit">
          <PlannerScheduleFields view={draft} disabled={busy} onChange={setDraft} />
          <div className="agent-plan-edit-acts">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>{tr("common.cancel")}</Button>
            <Button size="sm" variant="primary" busy={busy} disabled={busy || !validateCadenceView(draft).ok} onClick={() => void save()}>{tr("common.save")}</Button>
          </div>
        </div>
      )}
      {!blocked && (
        <div className="agent-plan-tasks">
          {!!agent.nextWake?.length && (
            <ul aria-label={tr("agents.plan.tasks")}>
              {agent.nextWake.map((note) => (
                <li key={note.id}>
                  <span dir="auto">{note.text}{note.by === "agent" && <small>{tr("agents.plan.byAgent")}</small>}</span>
                  <IconButton icon={CloseIcon} size="md" label={tr("agents.plan.removeValue", { task: note.text })} onClick={() => void dropWakeNote(agent, note.id)} />
                </li>
              ))}
            </ul>
          )}
          <form onSubmit={(event) => void add(event)}>
            <Icon icon={AddIcon} size="md" />
            <input
              ref={field} type="text" value={text} dir={text ? "auto" : undefined} enterKeyHint="done" autoComplete="off" maxLength={2_000}
              placeholder={tr("agents.plan.addTask")} aria-label={tr("agents.plan.addTaskLabel")}
              onChange={(event) => setText(event.target.value)}
            />
            {text.trim() && <IconButton icon={SendIcon} type="submit" size="md" label={tr("agents.plan.addTask")} busy={busy} disabled={busy} />}
          </form>
        </div>
      )}
    </section>
  );
}

// ---- a day -----------------------------------------------------------------------

function Row({ time, icon, color, tone, title, under, onOpen, end }: {
  time: string;
  icon: LucideIcon;
  color?: string | undefined;
  tone: "past" | "failed" | "work" | "ahead";
  title: string;
  under?: string | null | undefined;
  onOpen?: (() => void) | undefined;
  end?: ReactNode;
}) {
  const what = (
    <>
      <strong dir="auto">{title}</strong>
      {under && <span dir="auto">{under}</span>}
    </>
  );
  return (
    <li className="agent-plan-row" data-tone={tone}>
      <time>{time}</time>
      <span className="agent-plan-node" data-color={color}><Icon icon={icon} size="sm" /></span>
      {onOpen ? <button type="button" className="agent-plan-what" onClick={onOpen}>{what}</button> : <div className="agent-plan-what">{what}</div>}
      {end}
    </li>
  );
}

const iconOf = (agent: ScheduleTaskDto): LucideIcon => AGENT_ICONS[agent.icon as keyof typeof AGENT_ICONS] ?? AGENT_ICONS.bot;

export default function AgentPlan({ agent, host, sources, blocked, settingsDirty, onSettings, onRun }: {
  agent: ScheduleTaskDto;
  host?: WebPackageHost;
  sources: readonly AgentEventSourceDto[];
  blocked: boolean;
  settingsDirty: boolean;
  onSettings(): void;
  /** Show this run's report in the conversation. */
  onRun(runId: string): void;
}) {
  const now = useTick();
  const listed = useAgents().agents;
  const others = useMemo(() => (listed ?? []).filter((item) => !isScheduledMessage(item)), [listed]);
  const many = others.length > 1;
  const [chosen, setChosen] = useState(readScope);
  const scope: Scope = many ? chosen : "this";
  const all = scope === "all";
  const setScope = (next: Scope) => {
    setChosen(next);
    try { globalThis.localStorage?.setItem(SCOPE_KEY, next); } catch { /* a preference only */ }
  };
  const shown = useMemo(() => (all ? others : [agent]), [all, others, agent]);

  const [picked, setPicked] = useState<number | null>(null);
  const today = new Date(now).toDateString();
  const days = useMemo(() => planDays(now), [today]);
  const day = days.find(({ start }) => start === picked) ?? days[0]!;
  const isToday = day === days[0];
  const week = useWeekRuns(shown, days.at(-1)!.end);
  const wakes = days.map((item) => shown.flatMap((who) => dayWakes(who, item, now, week.of(who))).sort((a, b) => a.at - b.at));
  const ahead = wakes[days.indexOf(day)]!;
  const past = isToday ? shown.flatMap((who) => dayPast(who, day)).sort((a, b) => a.at - b.at) : [];
  const working = isToday ? shown.flatMap((who) => agentLive(who).running ?? []).map((run) => ({ run, who: shown.find((item) => item.history?.includes(run))! })) : [];

  /** The card is about the one that wakes first; without any, about this agent. */
  const first = all
    ? shown.filter((who) => agentLive(who).nextWake).sort((a, b) => agentLive(a).nextWake!.at - agentLive(b).nextWake!.at)[0] ?? agent
    : agent;
  const soonest = agentLive(first).nextWake;
  const idle = all ? shown.filter((who) => !agentLive(who).nextWake && !agentLive(who).running) : [];
  const keepers = all ? shown.filter((who) => who.duties?.length) : [];
  const nameOf = (id: string): string => others.find((item) => item.id === id)?.title ?? "";
  const locale = getLocale();
  const goTo = (who: ScheduleTaskDto, tab?: "plan") => (who.id === agent.id || !host ? undefined : () => { openAgent(host, who, tab); });

  const pastRow = (item: PlanPast) => {
    const time = clock(item.at);
    if (item.kind === "quiet") {
      const text = item.count === 1 ? tr("agents.quietLineOneValue", { time }) : tr("agents.quietLineValue", { count: item.count });
      return <Row key={item.id} tone="past" time={time} icon={all ? iconOf(item.agent) : SuccessIcon} color={all ? item.agent.color : undefined} title={all ? agentName(item.agent) : text} under={all ? text : null} />;
    }
    const failed = item.run.status === "failed";
    const words = item.run.headline ?? (failed ? tr("agents.plan.failed") : (item.run.summary ?? "").split("\n").find((line) => line.trim()) ?? "");
    return (
      <Row
        key={item.id} tone={failed ? "failed" : "past"} time={time} icon={all ? iconOf(item.agent) : failed ? WarningIcon : SuccessIcon} color={all ? item.agent.color : undefined}
        title={all ? agentName(item.agent) : words} under={all ? words : null}
        onOpen={item.agent.id === agent.id ? () => onRun(item.run.runId) : goTo(item.agent)}
      />
    );
  };
  const wakeRow = (wake: PlanWake) => {
    const { agent: who, kind } = wake;
    const beat = kind === "heartbeat";
    const cadence = beat ? null : cadenceOfTask(who);
    const how = beat && who.heartbeat ? tr("scheduleview.everyMinutesValue", { minutes: who.heartbeat.everyMinutes }) : cadence ? recurrenceSummary(cadence, { includeTime: false }) : "";
    const often = [how, wake.until ? tr("agents.plan.untilValue", { time: clock(wake.until) }) : null].filter(Boolean).join(" · ");
    const task = beat ? firstSentence(who.heartbeat?.checklist ?? "") || tr("agents.heartbeat") : planTask(who);
    return (
      <Row
        key={wake.id} tone="ahead" time={clock(wake.at)} icon={all ? iconOf(who) : beat ? HeartbeatIcon : ScheduleIcon} color={all ? who.color : undefined}
        title={all ? agentName(who) : task} under={all && !wake.until ? task : often}
        onOpen={all ? goTo(who, "plan") : undefined}
      />
    );
  };

  return (
    <div className="agent-plan">
      {many && (
        <Tabs
          size="sm" className="agent-plan-scope" label={tr("agents.plan.scope")} value={scope} onChange={(id) => setScope(id as Scope)}
          tabs={[{ id: "this", label: tr("agents.plan.this") }, { id: "all", label: tr("agents.plan.all") }]}
        />
      )}
      <NextWake
        agent={first} named={all} now={now} inSettings={settingsDirty && first.id === agent.id} blocked={first.id === agent.id ? blocked : agentState(first) === "review"}
        onSettings={first.id === agent.id || !host ? onSettings : () => { openAgent(host, first, "settings"); }}
      />

      {all ? keepers.length > 0 && (
        <section className="agent-plan-more" aria-label={tr("agents.plan.always")}>
          <h3>{tr("agents.plan.always")}</h3>
          <ul>
            {keepers.map((who) => (
              <li key={who.id}>
                <span className="agent-plan-node" data-color={who.color}><Icon icon={iconOf(who)} size="sm" /></span>
                <button type="button" className="agent-plan-what" onClick={goTo(who, "plan") ?? (() => setScope("this"))}>
                  <strong dir="auto">{agentName(who)}</strong>
                  <span dir="auto">{who.duties!.map((duty) => duty.text).join(" · ")}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : !blocked && <AgentDuties agent={agent} key={agent.id} />}

      <div className="agent-plan-week" role="group" aria-label={tr("agents.plan.week")} aria-busy={week.loading || undefined}>
        {days.map((item, index) => {
          const date = new Date(item.start);
          const count = wakes[index]!.reduce((sum, wake) => sum + wake.count, 0);
          // Whose wakes they are, or how many of its own.
          const marks = all
            ? [...new Set(wakes[index]!.map((wake) => wake.agent))].slice(0, 4).map((who) => who.color ?? "neutral")
            : wakes[index]!.flatMap((wake) => (wake.until ? [0, 0, 0] : [0])).slice(0, 3).map(() => undefined);
          return (
            <button
              key={item.start} type="button" className="agent-plan-day" aria-pressed={item === day}
              aria-label={tr("agents.plan.dayValue", { date: date.toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" }), count })}
              onClick={() => setPicked(item.start)}
            >
              <span>{date.toLocaleDateString(locale, { weekday: "short" })}</span>
              <b>{date.getDate()}</b>
              <i aria-hidden="true">{marks.map((color, mark) => <span key={mark} data-color={color} />)}</i>
            </button>
          );
        })}
      </div>
      {week.failed && (
        <p className="agent-plan-note" role="status">{tr("agents.plan.weekFailed")} <Button size="sm" variant="ghost" onClick={week.retry}>{tr("common.retry")}</Button></p>
      )}

      <section className="agent-plan-agenda" aria-label={new Date(day.start).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" })}>
        <h3>{isToday ? tr("agents.plan.today") : new Date(day.start).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" })}</h3>
        <ol>
          {past.map(pastRow)}
          {working.map(({ run, who }) => (
            <Row key={run.runId} tone="work" time={clock(run.startedAt)} icon={iconOf(who)} color={who.color} title={all ? agentName(who) : tr("agents.plan.working")} under={all ? tr("agents.plan.working") : null} onOpen={goTo(who)} />
          ))}
          {isToday && (past.length > 0 || working.length > 0 || ahead.length > 0) && <li className="agent-plan-now"><time>{clock(now)}</time><span>{tr("agents.plan.now")}</span></li>}
          {ahead.map(wakeRow)}
        </ol>
        {!ahead.length && !week.loading && (
          <p className="agent-plan-none">
            {tr(isToday ? "agents.plan.nothingToday" : "agents.plan.nothingDay")}
            {soonest && <span>{tr("agents.plan.nextValue", { when: formatWake(soonest.at, now) })}</span>}
          </p>
        )}
      </section>

      {!all && !!agent.eventTriggers?.length && (
        <section className="agent-plan-more">
          <h3>{tr("agents.plan.also")}</h3>
          <ul>{agent.eventTriggers.map((trigger) => <li key={trigger.id}><Icon icon={ZapIcon} size="sm" /><span>{triggerSentence(trigger, nameOf, sources)}</span></li>)}</ul>
        </section>
      )}
      {idle.length > 0 && (
        <section className="agent-plan-more">
          <h3>{tr("agents.plan.idle")}</h3>
          <ul>
            {idle.map((who) => {
              const state = agentState(who);
              const words = state === "tripped" ? trippedLine(who) : state === "paused" ? tr("agents.statePaused") : state === "draft" ? tr("agents.stateDraft") : state === "review" ? tr("agents.stateReview") : tr("agents.plan.noTime");
              const open = goTo(who, "plan") ?? (() => setScope("this"));
              return (
                <li key={who.id}>
                  <span className="agent-plan-node" data-color={who.color}><Icon icon={iconOf(who)} size="sm" /></span>
                  <button type="button" className="agent-plan-what" onClick={open}><strong dir="auto">{agentName(who)}</strong><span>{words}</span></button>
                  {(state === "paused" || state === "tripped") && <IconButton icon={PlayIcon} size="lg" label={tr("agents.resume")} onClick={() => void pauseAgent(who, false)} />}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
