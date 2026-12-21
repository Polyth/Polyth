import {
  useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type DragEvent, type FormEvent,
} from "react";
import type { AttachmentRef } from "@polyth/contracts";
import { api, type AgentRunAttachmentDto, type ScheduleRunDto, type ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { MarkdownDoc } from "../../../apps/web/src/markdown.tsx";
import { fmtSessionElapsed } from "../../../apps/web/src/format.ts";
import { useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import { useSessionModel, useStore } from "../../../apps/web/src/store.ts";
import { executionPathParts, executionPresentation } from "../../../apps/web/src/execution.ts";
import { quoteForReply } from "../../../apps/web/src/selectionActions.ts";
import type { SelectionCommands } from "../../../apps/web/src/selectionCommands.ts";
import ChatActionButton from "../../../apps/web/src/components/ChatActionButton.tsx";
import SelectionMenu from "../../../apps/web/src/components/SelectionMenu.tsx";
import ActivityTicker, { useTickerKey } from "../../../apps/web/src/components/ActivityTicker.tsx";
import AttachmentPills from "../../../apps/web/src/components/AttachmentPills.tsx";
import { ExecutionIcon } from "../../../apps/web/src/components/ExecutionIcon.tsx";
import {
  Button, GlassDock, Icon, IconButton,
  ChevronDownIcon, ChevronRightIcon, CloseIcon, ExternalLinkIcon, ClockIcon, HistoryIcon, LinkIcon, ReplyIcon, SessionIcon,
  ShieldAlertIcon, StopIcon, TextInput, ThumbsDownIcon, ThumbsUpIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { AgentMark } from "./AgentGlyph.tsx";
import { budgetWords, tokenTotal } from "../src/agentPrompt.ts";
import { withoutOpenFence } from "../src/agentReport.ts";
import { useFold } from "./useFold.ts";
import { newestReportAt, shortDuration, type AgentLive } from "./agentLive.ts";
import { agentName, dropWakeNote, setAsideForNextWake } from "./agentActions.ts";
import { useNow } from "./agentClock.ts";
import { optimistic } from "./agentsStore.ts";
import AgentComposer, { type AgentComposerControl, type AgentMessage, type DroppedFiles } from "./AgentComposer.tsx";
import { leadingQuote } from "./agentQuote.ts";
import AgentAttention from "./AgentAttention.tsx";
import { failureDetail, failureTitle, runCause } from "./agentFailure.ts";
import { formatWake } from "./agentTime.ts";
import {
  carries, continuesInto, conversationDays, dayItems, queues, type ConversationItem, type PendingMessage,
} from "./agentThreads.ts";
import { openByDefault, runArtifacts, segmentOfRun, streamSegments, type StreamSegment } from "./agentStream.ts";
import { ArtifactChips } from "./AgentArtifacts.tsx";
import { runIcon } from "./agentRunIcon.ts";
import { dayHeading, daySpan, timeOf, whenOf } from "./agentDates.ts";

export { conversationDays } from "./agentThreads.ts";
export type { ConversationDay, ConversationItem, ConversationThread } from "./agentThreads.ts";

const UNITS = () => ({ s: tr("agents.unitSeconds"), min: tr("agents.unitMinutes"), h: tr("agents.unitHours") });
/** "1:00 – 1:58 AM": when a run began and ended. */
function spanOf(run: ScheduleRunDto): string {
  if (!run.finishedAt || run.finishedAt - run.startedAt < 60_000) return timeOf(run.startedAt);
  const format = new Intl.DateTimeFormat(getLocale(), { hour: "numeric", minute: "2-digit" });
  try {
    return format.formatRange(run.startedAt, run.finishedAt);
  } catch {
    return `${timeOf(run.startedAt)} – ${timeOf(run.finishedAt)}`;
  }
}

/** How long a finished run took. */
const durationOf = (run: ScheduleRunDto): string | null =>
  run.finishedAt ? shortDuration(run.finishedAt - run.startedAt, UNITS()) : null;

/** Why the run woke, when that is worth a word: a schedule is how an agent
 *  usually wakes, and an answer sits right under the person's own words. */
function wakeLabel(run: ScheduleRunDto): string | null {
  if (run.trigger === "heartbeat") return tr("agents.triggerHeartbeat");
  if (run.trigger === "event") return tr("agents.eventRun");
  if (run.trigger === "manual" && !run.input && !run.attachments?.length) return tr("agents.manualRun");
  return null;
}

type Signal = "alert" | "update" | "failed" | "unknown" | "stopped";
function signalOf(run: ScheduleRunDto): Signal {
  if (run.stopped && run.status !== "ok") return "stopped";
  if (run.status === "failed") return "failed";
  if (run.status === "unknown") return "unknown";
  return run.signal === "alert" ? "alert" : "update";
}

/** The row's mark: what kind of news the run brought. */
type Tone = "alert" | "update" | "quiet" | "failed" | "muted";
function toneOf(run: ScheduleRunDto): Tone {
  const signal = signalOf(run);
  if (signal === "alert" || signal === "failed") return signal;
  if (signal === "unknown" || signal === "stopped") return "muted";
  return run.status === "skipped" || run.signal === "quiet" ? "quiet" : "update";
}


/** Words as they read, without the Markdown around them. */
const plainWords = (text: string): string =>
  text.replace(/^#+\s*/, "").replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();

/** A link the page may open: the web only. */
const webLink = (url: string | undefined): string | undefined =>
  url && /^https?:\/\/[^\s]+$/i.test(url) ? url : undefined;

function headlineOf(run: ScheduleRunDto): string {
  if (run.closing && run.status === "ok") return tr("agents.closingRun");
  if (run.headline) return run.headline;
  // What happened, in plain words; the error itself reads as a detail under them.
  if (run.status === "failed") return failureTitle(run);
  if (run.status === "unknown") return tr("agents.runUnknown");
  const first = run.summary?.split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "").trim();
  return first || tr("agents.runOk");
}

/** The files of a message as read-only pills. */
const pillsOf = (files: readonly AgentRunAttachmentDto[], key: string): AttachmentRef[] =>
  files.map((file, index) => ({
    id: `${key}-${index}`,
    name: file.name,
    mime: file.mime,
    size: file.size,
    ...(file.kind ? { kind: file.kind } : {}),
    ...(file.path ? { path: file.path } : {}),
  }));

// ---- pieces ------------------------------------------------------------------------

type OnFeedback = (runId: string, verdict: "up" | "down" | null, note?: string) => Promise<void>;

/** A run's feedback: the verdict buttons and the note a "not useful" asks for.
 *  The buttons go where the card has room; the note always under the report. */
function useFeedback(run: ScheduleRunDto, onFeedback: OnFeedback) {
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState(run.feedback?.note ?? "");
  const [busy, setBusy] = useState(false);
  const send = async (next: "up" | "down" | null, text?: string) => {
    setBusy(true);
    try { await onFeedback(run.runId, next, text); } finally { setBusy(false); }
  };
  return { verdict: run.feedback?.verdict, delivered: !!run.feedback?.delivered, noteOpen, setNoteOpen, note, setNote, busy, send };
}
type FeedbackState = ReturnType<typeof useFeedback>;

function FeedbackButtons({ feedback }: { feedback: FeedbackState }) {
  const { verdict, busy, send, setNoteOpen } = feedback;
  return (
    // A given verdict stays in view; the buttons otherwise wait for a hover.
    <span className="agent-report-actions" data-verdict={verdict}>
      <ChatActionButton
        icon={ThumbsUpIcon}
        label={tr("agents.useful")}
        pressed={verdict === "up"}
        disabled={busy}
        onClick={() => void send(verdict === "up" ? null : "up")}
      />
      <ChatActionButton
        icon={ThumbsDownIcon}
        label={tr("agents.notUseful")}
        pressed={verdict === "down"}
        disabled={busy}
        onClick={() => {
          if (verdict === "down") {
            setNoteOpen(false);
            void send(null);
          } else {
            setNoteOpen(true);
            void send("down");
          }
        }}
      />
      {verdict && (
        <span className="agent-report-heard">
          {feedback.delivered ? tr("agents.feedbackHeard") : tr("agents.feedbackPending")}
        </span>
      )}
    </span>
  );
}

function FeedbackNote({ feedback }: { feedback: FeedbackState }) {
  const { note, setNote, busy, send, setNoteOpen } = feedback;
  return (
    <form
      className="agent-report-note"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void send("down", note.trim() || undefined).then(() => setNoteOpen(false));
      }}
    >
      <TextInput
        uiSize="sm"
        value={note}
        maxLength={500}
        aria-label={tr("agents.feedbackPlaceholder")}
        placeholder={tr("agents.feedbackPlaceholder")}
        onChange={(event) => setNote(event.target.value)}
      />
      <Button size="sm" type="submit" disabled={busy}>{tr("agents.feedbackSave")}</Button>
    </form>
  );
}

/** "273K tokens · $6.26": what a run cost, said briefly (its length is on
 *  the report's first line). */
function runFacts(run: ScheduleRunDto): string {
  const tokens = tokenTotal(run.tokens);
  const locale = getLocale();
  const count = tokens >= 10_000
    ? new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: tokens >= 1_000_000 ? 1 : 0 }).format(tokens)
    : tokens.toLocaleString(locale);
  return [
    tokens > 0 ? tr("agents.tokensValue", { count }) : null,
    run.cost !== undefined && run.cost > 0 ? `$${run.cost.toFixed(run.cost < 0.1 ? 3 : 2)}` : null,
  ].filter(Boolean).join(" · ");
}

/** A report's opening paragraph, shown under its headline, and the rest,
 *  shown on request. A body that opens with a heading, list, table, quote or
 *  code has no lead: all of it is the rest. A bold opening sentence (most
 *  often the headline said again) reads as plain prose in the lead. */
export function reportLead(body: string): { lead: string; rest: string } {
  const text = body.trim();
  const gap = /\n[ \t]*\n/.exec(text);
  const first = gap ? text.slice(0, gap.index) : text;
  const rest = gap ? text.slice(gap.index + gap[0].length).trim() : "";
  const fences = first.match(/^\s*(```|~~~)/gm)?.length ?? 0;
  if (!first || fences % 2 === 1 || /^\s*(#|\||```|~~~|>|[-*+]\s|\d+[.)]\s)/.test(first)) return { lead: "", rest: text };
  const plain = first.replace(/^\*\*([^*\n]+)\*\*/, "$1").replace(/^__([^_\n]+)__/, "$1");
  // A bold numbered label ("**1. Verdict:** …") opens the report's first
  // section; without its bold it must not turn into a list.
  return { lead: plain !== first ? plain.replace(/^\d+[.)]\s+/, "") : plain, rest };
}

/** What only the person can do, from the report's "Needs you" lines: the
 *  words lead, the way to do it sits at the row's end. */
function Needs({ needs }: { needs: NonNullable<ScheduleRunDto["needs"]> }) {
  // What still waits is listed once, above the conversation, with the way to
  // do it. Here the report only keeps the record of what it asked, and of
  // what became of it.
  return (
    <section className="agent-needs" aria-label={tr("agents.askedYou")}>
      <h4 className="agent-needs-label">{tr("agents.askedYou")}</h4>
      <ul className="agent-needs-list">
        {needs.map((need, index) => {
          const url = webLink(need.url);
          return (
            <li key={`${index}-${need.text}`} className="agent-need" data-done={need.done ? need.done.by : undefined}>
              <span className="agent-need-words">
                <span className="agent-need-text">
                  {url ? <a href={url} target="_blank" rel="noopener noreferrer">{need.text}</a> : need.text}
                </span>
                {need.done && (
                  <span className="agent-need-state">
                    {need.done.by === "agent"
                      ? tr("agents.need.closedByAgent")
                      : tr(need.done.answer === "yes" ? "agents.need.approve" : need.done.answer === "no" ? "agents.need.decline" : "agents.need.done")}
                  </span>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** How the run went, in its own passing words and its waits: the full
 *  report's account of a run that took a while. */
function Timeline({ moments }: { moments: NonNullable<ScheduleRunDto["timeline"]> }) {
  return (
    <section className="agent-steps" aria-label={tr("agents.howItWent")}>
      <h4 className="agent-report-notes-label">{tr("agents.howItWent")}</h4>
      <ol className="agent-steps-list">
        {moments.map((moment, index) => (
          <li key={`${moment.at}-${index}`} data-kind={moment.kind}>
            <time dateTime={new Date(moment.at).toISOString()}>{timeOf(moment.at)}</time>
            <span className="agent-steps-text">
              {moment.kind === "resume" ? (
                <span className="agent-steps-wait">{tr("agents.steps.resumed")}</span>
              ) : moment.kind === "wait" ? (
                <>
                  <span className="agent-steps-wait">
                    {moment.until
                      ? tr("agents.waitedValue", { duration: shortDuration(moment.until - moment.at, UNITS()) })
                      : tr("agents.waitedOpen")}
                  </span>
                  {moment.text && <> · {moment.text}</>}
                </>
              ) : moment.text}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** What a report says, as the page shows it. A report kept before reports were
 *  cut whole may end inside a code block: it ends where its last whole part
 *  does, and "…" says there was more. */
function shownSummary(summary: string | undefined): string {
  const text = summary?.trim() ?? "";
  const whole = withoutOpenFence(text);
  if (whole === text) return text;
  return whole ? `${whole}\n\n…` : "";
}

/** Who speaks: the agent's mark and name, and the one word a run with news
 *  says about itself. `spoken`: the word is read out here (a row says it in
 *  its own hidden words instead). */
function Byline({ task, signal, word, spoken }: {
  task: ScheduleTaskDto;
  signal: Signal;
  word?: string | null;
  spoken?: boolean;
}) {
  return (
    <span className="agent-byline">
      <AgentMark icon={task.icon} color={task.color} working={false} size="sm" />
      <span className="agent-byline-name">{agentName(task)}</span>
      {word && (
        <span className="agent-report-signal" data-signal={signal} {...(spoken ? {} : { "aria-hidden": true })}>{word}</span>
      )}
    </span>
  );
}

/** What a run said, as a message from the agent: who speaks and when, its
 *  headline, then its words, what it produced and what only the person can
 *  do. Everything about how the run went (what started it, its steps, what
 *  it cost, the error as the system said it, its passing words, its notes
 *  and its session) waits behind one quiet "Details" line. A report read
 *  before, with newer ones after it, folds into one row; an answer to the
 *  person's words never folds. `focus` opens it (a jump to this run). */
function Report({ host, task, run, compact, focus, latest, dated, onFeedback, onOpenSession }: {
  host?: WebPackageHost;
  task: ScheduleTaskDto;
  run: ScheduleRunDto;
  compact?: boolean;
  focus?: number;
  /** The newest report on the page: on touch, the one that offers feedback. */
  latest?: boolean;
  dated?: boolean;
  onFeedback: OnFeedback;
  onOpenSession?: (sessionId: string) => void;
}) {
  const card = useFold(!compact);
  const more = useFold(false);
  const moreLink = useRef<HTMLButtonElement>(null);
  const id = useId();
  const reply = !!(run.input || run.attachments?.length);
  // A jump here opens the report.
  useEffect(() => {
    if (focus) card.toggle(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);
  const feedback = useFeedback(run, onFeedback);
  const signal = signalOf(run);
  const tone = toneOf(run);
  const failed = run.status === "failed";
  const headline = headlineOf(run);
  // An answer has a headline only when the agent gave one (or it did not finish).
  const titled = !reply || !!run.headline || failed;
  const body = shownSummary(run.summary);
  // A headline taken from the body's first line is never said twice.
  const firstLine = body.split("\n")[0] ?? "";
  const said = plainWords(headline).replace(/…$/, "");
  const repeats = titled && !!said
    && (plainWords(firstLine) === said || (headline.endsWith("…") && plainWords(firstLine).startsWith(said)));
  const shownBody = repeats ? body.split("\n").slice(1).join("\n").trim() : body;
  const { lead } = reportLead(shownBody);
  const facts = runFacts(run);
  const notes = run.remembered ?? [];
  const moments = run.timeline ?? [];
  const wake = wakeLabel(run);
  const duration = durationOf(run);
  const at = new Date(run.startedAt).toISOString();
  const markdown = (text: string, part: string) => (
    <div className={`msg assistant agent-report-body agent-report-${part}`}>
      <div className="bubble">
        <MarkdownDoc
          text={text}
          keyBase={`agent-${run.runId}-${part}`}
          resourceContext={{ projectId: task.projectId, sessionId: run.sessionId ?? null }}
        />
      </div>
    </div>
  );

  // What started the run and how it got here: a detail, never the message.
  const origin = [
    wake ? <span key="wake" className="agent-report-wake">{wake}</span>
      : run.trigger === "schedule" ? <span key="wake">{tr("agents.chat.bySchedule")}</span>
        : run.trigger === "manual" ? <span key="wake">{tr("agents.chat.byMessage")}</span> : null,
    run.late ? <span key="late" className="agent-report-wake">{tr("agents.lateRun")}</span> : null,
    run.backup ? <span key="backup" className="agent-report-wake">{tr("agents.ranOnBackupValue", { count: run.backup })}</span> : null,
    // It got here on its own after a cut, or by the person's word in its session.
    run.resumed && run.status === "ok" ? <span key="resumed" className="agent-report-wake">{tr("agents.run.resumedValue", { count: run.resumed })}</span> : null,
    run.steered ? <span key="steered" className="agent-report-wake">{tr("agents.run.steered")}</span> : null,
  ].filter(Boolean);
  // A run that did not finish has no report: its last words are where it
  // was, said as that; why it ended comes first, and what happens next last.
  const why = failed ? failureDetail(run) : "";
  const reached = failed ? plainWords(lead || shownBody.split("\n").find((line) => line.trim()) || "") : "";
  const cause = runCause(run);
  const retries = failed && latest && cause !== "person" && cause !== "route" && cause !== "approval"
    && !task.tripped && task.enabled && !task.manualOnly && typeof task.nextRunAt === "number"
    ? tr("agents.fail.nextWakeValue", { when: formatWake(task.nextRunAt) })
    : "";
  // The error as the system said it, when the plain sentence above reworded it.
  const rawError = failed && run.error && run.error.trim() !== why.trim() ? run.error.trim() : "";
  // The whole run (every step, the whole message) is in its session.
  const session = run.sessionId && onOpenSession ? run.sessionId : undefined;
  const needs = run.status === "ok" ? run.needs ?? [] : [];
  // The raw event lines are the agent's prompt, not its report: a run with a
  // session keeps them there (Open session). Only a run that never got one
  // (a dropped or skipped wake) shows them, as the one trace of what came in.
  const events = session ? [] : run.events ?? [];
  const eventsList = run.note || events.length || run.carried?.length || run.setAside?.length;
  const restId = `${id}-rest`;
  const artifacts = runArtifacts(run).length;
  // Alerts and failures say so in words too, for a reader who cannot see the mark.
  const word = signal === "alert" ? tr("agents.signalAlert") : signal === "failed" ? tr("agents.runFailed") : null;
  // Beside the name the word is news: a failure's own headline already says it.
  const bylineWord = signal === "failed" && !run.headline ? null : word;

  const details = more.present && (
    <div ref={more.region} id={restId} className="agent-fold agent-report-rest">
      <dl className="agent-run-facts">
        {origin.length > 0 && (
          <div>
            <dt>{tr("agents.chat.startedBy")}</dt>
            <dd className="agent-run-origin">{origin}</dd>
          </div>
        )}
        {run.steps ? (
          <div>
            <dt>{tr("agents.chat.steps")}</dt>
            <dd>{run.steps.toLocaleString(getLocale())}</dd>
          </div>
        ) : null}
        {facts && (
          <div>
            <dt>{tr("agents.chat.usage")}</dt>
            <dd className="agent-report-facts">{facts}</dd>
          </div>
        )}
      </dl>
      {rawError && (
        <section className="agent-run-raw" aria-label={tr("agents.chat.rawError")}>
          <h4 className="agent-report-notes-label">{tr("agents.chat.rawError")}</h4>
          <pre>{rawError}</pre>
        </section>
      )}
      {eventsList ? (
        <ul className="agent-report-events">
          {/* What this wake was asked for, and what a conversation kept for the next one. */}
          {run.carried?.map((note) => (
            <li key={note.id} className="agent-report-wake-note" title={note.text}>{tr("agents.carriedValue", { text: note.text })}</li>
          ))}
          {run.setAside?.map((text) => (
            <li key={text} className="agent-report-wake-note" title={text}>{tr("agents.setAsideValue", { text })}</li>
          ))}
          {/* The wake script's words, which may quote event data: what woke
              the agent, never the person speaking. */}
          {run.note && <li className="agent-report-wake-note" title={run.note}>{tr("agents.wakeNoteValue", { note: run.note })}</li>}
          {events.slice(0, 3).map((line, index) => <li key={index}>{line}</li>)}
          {events.length > 3 && <li>{tr("agents.moreEventsValue", { count: events.length - 3 })}</li>}
        </ul>
      ) : null}
      {moments.length > 0 && <Timeline moments={moments} />}
      {notes.length > 0 && (
        <section className="agent-report-notes" aria-label={tr("agents.remembered")}>
          <h4 className="agent-report-notes-label">{tr("agents.remembered")}</h4>
          <ul>{notes.map((note) => <li key={note}>{note}</li>)}</ul>
        </section>
      )}
      {session && (
        <button type="button" className="agent-report-more agent-run-session" onClick={() => onOpenSession!(session)}>
          {tr("agents.openSession")}
          <Icon icon={ChevronRightIcon} size="sm" className="agent-report-session-arrow" />
        </button>
      )}
    </div>
  );
  const content = (
    <>
      {failed ? (
        <>
          {why && <p className="agent-report-error">{why}</p>}
          {reached && (
            <p className="agent-report-reached">
              <span className="agent-report-reached-label">{tr("agents.fail.reached")}</span>
              <span className="agent-report-reached-words">{reached}</span>
            </p>
          )}
          {retries && <p className="agent-report-next">{retries}</p>}
        </>
      ) : shownBody && markdown(shownBody, "full")}
      {run.error && !failed && signal !== "stopped" && <p className="agent-report-error">{run.error}</p>}
      <ArtifactChips {...(host ? { host } : {})} task={task} run={run} />
      {needs.length > 0 && <Needs needs={needs} />}
      <footer className="agent-report-foot">
        <button
          ref={moreLink}
          type="button"
          className="agent-run-work-toggle"
          aria-expanded={more.open}
          {...(more.present ? { "aria-controls": restId } : {})}
          onClick={() => more.toggle(!more.open, more.open ? moreLink.current : null)}
        >
          <Icon icon={more.open ? ChevronDownIcon : ChevronRightIcon} size="sm" />
          <span>{[tr("agents.chat.details"), duration].filter(Boolean).join(" · ")}</span>
        </button>
        {(run.status === "ok" || session) && (
          <span className="agent-report-tools">
            {run.status === "ok" && <FeedbackButtons feedback={feedback} />}
            {session && (
              <ChatActionButton
                icon={SessionIcon}
                className="agent-report-session"
                label={tr("agents.openSession")}
                onClick={() => onOpenSession!(session)}
              />
            )}
          </span>
        )}
      </footer>
      {details}
      {feedback.noteOpen && <FeedbackNote feedback={feedback} />}
    </>
  );

  // The person's words were above: the answer reads as the conversation does.
  if (reply) {
    return (
      <li className="agent-turn agent-report agent-reply" data-signal={signal} data-run={run.runId} data-latest={latest || undefined}>
        <div className="agent-run-head">
          <Byline task={task} signal={signal} word={bylineWord} spoken />
          <time className="agent-run-when" dateTime={new Date(run.finishedAt ?? run.startedAt).toISOString()}>
            {timeOf(run.finishedAt ?? run.startedAt)}
          </time>
        </div>
        {/* The report's headline stands above its words (the agent is told so). */}
        {titled && <p className="agent-reply-headline">{headline}</p>}
        {content}
      </li>
    );
  }

  const cardId = `${id}-card`;
  const gist = !card.open ? plainWords((failed ? reached : shownBody).split("\n").find((line) => line.trim()) ?? "").slice(0, 160) : "";
  return (
    <li
      className="agent-turn agent-report agent-run"
      data-signal={signal}
      data-tone={tone}
      data-open={card.present || undefined}
      data-run={run.runId}
      data-latest={latest || undefined}
    >
      {/* Folded: one line of the ledger. Open: the message's head, and the
          way to fold it again. */}
      <button
        type="button"
        className="agent-run-row"
        aria-expanded={card.open}
        {...(card.present ? { "aria-controls": cardId } : {})}
        onClick={() => card.toggle(!card.open)}
      >
        {card.open
          ? <Byline task={task} signal={signal} word={bylineWord} />
          : <Icon icon={runIcon(run)} size="sm" className="agent-run-icon" />}
        <span className="agent-run-text">
          {word && <span className="agent-sr">{word}: </span>}
          <span className="agent-run-headline">{headline}</span>
          {gist && <span className="agent-run-gist">{" — "}{gist}</span>}
        </span>
        {artifacts > 0 && !card.open && (
          <span className="agent-run-clip" aria-label={tr("agents.artifactsCountValue", { count: artifacts })}>
            <Icon icon={LinkIcon} size="sm" />{artifacts}
          </span>
        )}
        <time className="agent-run-when" dateTime={at}>{dated ? whenOf(run.startedAt) : card.open ? spanOf(run) : timeOf(run.startedAt)}</time>
        <Icon icon={card.open ? ChevronDownIcon : ChevronRightIcon} size="sm" className="agent-run-chev" />
      </button>
      {card.present && (
        <div ref={card.region} id={cardId} className="agent-fold agent-run-card">
          {content}
        </div>
      )}
    </li>
  );
}

function YouBubble({ id, text, at, pending, attachments, attachmentCount }: {
  id: string;
  text: string;
  at: number;
  pending?: "sending" | "queued";
  attachments?: readonly AgentRunAttachmentDto[];
  attachmentCount?: number;
}) {
  const meta = pending === "sending" ? tr("agents.sending")
    : pending === "queued" ? tr("agents.queuedAfterRun")
      : timeOf(at);
  // Words quoted from the conversation read as a quote, as they did in the box.
  const quoted = leadingQuote(text);
  return (
    <li className="agent-turn msg user agent-you" data-pending={pending}>
      {text && (
        <div className="bubble" dir="auto">
          {quoted ? (
            <>
              <blockquote className="agent-you-quote" dir="auto">{quoted.quote}</blockquote>
              {quoted.rest}
            </>
          ) : text}
        </div>
      )}
      {attachments?.length ? (
        <div className="agent-you-files"><AttachmentPills attachments={pillsOf(attachments, id)} /></div>
      ) : attachmentCount ? (
        <span className="agent-you-meta">{tr("agents.filesCountValue", { count: attachmentCount })}</span>
      ) : null}
      <span className="agent-you-meta">{meta}</span>
    </li>
  );
}

/** Quiet checks and skipped wakes: one row in the quietest ink. A lone check
 *  reads as its own headline and length; several fold into a count and the
 *  hours they span, and open into their list under the row. A skipped wake
 *  took no time worth a figure. */
function QuietFold({ runs, dated }: { runs: ScheduleRunDto[]; dated?: boolean }) {
  const fold = useFold(false);
  const listId = `${useId()}-list`;
  const first = runs[0]!;
  const last = runs.at(-1)!;
  const skipped = runs.filter((run) => run.status === "skipped").length;
  const checks = runs.length - skipped;
  // Reports that only asked again for what already waits are filed here too.
  const repeated = runs.filter((run) => run.repeat).length;
  const lone = runs.length === 1;
  const words = (run: ScheduleRunDto) => run.status === "skipped"
    ? (run.error ? budgetWords(run.error) : tr("agents.runSkipped"))
    : run.headline || run.summary?.split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "").trim() || tr("agents.signalQuiet");
  const label = lone ? words(first) : [
    checks ? tr("agents.quietChecksValue", { count: checks }) : "",
    repeated ? tr("agents.repeatedCountValue", { count: repeated }) : "",
    skipped ? tr("agents.skippedCountValue", { count: skipped }) : "",
  ].filter(Boolean).join(" · ");
  const end = !lone ? `${timeOf(first.startedAt)} – ${timeOf(last.startedAt)}` : null;
  const at = new Date(first.startedAt).toISOString();
  const ids = runs.map((run) => run.runId).join(" ");
  const row = (
    <>
      <Icon icon={runIcon(first)} size="sm" className="agent-run-icon" />
      <span className="agent-quiet-label">{label}</span>
      <time className="agent-run-when" dateTime={at}>
        {dated ? `${whenOf(first.startedAt)}${lone ? "" : ` · ${end ?? ""}`}` : lone ? timeOf(first.startedAt) : end}
      </time>
      {!lone && <Icon icon={fold.open ? ChevronDownIcon : ChevronRightIcon} size="sm" className="agent-run-chev" />}
    </>
  );
  // A lone check has nothing more to open.
  if (lone) return <li className="agent-turn agent-quiet" data-run={ids}><div className="agent-quiet-toggle" data-static="">{row}</div></li>;
  return (
    <li className="agent-turn agent-quiet" data-run={ids} data-open={fold.present || undefined}>
      <button
        type="button"
        className="agent-quiet-toggle"
        aria-expanded={fold.open}
        {...(fold.present ? { "aria-controls": listId } : {})}
        onClick={() => fold.toggle(!fold.open)}
      >
        {row}
      </button>
      {fold.present && (
        <div ref={fold.region} id={listId} className="agent-fold">
          <ol className="agent-quiet-list">
            {runs.map((run) => (
              <li key={run.runId}>
                <span>{words(run)}</span>
                <time dateTime={new Date(run.startedAt).toISOString()}>{timeOf(run.startedAt)}</time>
              </li>
            ))}
          </ol>
        </div>
      )}
    </li>
  );
}

/** One step's words, as the chat's live line says them. */
function StepWords({ run, projectRoot }: { run: ScheduleRunDto; projectRoot: string | null }) {
  const activity = run.activity;
  if (run.background) {
    // What it waits on, in the agent's words (data): its own descriptions.
    const what = run.background.tasks.join(" · ") || tr("agents.backgroundWork");
    return (
      <span className="agent-live-step">
        <span className="agent-live-glyph" aria-hidden="true"><Icon icon={ClockIcon} size="sm" /></span>
        <strong className="agent-live-wait">{what}</strong>
      </span>
    );
  }
  if (!activity) {
    return <span className="agent-live-step"><strong>{run.sessionId ? tr("agents.liveStarting") : tr("agents.liveWaitingTurn")}</strong></span>;
  }
  if (activity.kind === "tool" && activity.tool) {
    const presentation = executionPresentation({ tool: activity.tool, input: activity.input ?? {} });
    const parts = presentation.path ? executionPathParts(presentation.path, projectRoot) : undefined;
    const title = parts?.filename ?? presentation.label;
    const preview = parts ? [presentation.label, parts.directory].filter(Boolean).join(" · ") : presentation.preview;
    return (
      <span className="agent-live-step">
        <span className="agent-live-glyph" aria-hidden="true"><ExecutionIcon glyph={presentation.glyph} /></span>
        <strong>{title}</strong>
        {preview && <span className="agent-live-preview">{preview}</span>}
      </span>
    );
  }
  return (
    <span className="agent-live-step">
      <strong>{activity.kind === "thinking" ? tr("agents.liveThinking") : tr("agents.liveWriting")}</strong>
      {activity.text && <span className="agent-live-preview">{activity.text}</span>}
    </span>
  );
}

/** The run working now, at the end of its conversation: what it is doing,
 *  step by step, and for how long. */
function LiveTurn({ agent, run, onOpenSession, onStop }: {
  agent: ScheduleTaskDto;
  run: ScheduleRunDto;
  onOpenSession?: (sessionId: string) => void;
  onStop?: () => Promise<void>;
}) {
  const [stopping, setStopping] = useState(false);
  const now = useNow(true);
  const projectRoot = useStore((state) => state.projectRegistry.projects.find((project) => project.id === agent.projectId)?.path ?? null);
  // One step keeps its line while its words grow; only a new step rises in.
  // A wait is a step of its own.
  const stepKey = run.background ? `wait:${run.background.since}`
    : run.activity ? `${run.activity.kind}:${run.activity.id ?? run.activity.at}` : "start";
  // Words of the last few lines, so a line that is leaving keeps its own.
  const lines = useRef(new Map<string, ScheduleRunDto>());
  lines.current.set(stepKey, run);
  if (lines.current.size > 4) lines.current.delete(lines.current.keys().next().value!);
  const ticker = useTickerKey(stepKey);
  const elapsed = Math.max(0, (now || Date.now()) - run.startedAt);
  const wait = run.background;
  // While it waits, the agent's last words say what comes next.
  const said = wait && run.activity?.kind === "text" ? run.activity.text : undefined;
  return (
    <li
      className="agent-turn agent-live"
      data-run={run.runId}
      data-waiting={wait ? "" : undefined}
      aria-label={tr("agents.workingForValue", { duration: shortDuration(elapsed, UNITS()) })}
    >
      {/* Who works and for how long, as a message's head; the stop at its end. */}
      <div className="agent-run-head">
        <span className="agent-byline">
          <AgentMark icon={agent.icon} color={agent.color} working size="sm" />
          <span className="agent-byline-name">{agentName(agent)}</span>
          <span className="agent-live-state">
            {wait
              ? tr("agents.waitingSoFarValue", { duration: shortDuration(Math.max(0, (now || Date.now()) - wait.since), UNITS()) })
              : tr("agents.workingNow")}
          </span>
          <span className="agent-live-time">{fmtSessionElapsed(elapsed)}</span>
        </span>
        {onStop && (
          <button
            type="button"
            className="agent-live-stop"
            disabled={stopping}
            onClick={() => {
              setStopping(true);
              void onStop().finally(() => setStopping(false));
            }}
          >
            <Icon icon={StopIcon} size="sm" />
            {tr("agents.stop")}
          </button>
        )}
      </div>
      <div className="agent-live-line">
        <ActivityTicker
          ticker={ticker}
          render={(key) => <StepWords run={lines.current.get(key) ?? run} projectRoot={projectRoot} />}
        />
      </div>
      {said && <p className="agent-live-said">{said}</p>}
      {(run.steps || (run.sessionId && onOpenSession)) && (
        <div className="agent-live-meta">
          {run.steps ? <span className="agent-live-steps">{tr("agents.stepsValue", { count: run.steps })}</span> : null}
          {run.sessionId && onOpenSession && (
            <button type="button" className="agent-live-open" onClick={() => onOpenSession(run.sessionId!)}>
              {tr("agents.watchInSession")}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

const FRESH_KEYS: Partial<Record<string, Parameters<typeof tr>[0]>> = {
  asked: "agents.freshAsked",
  idle: "agents.freshIdle",
  "instructions-changed": "agents.freshInstructions",
  "context-full": "agents.freshContextFull",
  compacted: "agents.freshCompacted",
  unavailable: "agents.freshUnavailable",
  closed: "agents.freshClosed",
  "topic-changed": "agents.freshTopicChanged",
};

type WaitingRequest = NonNullable<ScheduleRunDto["waiting"]>[number];

/** The permission requests of each run; a run's session shows them on one card. */
function permissionRuns(waiting: AgentLive["waiting"]): Array<{ run: ScheduleRunDto; requests: WaitingRequest[] }> {
  const runs = new Map<string, { run: ScheduleRunDto; requests: WaitingRequest[] }>();
  for (const { run, request } of waiting) {
    if (request.kind !== "permission") continue;
    const entry = runs.get(run.runId) ?? { run, requests: [] };
    entry.requests.push(request);
    runs.set(run.runId, entry);
  }
  return [...runs.values()];
}

/** How long a request has waited, and what the agent's policy does about it. */
function waitLine(task: ScheduleTaskDto, request: WaitingRequest, now: number): string {
  const policy = task.approvals && task.approvals.onTimeout !== "wait"
    ? tr(task.approvals.onTimeout === "reject" ? "agents.deniesAtValue" : "agents.stopsAtValue", {
      time: timeOf(request.since + task.approvals.timeoutMinutes * 60_000),
    })
    : "";
  return `${tr("agents.waitingForValue", { duration: shortDuration(now - request.since, UNITS()) })}${policy ? ` · ${policy}` : ""}`;
}

/** A question the run waits on; it is answered in its session. */
/** What waits for the agent's next wake: the person's requests and those the
 *  agent set aside from a conversation, each one the person may take back. */
function WakeNotes({ task }: { task: ScheduleTaskDto }) {
  const notes = task.nextWake ?? [];
  if (!notes.length) return null;
  const scheduled = task.enabled && !task.manualOnly && typeof task.nextRunAt === "number";
  return (
    <GlassDock className="agent-request agent-next-wake" role="group" aria-label={tr("agents.nextWakeTitle")}>
      <div className="agent-request-head">
        <span className="agent-request-icon" aria-hidden="true"><Icon icon={ClockIcon} size="sm" /></span>
        <span className="agent-request-heading">
          <span className="agent-request-title">{tr("agents.nextWakeTitle")}</span>
          <span className="agent-request-when">
            {scheduled ? formatWake(task.nextRunAt!) : tr("agents.nextWakeUnscheduled")}
          </span>
        </span>
      </div>
      <ul className="agent-next-wake-list">
        {notes.map((note) => (
          <li key={note.id} className="agent-next-wake-item">
            <span className="agent-next-wake-text">
              {note.text}
              {note.by === "agent" && <span className="agent-next-wake-by">{tr("agents.nextWakeByAgent")}</span>}
            </span>
            <IconButton
              icon={CloseIcon}
              size="sm"
              className="agent-next-wake-drop"
              label={tr("agents.nextWakeDrop")}
              onClick={() => void dropWakeNote(task, note.id)}
            />
          </li>
        ))}
      </ul>
    </GlassDock>
  );
}

function QuestionCard({ task, run, request, onOpenSession }: {
  task: ScheduleTaskDto;
  run: ScheduleRunDto;
  request: WaitingRequest;
  onOpenSession?: (sessionId: string) => void;
}) {
  const now = useNow(true);
  return (
    <GlassDock className="agent-request" role="group" aria-label={tr("agents.requestQuestion")}>
      <div className="agent-request-head">
        <span className="agent-request-icon" aria-hidden="true"><Icon icon={ShieldAlertIcon} size="sm" /></span>
        <span className="agent-request-heading">
          <span className="agent-request-title">{tr("agents.asksYou")}</span>
          <span className="agent-request-when">{waitLine(task, request, now)}</span>
        </span>
        {run.sessionId && onOpenSession && (
          <ChatActionButton
            icon={ExternalLinkIcon}
            className="agent-request-open"
            label={tr("agents.answerInSession")}
            onClick={() => onOpenSession(run.sessionId!)}
          />
        )}
      </div>
      <p className="agent-request-question">{request.title}</p>
      {run.sessionId && onOpenSession && (
        <div className="agent-request-actions">
          <Button size="sm" variant="primary" onClick={() => onOpenSession(run.sessionId!)}>{tr("agents.answerInSession")}</Button>
        </div>
      )}
    </GlassDock>
  );
}

/** The run's permission requests: the card every chat shows, under a line with
 *  what only the agent's page knows. That line and its way into the session stay
 *  when the session's events cannot be read here. */
function PermissionRequests({ host, task, run, requests, onOpenSession }: {
  host?: WebPackageHost;
  task: ScheduleTaskDto;
  run: ScheduleRunDto;
  requests: readonly WaitingRequest[];
  onOpenSession?: (sessionId: string) => void;
}) {
  const now = useNow(true);
  const requestIds = requests.map((request) => request.requestId);
  // The run's record trails the session: a decided request says so here first.
  const model = useSessionModel(run.sessionId!);
  const open = requests.find((request) => model.permissions.find((known) => known.requestId === request.requestId)?.status !== "resolved");
  return (
    <div className="agent-permission" role="group" aria-label={tr("agents.requestPermission")}>
      {open && (
        <div className="agent-permission-wait">
          <span className="agent-request-when">{waitLine(task, open, now)}</span>
          {onOpenSession && (
            <ChatActionButton
              icon={ExternalLinkIcon}
              className="agent-request-open"
              label={tr("agents.openSession")}
              onClick={() => onOpenSession(run.sessionId!)}
            />
          )}
        </div>
      )}
      {host && <host.ui.Slot slot="session.permission.requests" context={{ sessionId: run.sessionId, requestIds }} />}
    </div>
  );
}

interface StreamProps {
  host?: WebPackageHost;
  agent: ScheduleTaskDto;
  /** The key of the newest report on the page. */
  latest?: string;
  /** A jump to this run: it opens. */
  focus?: { runId: string; nonce: number };
  onOpenSession?: (sessionId: string) => void;
  onFeedback: OnFeedback;
  onStop: () => Promise<void>;
}

/** One day's entries in order. */
function DayItems({ items, host, agent, latest, focus, onOpenSession, onFeedback, onStop }: StreamProps & { items: ConversationItem[] }) {
  return (
    <ol className="agent-thread-items">
      {items.map((item) => {
        if (item.kind === "new") {
          // No rule: the page opens here, and a reader of the page hears it.
          return <li key={item.key} className="agent-turn agent-new" role="separator" aria-label={tr("agents.newBadge")} />;
        }
        if (item.kind === "you") {
          return (
            <YouBubble
              key={item.key}
              id={item.key}
              text={item.text}
              at={item.at}
              {...(item.pending ? { pending: item.pending } : {})}
              {...(item.attachments ? { attachments: item.attachments } : {})}
              {...(item.attachmentCount ? { attachmentCount: item.attachmentCount } : {})}
            />
          );
        }
        if (item.kind === "quiet") return <QuietFold key={item.key} runs={item.runs} />;
        if (item.kind === "live") {
          return <LiveTurn key={item.key} agent={agent} run={item.run} onStop={onStop} {...(onOpenSession ? { onOpenSession } : {})} />;
        }
        return (
          <Report
            key={item.key}
            {...(host ? { host } : {})}
            task={agent}
            run={item.run}
            compact={!!item.compact}
            {...(focus?.runId === item.run.runId ? { focus: focus.nonce } : {})}
            latest={item.key === latest}
            {...(onOpenSession ? { onOpenSession } : {})}
            onFeedback={onFeedback}
          />
        );
      })}
    </ol>
  );
}

/** A part of the stream: a conversation, or a span of lone wakes. Folded it
 *  is one line (what it was about, its days, how much happened, its newest
 *  news); open, its days follow. `headless`: the whole stream is this one
 *  part, so nothing needs naming. */
function SegmentView({ segment, open, headless, ongoing, onToggle, onContinue, ...props }: StreamProps & {
  segment: StreamSegment;
  open: boolean;
  headless?: boolean;
  /** The person's next message goes on here, or it works now. */
  ongoing: boolean;
  onToggle: () => void;
  /** Send the next message into this conversation. */
  onContinue?: () => void;
}) {
  // Open, its first row already says what it began with: the line names
  // only what it is.
  const named = segment.topic ?? segment.gist;
  const title = open
    ? (segment.loose ? tr("agents.streamQuietSpan") : segment.upcoming ? tr("agents.threadStarting") : tr("agents.streamConversation"))
    : named ?? (segment.upcoming ? tr("agents.threadStarting") : tr("agents.streamQuietSpan"));
  const sub = segment.topic ? segment.gist : undefined;
  const first = segment.runs[0];
  const reason = first?.fresh && first.fresh !== "none" ? first.fresh : first?.rotated;
  const why = open && reason && FRESH_KEYS[reason] ? tr(FRESH_KEYS[reason]!) : "";
  const meta = [
    open && ongoing ? tr("agents.streamSinceValue", { day: daySpan(segment.from, segment.from) }) : daySpan(segment.from, segment.to),
    segment.runs.length ? tr("agents.streamEventsValue", { count: segment.runs.length }) : "",
    segment.artifacts ? tr("agents.artifactsCountValue", { count: segment.artifacts }) : "",
    why,
  ].filter(Boolean).join(" · ");
  return (
    <section
      className="agent-seg"
      data-open={open || undefined}
      data-loose={segment.loose || undefined}
      data-headless={headless || undefined}
      aria-label={headless ? undefined : title}
    >
      {!headless && (
        <div className="agent-seg-head">
          <button type="button" className="agent-seg-toggle" aria-expanded={open} onClick={onToggle}>
            <Icon icon={open ? ChevronDownIcon : ChevronRightIcon} size="sm" className="agent-seg-chev" />
            <span className="agent-seg-line">
              <span className="agent-seg-title">{title}</span>
              <span className="agent-seg-meta">
                {meta}
                {ongoing && <span className="agent-seg-ongoing">{meta ? " · " : ""}{tr("agents.streamOngoing")}</span>}
              </span>
            </span>
            {!open && sub && <span className="agent-seg-gist">{sub}</span>}
          </button>
          <span className="agent-seg-actions">
            {onContinue && (
              <button type="button" className="agent-seg-continue" onClick={onContinue}>
                <Icon icon={ReplyIcon} size="sm" />
                {tr("agents.continueHere")}
              </button>
            )}
            {segment.sessionId && props.onOpenSession && (
              <ChatActionButton
                icon={SessionIcon}
                className="agent-thread-open"
                label={tr("agents.openConversation")}
                onClick={() => props.onOpenSession!(segment.sessionId!)}
              />
            )}
          </span>
        </div>
      )}
      {open && (
        <div className="agent-seg-body">
          {segment.days.map((day) => (
            <section key={day.key} className="agent-day" data-day={day.at} aria-label={dayHeading(day.at)}>
              <h3 className="agent-day-label"><span>{dayHeading(day.at)}</span></h3>
              <DayItems items={day.items} {...props} />
            </section>
          ))}
        </div>
      )}
    </section>
  );
}

/** Older folded parts shown before "Earlier" hides the rest. */
const FOLDED_SHOWN = 3;

// ---- the conversation ----------------------------------------------------------------

export default function AgentConversation({ host, agent, live, jump, onShownDay, onReview, onRun, onStop }: {
  host?: WebPackageHost;
  agent: ScheduleTaskDto;
  live: AgentLive;
  /** Scroll to this run and open it (the calendar, an artifact). */
  jump?: { runId: string; nonce: number };
  /** The day at the top of the stream as it scrolls (local midnight). */
  onShownDay?: (day: number) => void;
  onReview: (action: "trust-current" | "run-once" | "reject") => void;
  onRun: (message: AgentMessage) => Promise<boolean>;
  onStop: () => Promise<void>;
}) {
  const name = agentName(agent);
  const phone = useShellMode() === "phone";
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const placed = useRef<string | null>(null);
  // "New" stays where it was when the page opened, while the reports are read.
  const [openedSeenAt, setOpenedSeenAt] = useState(agent.seenAt);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [dragging, setDragging] = useState(false);
  const [dropped, setDropped] = useState<DroppedFiles | null>(null);
  const dragDepth = useRef(0);
  // A drag that ends anywhere (dropped elsewhere, cancelled, the window left)
  // takes the drop sheet with it.
  useEffect(() => {
    if (!dragging) return;
    const end = () => {
      dragDepth.current = 0;
      setDragging(false);
    };
    window.addEventListener("dragend", end, true);
    window.addEventListener("drop", end, true);
    window.addEventListener("blur", end);
    return () => {
      window.removeEventListener("dragend", end, true);
      window.removeEventListener("drop", end, true);
      window.removeEventListener("blur", end);
    };
  }, [dragging]);
  useEffect(() => {
    setOpenedSeenAt(agent.seenAt);
    setPending([]);
    placed.current = null;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id]);
  // A sent message is shown until a run (or the server's queue) carries it.
  useEffect(() => {
    if (!pending.length) return;
    const delivered = (message: PendingMessage) =>
      (agent.history ?? []).some((run) => carries(run, message))
      || (agent.queued ?? []).some((queued) => queues(queued, message));
    if (pending.some(delivered)) setPending((current) => current.filter((message) => !delivered(message)));
  }, [agent.history, agent.queued, pending]);

  const days = useMemo(() => conversationDays(agent, openedSeenAt, pending), [agent, openedSeenAt, pending]);
  const empty = days.length === 0;
  const latestReport = days.flatMap(dayItems).findLast((item) => item.kind === "report")?.key;
  const segments = useMemo(() => streamSegments(days), [days]);
  // What finished folds; the newest part and any with news open by
  // themselves once, then stay as the person leaves them.
  const [openSegments, setOpenSegments] = useState<Set<string>>(() => openByDefault(segments));
  const autoOpened = useRef<Set<string> | null>(null);
  if (autoOpened.current === null) autoOpened.current = new Set(openByDefault(segments));
  useEffect(() => {
    const seen = autoOpened.current!;
    const add = [...openByDefault(segments)].filter((key) => !seen.has(key));
    if (!add.length) return;
    for (const key of add) seen.add(key);
    setOpenSegments((current) => new Set([...current, ...add]));
  }, [segments]);
  const [showEarlier, setShowEarlier] = useState(false);
  const toggleSegment = (key: string) => setOpenSegments((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const folded = segments.filter((segment) => !openSegments.has(segment.key));
  const hidden = new Set(showEarlier ? [] : folded.slice(0, Math.max(0, folded.length - FOLDED_SHOWN)).map((segment) => segment.key));
  // Nothing to pick: a chosen chat, or conversations Polyth chooses itself.
  const fixed = agent.target?.mode === "existing-session" || agent.conversations === "auto";
  const into = continuesInto(agent.followUp);
  // "Continue here" hands the composer a conversation to go on in.
  const [pick, setPick] = useState<{ sessionId: string; label: string; nonce: number }>();
  // Text selected in the stream gets Chat's selection actions, aimed at this
  // agent's composer: a quote in the reply, or the same quote as the opening
  // of a new conversation (not offered where the agent has one fixed place
  // to talk).
  const composer = useRef<AgentComposerControl | null>(null);
  const newLabel = tr("agents.threadNew");
  const newTitle = tr("agents.threadNewAction");
  const selection = useMemo<SelectionCommands>(() => ({
    quote: (text) => composer.current?.quote(quoteForReply(text), false),
    startNew: fixed ? null : {
      label: newLabel,
      title: newTitle,
      run: (text) => composer.current?.quote(quoteForReply(text), true),
    },
  }), [fixed, newLabel, newTitle]);

  // A jump opens the run's part and the run, then brings it into view.
  const [focus, setFocus] = useState<{ runId: string; nonce: number }>();
  useEffect(() => {
    if (!jump) return;
    const segment = segmentOfRun(segments, jump.runId);
    if (segment) {
      setOpenSegments((current) => current.has(segment.key) ? current : new Set([...current, segment.key]));
      setShowEarlier(true);
    }
    setFocus(jump);
    atBottom.current = false;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const target = scroller.current?.querySelector<HTMLElement>(`[data-run~="${CSS.escape(jump.runId)}"]`);
        if (!target) return;
        const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        target.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
        target.dataset.flash = "";
        window.setTimeout(() => { delete target.dataset.flash; }, 1_600);
      });
    });
    return () => cancelAnimationFrame(frame);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump?.nonce]);

  // The day at the top of the stream, for the calendar's label.
  const shownFrame = useRef(0);
  const reportShownDay = () => {
    if (!onShownDay || shownFrame.current) return;
    shownFrame.current = requestAnimationFrame(() => {
      shownFrame.current = 0;
      const element = scroller.current;
      if (!element) return;
      const top = element.getBoundingClientRect().top + 8;
      const sections = element.querySelectorAll<HTMLElement>(".agent-day[data-day]");
      for (const section of sections) {
        if (section.getBoundingClientRect().bottom > top) {
          onShownDay(Number(section.dataset.day));
          return;
        }
      }
    });
  };
  useEffect(() => () => cancelAnimationFrame(shownFrame.current), []);

  // Read a moment after the reports are on screen.
  const newest = newestReportAt(agent);
  useEffect(() => {
    if (newest === undefined || (agent.seenAt ?? 0) >= newest) return;
    const timer = setTimeout(() => {
      void optimistic(agent.id, { seenAt: newest }, () => api.scheduleSeen(agent.id, newest)).catch(() => {});
    }, 1_200);
    return () => clearTimeout(timer);
  }, [agent.id, agent.seenAt, newest]);

  // Open at the first new report, else at the newest; then follow the end
  // while the person is there.
  const itemCount = days.reduce((sum, day) => sum + dayItems(day).length, 0);
  const liveStep = live.running?.activity?.at;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (placed.current !== agent.id) {
      placed.current = agent.id;
      const marker = element.querySelector<HTMLElement>(".agent-new");
      if (marker) {
        element.scrollTop = Math.max(0, marker.offsetTop - element.clientHeight * 0.3);
      } else {
        element.scrollTop = element.scrollHeight;
      }
      return;
    }
    if (atBottom.current) element.scrollTop = element.scrollHeight;
  }, [agent.id, itemCount, live.running?.runId, live.waiting.length, liveStep]);

  const openSession = host ? (sessionId: string) => void host.conversation.openSession(sessionId) : undefined;
  const feedback = async (runId: string, verdict: "up" | "down" | null, note?: string) => {
    const history = (agent.history ?? []).map((run) => run.runId !== runId ? run : verdict === null
      ? { ...run, feedback: undefined }
      : { ...run, feedback: { verdict, ...(note ? { note } : {}), at: Date.now() } });
    await optimistic(agent.id, { history }, () => api.scheduleFeedback(agent.id, runId, verdict, note)).catch(() => {});
  };
  const send = async (message: AgentMessage): Promise<boolean> => {
    // Kept for the next wake: it shows in that list, not as a message now.
    if (message.later) return setAsideForNextWake(agent, message.text);
    const at = Date.now();
    const files: AgentRunAttachmentDto[] = message.attachments.map((file) => ({
      name: file.name, mime: file.mime, size: file.size,
      ...(file.kind === "image" || file.kind === "file" ? { kind: file.kind } : {}),
      ...(file.path ? { path: file.path } : {}),
    }));
    setPending((current) => [...current, {
      text: message.text,
      at,
      ...(files.length ? { attachments: files } : {}),
      ...(message.continuation !== "auto" ? { continuation: message.continuation } : {}),
      ...(message.continuation === "continue" && message.sessionId ? { sessionId: message.sessionId } : {}),
    }]);
    atBottom.current = true;
    const ok = await onRun(message);
    if (!ok) setPending((current) => current.filter((item) => item.at !== at));
    return ok;
  };

  const blocked = live.phase === "review";
  const running = live.running;
  const waiting = live.waiting;
  const hasFiles = (event: DragEvent) => [...(event.dataTransfer?.types ?? [])].includes("Files");

  return (
    <div
      className="agent-conversation"
      data-color={agent.color ?? "neutral"}
      data-dragging={dragging || undefined}
      onDragEnter={(event) => {
        if (!hasFiles(event) || blocked) return;
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (!hasFiles(event)) return;
        // Files dropped here never reach the browser (it would open them),
        // even while the agent cannot take them.
        event.preventDefault();
        event.dataTransfer.dropEffect = blocked ? "none" : "copy";
      }}
      onDragLeave={(event) => {
        if (!hasFiles(event)) return;
        const into = event.relatedTarget as Node | null;
        // Leaving for somewhere outside the conversation ends it at once,
        // whatever enter/leave pairs went missing on the way.
        dragDepth.current = into && !event.currentTarget.contains(into) ? 0 : Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        if (blocked) return;
        const files = [...event.dataTransfer.files];
        if (files.length) setDropped((current) => ({ batch: (current?.batch ?? 0) + 1, agentId: agent.id, files }));
      }}
    >
      <AgentAttention agent={agent} {...(host ? { host } : {})} {...(openSession ? { onOpenSession: openSession } : {})} />
      <div
        ref={scroller}
        className="agent-feed"
        onScroll={(event) => {
          const element = event.currentTarget;
          atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 96;
          reportShownDay();
        }}
      >
        <div className="agent-feed-column">
          {agent.parseError && <p className="agent-feed-error" role="alert">{agent.parseError}</p>}
          {empty && (
            <div className="agent-feed-empty">
              <AgentMark icon={agent.icon} color={agent.color} working={false} />
              <p className="agent-feed-empty-title">{tr("agents.feedEmptyTitleValue", { name })}</p>
              <p>{tr("agents.feedEmptyBody")}</p>
            </div>
          )}
          {hidden.size > 0 && (
            <button type="button" className="agent-seg-earlier" onClick={() => setShowEarlier(true)}>
              <Icon icon={HistoryIcon} size="sm" />
              {tr("agents.streamEarlierValue", { count: hidden.size })}
            </button>
          )}
          {segments.map((segment) => hidden.has(segment.key) ? null : (
            <SegmentView
              key={segment.key}
              segment={segment}
              open={segments.length === 1 || openSegments.has(segment.key)}
              {...(segments.length === 1 ? { headless: true } : {})}
              ongoing={segment.live || (!!segment.sessionId && segment.sessionId === into && segment === segments.at(-1))}
              onToggle={() => toggleSegment(segment.key)}
              {...(!fixed && segment.sessionId && !segment.live && segment.sessionId !== into ? {
                onContinue: () => setPick({ sessionId: segment.sessionId!, label: segment.topic ?? daySpan(segment.from, segment.to), nonce: Date.now() }),
              } : {})}
              {...(host ? { host } : {})}
              agent={agent}
              {...(latestReport ? { latest: latestReport } : {})}
              {...(focus ? { focus } : {})}
              {...(openSession ? { onOpenSession: openSession } : {})}
              onFeedback={feedback}
              onStop={onStop}
            />
          ))}
        </div>
      </div>

      <div className="agent-dock">
        <div className="agent-dock-column">
          {blocked && (
            <GlassDock className="agent-request" role="group" aria-label={tr("agents.reviewNeeded")}>
              <div className="agent-request-head">
                <span className="agent-request-icon" aria-hidden="true"><Icon icon={ShieldAlertIcon} size="sm" /></span>
                <span className="agent-request-title">{tr("agents.reviewNeeded")}</span>
              </div>
              <p className="agent-request-question">{tr("agents.reviewNote")}</p>
              <div className="agent-request-actions">
                <Button size="sm" variant="ghost" onClick={() => onReview("reject")}>{tr("agents.keepBlocked")}</Button>
                <Button size="sm" onClick={() => onReview("run-once")}>{tr("agents.runVersionOnce")}</Button>
                <Button size="sm" variant="primary" onClick={() => onReview("trust-current")}>{tr("agents.trustVersion")}</Button>
              </div>
            </GlassDock>
          )}
          {waiting.filter(({ request }) => request.kind === "question").map(({ run, request }) => (
            <QuestionCard
              key={request.requestId}
              task={agent}
              run={run}
              request={request}
              {...(openSession ? { onOpenSession: openSession } : {})}
            />
          ))}
          {permissionRuns(waiting).map(({ run, requests }) => (
            <PermissionRequests
              key={run.runId}
              {...(host ? { host } : {})}
              task={agent}
              run={run}
              requests={requests}
              {...(openSession ? { onOpenSession: openSession } : {})}
            />
          ))}
          <WakeNotes task={agent} />
          <AgentComposer
            key={agent.id}
            {...(host ? { host } : {})}
            agent={agent}
            name={name}
            placeholder={phone
              ? tr("agents.talkShortPlaceholder")
              : running ? tr("agents.talkQueuedPlaceholderValue", { name }) : tr("agents.talkPlaceholderValue", { name })}
            disabled={blocked}
            running={!!running}
            onSend={send}
            onStop={onStop}
            files={dropped}
            {...(pick ? { pick } : {})}
            control={composer}
          />
        </div>
      </div>
      <SelectionMenu container={scroller} commands={selection} />
      {dragging && (
        <div className="agent-drop" aria-hidden="true">
          <span>{tr("agents.dropFiles")}</span>
        </div>
      )}
    </div>
  );
}
