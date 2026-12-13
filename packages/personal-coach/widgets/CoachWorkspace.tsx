import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import CoachSetup from "./CoachSetup.tsx";
import GoalsPanel from "./GoalsPanel.tsx";
import ReviewPanel from "./ReviewPanel.tsx";
import { ChatsList } from "./ChatsList.tsx";
import { Composer, Whisper, type WhisperSlot } from "./DayDock.tsx";
import { TodayFeed } from "./TodayFeed.tsx";
import type { DayCtx } from "./ThreadRow.tsx";
import { buildDayFeed, formatClockTime } from "./dayFeed.ts";
import { useCalendarEvents, useConversations, useDayTicks, useNotice, useNow } from "./dayHooks.ts";
import { CoachError, type CoachUiProps } from "./parts.tsx";
import { useCoach } from "./store.ts";
import { t } from "./strings.ts";

export type CoachView = "today" | "goals" | "review" | "chats";

function WordRow({ view, reviewCount, onChange, trailing }: { view: CoachView; reviewCount: number; onChange(next: CoachView): void; trailing?: ReactNode }) {
  const words: Array<[CoachView, string]> = [
    ["today", t("coach.tab.today")],
    ["goals", t("coach.tab.goals")],
    ["review", reviewCount > 0 ? `${t("coach.tab.review")} · ${reviewCount}` : t("coach.tab.review")],
    ["chats", t("coach.tab.chats")],
  ];
  const nav = <nav className="coach-words" aria-label={t("coach.workspace.views")}>
    {words.map(([id, label]) => (
      <a
        key={id}
        href={`#${id}`}
        className="coach-word"
        {...(view === id ? { "aria-current": "page" as const } : {})}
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
}) {
  const { api, client, ui, friendlyError } = props;
  const variant = props.variant ?? "page";
  const snapshot = useCoach(client);
  const [view, setView] = useState<CoachView>("today");
  const [goalId, setGoalId] = useState<string | null>(props.initialGoalId ?? null);
  const [draft, setDraft] = useState("");
  const [focusTick, setFocusTick] = useState(0);
  const [starting, setStarting] = useState(false);
  const starterIds = useRef(new Map<string, string>());
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => { void client.refresh(); }, [client]);
  useEffect(() => { if (focusTick > 0) inputRef.current?.focus(); }, [focusTick]);

  const home = snapshot.home;
  const page = variant === "page";
  const now = useNow();
  const { notice, say } = useNotice();
  const conversations = useConversations(api, page && !!home);
  const events = useCalendarEvents(api, home?.date, home?.calendar?.enabled === true, props.calendarsRevision ?? 0);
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
      <CoachSetup {...props} />
    </div>;
  }

  const reviewCount = home.suggestionCount + (home.reviewDue ? 1 : 0);
  const timeZone = home.profile.timeZone || "UTC";
  const ask = (text: string) => { setDraft(text); setView("today"); setFocusTick((n) => n + 1); };
  const openGoal = (id: string) => { setGoalId(id); setView("goals"); };
  const ctx: DayCtx = {
    api, client, ui, timeZone, today: home.date, say, ticks,
    ...(page ? { ask, openGoal } : {}),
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

  const today = feed && <TodayFeed ctx={ctx} home={home} feed={feed} variant={variant} friendlyError={friendlyError} {...(page ? { onStarter: starter, startersBusy: starting } : {})} {...(page && props.openSheet ? { onOpenSheet: props.openSheet } : {})} />;
  if (!page) {
    return <div className="personal-coach-root coach-workspace" data-variant="side">
      {today}
      {(notice || snapshot.error) && <p className="coach-day-line" role="status">{notice || snapshot.error}</p>}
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
