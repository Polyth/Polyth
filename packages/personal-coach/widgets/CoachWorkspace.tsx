import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import CoachSetup from "./CoachSetup.tsx";
import IntakeFlow from "./IntakeFlow.tsx";
import PlanGate from "./PlanGate.tsx";
import PlanPage from "./PlanPage.tsx";
import GoalsPanel from "./GoalsPanel.tsx";
import ReviewPanel from "./ReviewPanel.tsx";
import { ChatsList } from "./ChatsList.tsx";
import { Composer, Whisper, type WhisperSlot } from "./DayDock.tsx";
import { TodayFeed } from "./TodayFeed.tsx";
import type { DayCtx, RunLauncher } from "./ThreadRow.tsx";
import { RunView, type RunExit, type RunStart } from "./RunView.tsx";
import {
  buildPlan, createRun, loadRun, markAllDone, planFor, play, runSource, saveRun, type RunPlan, type RunState,
} from "./runModel.ts";
import { buildDayFeed, formatClockTime } from "./dayFeed.ts";
import { useCalendarEvents, useConversations, useDayTicks, useNotice, useNow, usePendingProposals } from "./dayHooks.ts";
import { CoachError, type CoachUiProps } from "./parts.tsx";
import { useCoach } from "./store.ts";
import { parseCoachIntent, subscribePackageIntent, type CoachIntent } from "./packageIntent.ts";
import { currentLocale, t } from "./strings.ts";

export type CoachView = "today" | "plan" | "goals" | "review" | "chats";

function WordRow({ view, reviewCount, onChange, trailing }: { view: CoachView; reviewCount: number; onChange(next: CoachView): void; trailing?: ReactNode }) {
  const words: Array<[CoachView, string]> = [
    ["today", t("coach.tab.today")],
    ["plan", t("coach.tab.plan")],
    ["review", reviewCount > 0 ? `${t("coach.tab.review")} · ${reviewCount}` : t("coach.tab.review")],
    ["chats", t("coach.tab.chats")],
  ];
  const nav = <nav className="coach-words" aria-label={t("coach.workspace.views")}>
    {words.map(([id, label]) => (
      <a
        key={id}
        href={`#${id}`}
        className="coach-word"
        {...(view === id || (id === "plan" && view === "goals") ? { "aria-current": "page" as const } : {})}
        onClick={(event) => { event.preventDefault(); onChange(id); }}
      >{label}</a>
    ))}
  </nav>;
  return trailing ? <div className="coach-wordbar">{nav}{trailing}</div> : nav;
}

function Skeleton({ ui }: { ui: CoachUiProps["ui"] }) {
  const { Skeleton: Bone } = ui;
  return <div className="coach-day" aria-busy="true">
    <p className="coach-day-line" role="status">{t("coach.day.loading")}</p>
    {[72, 56, 64].map((width, index) => (
      <div key={index} className="coach-day-row coach-day-skeleton">
        <span className="coach-day-mark" aria-hidden="true"><span className="coach-day-bead" /></span>
        <div className="coach-day-main" data-static>{Bone ? <Bone shape="text" width={`${width}%`} /> : <span className="coach-day-bone" style={{ width: `${width}%` }} />}</div>
      </div>
    ))}
  </div>;
}

/**
 * One semantic Coach surface. The page variant carries the word row, the whisper
 * and the composer; the side variant is the same Today list, compact, with none
 * of them. Composition adapts by container width (day.css), not by device.
 */
export default function CoachWorkspace(props: CoachUiProps & {
  openSettings(): void;
  variant?: "page" | "side";
  /** The Goals view for a goal chosen from a task's menu. */
  initialGoalId?: string | null;
  /** Sits at the trailing end of the word row (the page's `⋯` on a phone). */
  wordRowTrailing?: ReactNode;
  /** Bumped when the chosen calendars change: the day's events are read again. */
  calendarsRevision?: number;
  /** Opens the reminders or calendars sheet (the first-run line). */
  openSheet?(which: "reminders" | "calendars"): void;
  /** Where intents from notification buttons come from; the host's `onPackageIntent` by default. */
  subscribeIntent?: typeof subscribePackageIntent;
}) {
  const { api, client, ui, friendlyError } = props;
  const variant = props.variant ?? "page";
  const snapshot = useCoach(client);
  const [view, setView] = useState<CoachView>("today");
  const [goalId, setGoalId] = useState<string | null>(props.initialGoalId ?? null);
  const [draft, setDraft] = useState("");
  const [focusTick, setFocusTick] = useState(0);
  const [starting, setStarting] = useState(false);
  const [manualSetup, setManualSetup] = useState(false);
  const [runSession, setRunSession] = useState<{ plan: RunPlan; start: RunStart; key: number } | null>(null);
  const [runRevision, setRunRevision] = useState(0);
  const starterIds = useRef(new Map<string, string>());
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => { void client.refresh(); }, [client]);
  useEffect(() => { if (focusTick > 0) inputRef.current?.focus(); }, [focusTick]);

  // An intent from a notification button (stage 3): a run to start, or the Today page.
  // One that arrives before the day is loaded waits here until it can be carried out.
  const pendingIntent = useRef<CoachIntent | null>(null);
  const carry = useRef<(intent: CoachIntent) => void>(() => undefined);
  const [intentTick, setIntentTick] = useState(0);
  useEffect(() => {
    if (variant !== "page") return;
    return (props.subscribeIntent ?? subscribePackageIntent)("personal-coach", (event) => {
      if (event.projectId !== api.projectId) return;
      const parsed = parseCoachIntent(event.intent);
      if (!parsed) return;
      pendingIntent.current = parsed;
      setIntentTick((n) => n + 1);
    });
  }, [api.projectId, variant, props.subscribeIntent]);

  const home = snapshot.home;
  const page = variant === "page";
  // The server writes outreach in the person's language: once the plan has started, tell it which one this is.
  const planStarted = home?.profile.onboardingState === "complete";
  useEffect(() => {
    if (!page || !planStarted || typeof api.reportLocale !== "function") return;
    void api.reportLocale(currentLocale()).catch(() => undefined);
  }, [api, page, planStarted]);
  const now = useNow();
  const { notice, say } = useNotice();
  const conversations = useConversations(api, page && !!home);
  const events = useCalendarEvents(api, home?.date, home?.calendar?.enabled === true, props.calendarsRevision ?? 0);
  const proposals = usePendingProposals(api, page && (home?.suggestionCount ?? 0) > 0, home?.revision);
  const ticks = useDayTicks(client, say, {
    tick: (title) => t("coach.day.tickFailed", { title }),
    undo: (title) => t("coach.day.undoFailed", { title }),
  }, page);

  const feed = useMemo(() => {
    if (!home) return null;
    const base = buildDayFeed({ home, events, now, holds: ticks.holds });
    if (!page) return { ...base, firstRun: false, emptyDay: base.emptyDay || base.firstRun };
    // A project that already has a conversation has been used, even with nothing planned.
    const spoke = (conversations.data?.conversations.length ?? 0) > 0 || !!conversations.data?.whisper;
    return { ...base, firstRun: base.firstRun && !spoke, emptyDay: base.emptyDay || (base.firstRun && spoke) };
  }, [home, events, now, ticks.holds, page, conversations.data]);

  // A run stopped earlier today ("Continue later"); dropped when the day changed or its item is no longer open.
  const savedRun = useMemo<RunState | null>(() => {
    if (!home || !page) return null;
    const open = new Map<string, RunPlan>();
    for (const row of feed ? [...feed.earlier, ...feed.timed, ...feed.anytime] : []) {
      const source = row.done ? null : runSource(row);
      if (source) open.set(row.id, buildPlan(source));
    }
    return loadRun(api.projectId, { today: home.date, plan: (id) => open.get(id) ?? null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [home, feed, page, runRevision]);

  useEffect(() => {
    const intent = pendingIntent.current;
    if (!intent || !feed || !page) return;
    pendingIntent.current = null;
    carry.current(intent);
  }, [intentTick, feed, page]);

  if (!home) {
    return <div className="personal-coach-root coach-workspace" data-variant={variant} aria-busy={snapshot.status === "loading"}>
      {page && <WordRow view="today" reviewCount={0} onChange={() => {}} trailing={props.wordRowTrailing} />}
      <div className="coach-scroll">
        {snapshot.error
          ? <div className="coach-day"><p className="coach-day-line" role="alert">
              {t("coach.day.loadFailed")}{" "}
              <button type="button" className="coach-day-inlinebtn" onClick={() => void client.refresh()}>{t("coach.workspace.retry")}</button>
            </p></div>
          : <Skeleton ui={ui} />}
      </div>
    </div>;
  }
  if (home.profile.onboardingState !== "complete") {
    return <div className="personal-coach-root coach-workspace" data-variant={variant}>
      {snapshot.error && <CoachError message={snapshot.error} ui={ui} onRetry={() => void client.refresh()} />}
      {manualSetup ? <CoachSetup {...props} />
        : home.profile.onboardingState === "new"
          ? <IntakeFlow {...props} onManual={() => setManualSetup(true)} />
          : <PlanGate
              {...props} timeZone={home.profile.timeZone || "UTC"} onManual={() => setManualSetup(true)}
              renderPlan={(proposals) => <PlanPage {...props} variant="onboarding" proposals={proposals} onStarted={(result) => {
                const parts = [
                  result.skipped.length ? t("coach.plan.skippedNotice", { n: result.skipped.length }) : "",
                  result.reminders.schedule === "unavailable" ? t("coach.plan.scheduleUnavailable") : "",
                ].filter(Boolean);
                if (parts.length) say(parts.join(" "));
              }} />}
            />}
    </div>;
  }

  const reviewCount = home.suggestionCount + (home.reviewDue ? 1 : 0);
  const timeZone = home.profile.timeZone || "UTC";
  const ask = (text: string) => { setDraft(text); setView("today"); setFocusTick((n) => n + 1); };
  const openGoal = (id: string) => { setGoalId(id); setView("goals"); };
  const launch = (plan: RunPlan, start: RunStart) => setRunSession({ plan, start, key: Date.now() });
  const sourcePlan = (row: Parameters<RunLauncher["start"]>[0]): RunPlan | null => {
    const source = runSource(row);
    return source ? buildPlan(source) : null;
  };
  const runner: RunLauncher = {
    paused: (row) => (savedRun && savedRun.itemId === row.id ? savedRun : null),
    start: (row, mode) => {
      const plan = sourcePlan(row);
      if (!plan) return;
      const state = createRun(plan, home.date, Date.now(), mode);
      saveRun(api.projectId, state, Date.now());
      launch(plan, { state });
    },
    resume: (row) => {
      const plan = sourcePlan(row);
      if (!plan || !savedRun) return;
      const now = Date.now();
      const timed = planFor(plan, savedRun).steps[savedRun.index]?.kind === "timed";
      launch(plan, { state: timed ? savedRun : play(savedRun, now) });
    },
    finishNow: (row, outcome) => {
      const plan = sourcePlan(row);
      if (!plan) return;
      const now = Date.now();
      launch(plan, { state: markAllDone(plan, createRun(plan, home.date, now), now), finish: outcome });
    },
  };
  /** `run:<id>:<mode>` starts the same run as Next-up Start / Easy; `today` shows the Today page. */
  const carryOut = (intent: CoachIntent): void => {
    setView("today");
    if (intent.kind === "today") { setRunSession(null); return; }
    const row = feed ? [...feed.earlier, ...feed.timed, ...feed.anytime].find((candidate) => candidate.kind === "routine" && candidate.id === intent.routineId && !candidate.done) : undefined;
    if (!row || !runSource(row)) { say(t("coach.outreach.stale")); return; }
    runner.start(row, intent.mode);
  };
  carry.current = carryOut;
  const leaveRun = (reason: RunExit) => {
    setRunSession(null);
    setRunRevision((n) => n + 1);
    if (reason === "closed" || reason === "undone") void client.refresh();
  };
  const ctx: DayCtx = {
    api, client, ui, timeZone, today: home.date, say, ticks,
    ...(page ? { ask, openGoal, runner, openIntent: (intent: string) => { const parsed = parseCoachIntent(intent); if (parsed) carryOut(parsed); } } : {}),
  };
  const whisper = conversations.data?.whisper;
  const slot: WhisperSlot | null = ticks.latest
    ? { kind: "undo", title: ticks.latest.title, onUndo: () => ticks.undo(ticks.latest!.id) }
    : notice ? { kind: "notice", text: notice }
    : snapshot.error ? { kind: "notice", text: snapshot.error }
    : whisper?.replying ? { kind: "replying", onOpen: () => { void client.openChat(whisper.sessionId); } }
    : whisper ? { kind: "whisper", text: whisper.text, time: formatClockTime(whisper.at, timeZone), onOpen: () => { void client.openChat(whisper.sessionId); } }
    : null;

  const send = async (text: string, clientId: string): Promise<boolean> => {
    const ok = await client.sendToDay(text, home.profile.timeZone, clientId);
    conversations.refresh();
    if (!ok) say(t("coach.day.sendFailed"));
    return ok;
  };
  // One starter send in flight; a repeat of the same text after a failure keeps its id.
  const starter = (text: string) => {
    if (starting) return;
    const id = starterIds.current.get(text) ?? crypto.randomUUID();
    starterIds.current.set(text, id);
    setStarting(true);
    void client.sendToDay(text, home.profile.timeZone, id).then((ok) => {
      if (ok) starterIds.current.delete(text); else say(t("coach.day.sendFailed"));
      conversations.refresh();
    }).finally(() => setStarting(false));
  };

  const today = feed && <TodayFeed ctx={ctx} home={home} feed={feed} variant={variant} friendlyError={friendlyError} proposals={proposals} {...(page ? { onStarter: starter, startersBusy: starting } : {})} {...(page && props.openSheet ? { onOpenSheet: props.openSheet } : {})} />;
  if (!page) {
    return <div className="personal-coach-root coach-workspace" data-variant="side">
      {today}
      {(notice || snapshot.error) && <p className="coach-day-line" role="status">{notice || snapshot.error}</p>}
    </div>;
  }

  if (runSession) {
    return <div className="personal-coach-root coach-workspace" data-variant="page" data-run="">
      <div className="coach-scroll coach-scroll--run">
        <RunView
          key={runSession.key} api={api} ui={ui} projectId={api.projectId} plan={runSession.plan} start={runSession.start}
          onExit={leaveRun} onDiscuss={ask} say={say}
        />
      </div>
    </div>;
  }

  return <div className="personal-coach-root coach-workspace" data-variant="page">
    <WordRow
      view={view}
      reviewCount={reviewCount}
      trailing={props.wordRowTrailing}
      onChange={(next) => { setView(next); if (next !== "goals") setGoalId(null); }}
    />
    <div className="coach-scroll">
      {view === "today" && today}
      {view === "chats" && <ChatsList
        client={client} ui={ui} today={home.date} timeZone={timeZone}
        conversations={conversations.data?.conversations ?? []}
        loaded={conversations.loaded}
        onOpened={conversations.refresh}
      />}
      {view === "plan" && <div className="coach-body">
        {snapshot.error && <CoachError message={snapshot.error} ui={ui} onRetry={() => void client.refresh()} />}
        <PlanPage {...props} variant="tab" onAllGoals={() => setView("goals")} />
      </div>}
      {(view === "goals" || view === "review") && <div className="coach-body">
        {snapshot.error && <CoachError message={snapshot.error} ui={ui} onRetry={() => void client.refresh()} />}
        {view === "goals" && <GoalsPanel {...props} ask={ask} selectedGoalId={goalId} onSelectGoal={setGoalId} />}
        {view === "review" && <ReviewPanel {...props} ask={ask} />}
      </div>}
    </div>
    {(view === "today" || view === "chats") && <div className="coach-dock">
      <Whisper slot={slot} ui={ui} />
      <Composer ui={ui} draft={draft} setDraft={setDraft} inputRef={inputRef} onSend={send} />
    </div>}
  </div>;
}
