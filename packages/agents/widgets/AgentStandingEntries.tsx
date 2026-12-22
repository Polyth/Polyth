// The agent's own entries on the shared stream: reports and failures, quiet
// checks, what still waits for the person, notes for the next wake and the
// paused or draft notice. Every piece composes the standing-chat parts.
import { useEffect, useState, type ReactNode } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { AgentRunArtifactDto, ScheduleRunDto } from "@polyth/session/web-api";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { MarkdownDoc } from "../../../apps/web/src/markdown.tsx";
import { dayOf } from "@polyth/standing-chat";
import {
  Button, ChevronDownIcon, ChevronRightIcon, ClockIcon, Icon, PlayIcon, SessionIcon, ThumbsDownIcon, ThumbsUpIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import {
  StandingAct, StandingFold, StandingFolds, StandingLink, StandingMishap, StandingReplies, StandingRecord, StandingSaid,
  StandingYou, useStanding, type StandingAnswer, type StandingEntryProps,
} from "@polyth/standing-chat/widgets";
import { withoutOpenFence } from "../src/agentReport.ts";
import { agentName, dropWakeNote, pauseAgent, runAgent } from "./agentActions.ts";
import { agentAttention, failureTitle, runCause, type AttentionItem } from "./agentFailure.ts";
import { shortDuration } from "./agentLive.ts";
import { pinnedHarnessOf } from "./agentSignIn.tsx";
import { continuesInto } from "./agentThreads.ts";
import { artifactName } from "./agentStream.ts";
import { artifactIcon } from "./AgentArtifacts.tsx";
import { AgentStandingMark } from "./AgentGlyph.tsx";
import { useAgentPage } from "./agentPage.tsx";
import { formatWake } from "./agentTime.ts";
import { timeOf } from "./agentDates.ts";

const UNITS = () => ({ s: tr("agents.unitSeconds"), min: tr("agents.unitMinutes"), h: tr("agents.unitHours") });

const plainWords = (text: string): string =>
  text.replace(/^#+\s*/, "").replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();

/** Words as the page shows them: a report kept before reports were cut whole
 *  may end inside a code block, so it ends where its last whole part does. */
function shownSummary(summary: string | undefined): string {
  const text = summary?.trim() ?? "";
  const whole = withoutOpenFence(text);
  return whole === text ? text : whole ? `${whole}\n\n…` : "";
}

function headlineOf(run: ScheduleRunDto): string {
  if (run.closing && run.status === "ok") return tr("agents.closingRun");
  if (run.headline) return run.headline;
  if (run.status === "failed") return failureTitle(run);
  if (run.status === "unknown") return tr("agents.runUnknown");
  const first = run.summary?.split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "").trim();
  return first || tr("agents.runOk");
}

function paragraphBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fence = false;
  const flush = () => {
    const block = current.join("\n").trim();
    if (block) blocks.push(block);
    current = [];
  };
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && !line.trim()) { flush(); continue; }
    current.push(line);
  }
  flush();
  return blocks;
}

function durationOf(run: ScheduleRunDto): string | null {
  return run.finishedAt ? shortDuration(run.finishedAt - run.startedAt, UNITS()) : null;
}

function wakeWord(trigger: ScheduleRunDto["trigger"] | undefined): string {
  if (trigger === "heartbeat") return tr("agents.triggerHeartbeat");
  if (trigger === "event") return tr("agents.eventRun");
  if (trigger === "schedule") return tr("agents.chat.bySchedule");
  if (trigger === "manual") return tr("agents.manualRun");
  return tr("agents.chat.bySchedule");
}

function ArtifactRow({ artifact, run }: { artifact: AgentRunArtifactDto; run: ScheduleRunDto }) {
  const { agent, host } = useAgentPage();
  const icon = <Icon icon={artifactIcon(artifact)} size="sm" />;
  const name = <span>{artifactName(artifact)}</span>;
  if (artifact.kind === "link") {
    return <a className="standing-file" href={artifact.ref} target="_blank" rel="noopener noreferrer" title={artifact.ref}>{icon}{name}</a>;
  }
  return (
    <button
      type="button" className="standing-file" title={artifact.ref} disabled={!host}
      onClick={() => host?.navigation.openResource({ scheme: "file", locator: artifact.ref, projectId: agent.projectId, sessionId: run.sessionId ?? null })}
    >{icon}{name}</button>
  );
}

function FileRows({ run }: { run: ScheduleRunDto }) {
  const artifacts = (run.artifacts ?? []).filter((artifact) => artifact.kind !== "link" || artifact.source === "agent");
  if (!artifacts.length) return null;
  return (
    <ul className="standing-files" aria-label={tr("agents.artifacts")}>
      {artifacts.map((artifact) => (
        <li key={`${artifact.kind}:${artifact.ref}`}><ArtifactRow artifact={artifact} run={run} /></li>
      ))}
    </ul>
  );
}

function ReportParagraphs({ run, blocks }: { run: ScheduleRunDto; blocks: readonly string[] }) {
  const { agent } = useAgentPage();
  return (
    <>
      {blocks.map((block, index) => (
        <div className="msg assistant standing-report-body" key={`${run.runId}:${index}`}>
          <div className="bubble">
            <MarkdownDoc
              text={block}
              keyBase={`agent-${run.runId}-${index}`}
              resourceContext={{ projectId: agent.projectId, sessionId: run.sessionId ?? null }}
              conversation
            />
          </div>
        </div>
      ))}
    </>
  );
}

function ReportDetails({ run }: { run: ScheduleRunDto }) {
  const { agent, openSession, continueIn } = useAgentPage();
  const labels = useStanding().labels;
  const rawError = run.error?.trim() ? run.error.trim() : "";
  const origin = [
    run.trigger === "heartbeat" ? tr("agents.triggerHeartbeat")
      : run.trigger === "event" ? tr("agents.eventRun")
        : run.trigger === "manual" ? (run.input || run.attachments?.length ? tr("agents.chat.byMessage") : tr("agents.manualRun"))
          : run.trigger === "schedule" ? tr("agents.chat.bySchedule") : "",
    run.note ? tr("agents.wakeNoteValue", { note: run.note }) : "",
    run.late ? tr("agents.lateRun") : "",
    run.backup ? tr("agents.ranOnBackupValue", { count: run.backup }) : "",
    run.resumed && run.status === "ok" ? tr("agents.run.resumedValue", { count: run.resumed }) : "",
    run.steered ? tr("agents.run.steered") : "",
  ].filter(Boolean);
  const notes = run.remembered ?? [];
  const moments = run.timeline ?? [];
  const fixed = agent.target?.mode === "existing-session" || agent.conversations === "auto";
  const into = continuesInto(agent.followUp);
  const canContinue = !fixed && !!run.sessionId && run.status !== "running" && run.sessionId !== into;
  const label = (run.input ?? run.headline ?? "").split("\n").find((line) => line.trim())?.trim().slice(0, 60) || tr("agents.streamConversation");
  return (
    <div className="standing-work">
      {(origin.length > 0 || run.steps) && (
        <dl className="standing-details">
          {origin.length > 0 && <><dt>{tr("agents.chat.startedBy")}</dt><dd>{origin.join(" · ")}</dd></>}
          {run.steps ? <><dt>{tr("agents.chat.steps")}</dt><dd>{run.steps.toLocaleString()}</dd></> : null}
        </dl>
      )}
      {rawError && (
        <section className="standing-raw-block" aria-label={tr("agents.chat.rawError")}>
          <h4>{tr("agents.chat.rawError")}</h4>
          <pre className="standing-raw">{rawError}</pre>
        </section>
      )}
      {moments.length > 0 && (
        <section aria-label={tr("agents.howItWent")}>
          <h4 className="standing-work-label">{tr("agents.howItWent")}</h4>
          <ol className="standing-steps">
            {moments.map((moment, index) => (
              <li key={`${moment.at}-${index}`} data-kind={moment.kind}>
                <time dateTime={new Date(moment.at).toISOString()}>{labels.time(moment.at)}</time>
                <span>
                  {moment.kind === "resume" ? tr("agents.steps.resumed")
                    : moment.kind === "wait" ? (
                      <>
                        {moment.until ? tr("agents.waitedValue", { duration: shortDuration(moment.until - moment.at, UNITS()) }) : tr("agents.waitedOpen")}
                        {moment.text ? ` · ${moment.text}` : ""}
                      </>
                    ) : moment.text}
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}
      {notes.length > 0 && (
        <section aria-label={tr("agents.remembered")}>
          <h4 className="standing-work-label">{tr("agents.remembered")}</h4>
          <ul className="standing-remembered">{notes.map((note) => <li key={note}>{note}</li>)}</ul>
        </section>
      )}
      {(rawError || moments.length > 0 || notes.length > 0 || !!run.sessionId || canContinue) && (
        <div className="standing-work-actions">
          {run.sessionId && (
            <StandingAct onClick={() => openSession(run.sessionId!)}>
              <Icon icon={SessionIcon} size="sm" />{tr("agents.openFullChat")}
            </StandingAct>
          )}
          {canContinue && (
            <StandingAct onClick={() => continueIn(run.sessionId!, label)}>
              <Icon icon={PlayIcon} size="sm" />{tr("agents.continueConversation")}
            </StandingAct>
          )}
        </div>
      )}
    </div>
  );
}

/** One report or a failed run: byline, headline, at most two paragraphs,
 *  files, details and the two quiet thumbs. */
function ReportEntry({ entry, past }: StandingEntryProps) {
  const { agent } = useAgentPage();
  const { labels, hold, hint } = useStanding();
  const page = useAgentPage();
  const run = entry.data as unknown as ScheduleRunDto;
  const [details, setDetails] = useState(false);
  const [more, setMore] = useState(false);
  const failed = run.status === "failed" || run.status === "unknown" || !!run.stopped || entry.kind === "failed";
  const reply = !!(run.input || run.attachments?.length);
  const headline = failed && run.headline?.trim() ? run.headline.trim() : failed ? failureTitle(run) : headlineOf(run);
  const titled = failed || !reply || !!run.headline || run.status === "unknown";
  const body = shownSummary(run.summary);
  const firstLine = body.split("\n")[0] ?? "";
  const said = plainWords(headline).replace(/…$/, "");
  const repeats = titled && !!said && (plainWords(firstLine) === said || (headline.endsWith("…") && plainWords(firstLine).startsWith(said)));
  const shownBody = repeats ? body.split("\n").slice(1).join("\n").trim() : body;
  const leadBlock = textOrLead(shownBody);
  const reached = failed ? plainWords(leadBlock || shownBody.split("\n").find((line) => line.trim()) || "") : "";
  const allBlocks = paragraphBlocks(shownBody);
  const blocks = failed ? [] : allBlocks.slice(0, 2);
  const hiddenCount = failed ? 0 : Math.max(0, allBlocks.length - blocks.length);
  const duration = durationOf(run);
  const feedback = page.feedbackOf(run);
  const askOpen = !failed && !past && page.ask === run.runId;
  // While the question is open, the composer asks for the same answer in words.
  useEffect(() => {
    if (!askOpen) return;
    hint(tr("agents.feedbackHint"));
    return () => hint(null);
  }, [askOpen, hint]);
  const shortTalk = reply && !run.headline;
  const used = !!feedback;
  const showThumbs = !failed && !shortTalk && (!past || used);
  const retries = failed && !past && runCause(run) !== "person" && runCause(run) !== "route" && runCause(run) !== "approval"
    && !agent.tripped && agent.enabled && !agent.manualOnly && typeof agent.nextRunAt === "number";
  const retryLine = retries
    ? (new Date(agent.nextRunAt!).toDateString() === new Date().toDateString()
      ? tr("agents.fail.continuesAtValue", { time: timeOf(agent.nextRunAt!) })
      : tr("agents.fail.continueAtValue", { when: formatWake(agent.nextRunAt!) }))
    : "";
  const word = run.signal === "alert" ? tr("agents.signalAlert") : null;
  return (
    <article
      className="standing-report" data-run={run.runId} data-failed={failed || undefined} data-kind-entry={entry.kind}
      aria-label={`${tr("agents.reportLabel")}, ${labels.time(entry.at)}${titled ? `: ${plainWords(headline)}` : ""}`}
    >
      <div className="standing-byline">
        <AgentStandingMark icon={agent.icon} working={false} small />
        <b>{agentName(agent)}</b>
        {!failed && word && <span className="sr-only">{word}: </span>}
        <time dateTime={new Date(entry.at).toISOString()}>{labels.time(entry.at)}</time>
      </div>
      {titled && <h3 className="standing-headline">{headline}</h3>}
      {failed ? (
        reached && <p className="standing-note"><span className="standing-reached-label">{tr("agents.fail.reached")}: </span>{reached}</p>
      ) : (
        <>
          <ReportParagraphs run={run} blocks={blocks} />
          {hiddenCount > 0 && (
            <div className="standing-report-more">
              <StandingAct
                aria-expanded={more}
                onClick={(event) => { hold(event.currentTarget.closest(".standing-report") ?? event.currentTarget); setMore(!more); }}
              >{more ? tr("agents.reportCollapse") : tr("agents.reportMore")}</StandingAct>
            </div>
          )}
          {more && hiddenCount > 0 && <ReportParagraphs run={run} blocks={allBlocks.slice(2)} />}
        </>
      )}
      {retryLine && (
        <p className="standing-outcome">
          <span>{retryLine}</span>
          <StandingAct onClick={() => void runAgent(agent)}>{tr("agents.fail.tryNow")}</StandingAct>
        </p>
      )}
      <FileRows run={run} />
      <div className="standing-report-foot">
        <StandingAct
          className="standing-details-toggle"
          icon={details ? ChevronDownIcon : ChevronRightIcon}
          aria-expanded={details}
          onClick={(event) => { hold(event.currentTarget.closest(".standing-report") ?? event.currentTarget); setDetails(!details); }}
        >{`${tr("agents.chat.details")}${duration ? `, ${duration}` : ""}`}</StandingAct>
        {showThumbs && (
          <span className="standing-verdict">
            <StandingAct
              aria-label={tr("agents.useful")}
              title={tr("agents.useful")}
              aria-pressed={feedback?.verdict === "up"}
              onClick={() => {
                setAskClose();
                void page.rate(run.runId, feedback?.verdict === "up" ? null : "up", undefined, entry.at);
              }}
            ><Icon icon={ThumbsUpIcon} size="sm" /></StandingAct>
            <StandingAct
              aria-label={tr("agents.notUseful")}
              title={tr("agents.notUseful")}
              aria-pressed={feedback?.verdict === "down"}
              onClick={() => {
                if (feedback?.verdict === "down") {
                  page.setAsk(null);
                  void page.rate(run.runId, null, undefined, entry.at);
                } else {
                  page.setAsk(run.runId);
                  void page.rate(run.runId, "down", undefined, entry.at);
                }
              }}
            ><Icon icon={ThumbsDownIcon} size="sm" /></StandingAct>
          </span>
        )}
      </div>
      {details && <ReportDetails run={run} />}
      {askOpen && (
        <div className="standing-feedback-ask">
          <p className="standing-work-label">{tr("agents.need.adviceTitle")}</p>
          <StandingReplies
            answers={[
              { id: "shorter", label: tr("agents.need.adviceShorter") },
              { id: "news", label: tr("agents.need.adviceNewsOnly") },
              { id: "rarer", label: tr("agents.need.adviceRarer") },
              { id: "nothing", label: tr("agents.need.adviceNothing"), skip: true },
            ]}
            onAnswer={(answer: StandingAnswer) => {
              const note = answer.skip ? undefined : answer.label;
              page.setAsk(null);
              void page.rate(run.runId, "down", note, entry.at);
            }}
          />
        </div>
      )}
      {feedback?.verdict === "down" && !askOpen && (
        <StandingRecord icon={ThumbsDownIcon} past={past}>
          <b>{tr("agents.notUseful")}.</b>
          {feedback.note ? ` ${feedback.note}` : ""} {tr("agents.feedbackAcknowledge")}
        </StandingRecord>
      )}
      {feedback?.verdict === "up" && feedback.note && (
        <StandingRecord icon={ThumbsUpIcon} past={past}>
          <b>{tr("agents.useful")}.</b> {feedback.note}
        </StandingRecord>
      )}
    </article>
  );

  function setAskClose() {
    if (page.ask === run.runId) page.setAsk(null);
  }
}

function textOrLead(text: string): string {
  const first = text.split("\n").find((line) => line.trim()) ?? "";
  return first.replace(/^#+\s*/, "").trim();
}

// ---- quiet checks ---------------------------------------------------------

interface QuietData {
  runId: string;
  startedAt: number;
  endedAt: number;
  trigger?: string;
}

function quietData(entry: StandingEntryDto): QuietData {
  return entry.data as unknown as QuietData;
}

function QuietRow({ entry }: { entry: StandingEntryDto }) {
  const { labels } = useStanding();
  const data = quietData(entry);
  return (
    <li>
      <time dateTime={new Date(data.startedAt).toISOString()}>{labels.time(data.startedAt)}</time>
      <span>{tr("agents.quietNothingChanged")} · {wakeWord(data.trigger as ScheduleRunDto["trigger"])}</span>
    </li>
  );
}

function QuietView({ entry }: StandingEntryProps) {
  const { labels } = useStanding();
  const data = quietData(entry);
  return (
    <StandingFold
      title={tr("agents.quietOneValue", { time: labels.time(data.startedAt) })}
      gist={tr("agents.quietNothingChanged")}
    >
      <ol className="standing-quiet-list"><QuietRow entry={entry} /></ol>
    </StandingFold>
  );
}

function QuietChecks({ entries }: { entries: readonly StandingEntryDto[]; past: boolean }) {
  const { labels } = useStanding();
  const first = quietData(entries[0]!);
  const last = quietData(entries.at(-1)!);
  return (
    <StandingFold
      title={tr("agents.quietChecksCountValue", { count: entries.length })}
      gist={tr("agents.quietSpanValue", { from: labels.time(first.startedAt), to: labels.time(last.startedAt) })}
    >
      <ol className="standing-quiet-list">{entries.map((entry) => <QuietRow key={entry.id} entry={entry} />)}</ol>
    </StandingFold>
  );
}

// ---- needs and the rest of what waits ------------------------------------

function needKey(runId: string, index: number): string {
  return `need-${runId}-${index}`;
}

function sinceLabel(at: number, now = Date.now()): string {
  const locale = getLocale();
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - day.getTime()) / (24 * 60 * 60_000));
  if (days <= 1) return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-Math.max(0, days), "day");
  if (days < 7) return new Date(at).toLocaleDateString(locale, { weekday: "long" });
  return new Date(at).toLocaleDateString(locale, { day: "numeric", month: "short" });
}

const webLink = (url: string | undefined): string | undefined =>
  url && /^https?:\/\/[^\s]+$/i.test(url) ? url : undefined;

function NeedFiles({ url, run }: { url?: string | undefined; run?: ScheduleRunDto | undefined }) {
  const link = webLink(url);
  const artifacts = run ? (run.artifacts ?? []).filter((artifact) => artifact.kind !== "link" || artifact.source === "agent") : [];
  if (!link && !artifacts.length) return null;
  return (
    <div className="standing-need-files">
      {artifacts.length > 0 && run && <FileRows run={run} />}
      {link && (
        <a className="standing-file" href={link} target="_blank" rel="noopener noreferrer">
          <Icon icon={artifactIcon({ kind: "link", ref: link, source: "agent" })} size="sm" />
          <span>{/\/pull\/\d+/.test(link) ? tr("agents.openPr") : tr("agents.openLink")}</span>
        </a>
      )}
    </div>
  );
}

function NeedReportLink({ since, runId }: { since: number; runId: string }) {
  const { stream, labels, jump } = useStanding();
  const zone = stream.getState().timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const day = dayOf(since, zone);
  return (
    <StandingLink onClick={() => void jump({ day, id: `${runId}:report` }, { label: tr("standing.goBack"), go: () => undefined })}>
      {tr("agents.need.askedOnValue", { date: labels.date(day) })}
    </StandingLink>
  );
}

function NeedActions({ need, isOpen }: { need: Extract<AttentionItem, { kind: "need" }>; isOpen: boolean }) {
  const page = useAgentPage();
  const { need: item } = need;
  if (item.kind === "decision") {
    return (
      <div className="standing-offer-actions">
        <Button size="sm" variant={isOpen ? "primary" : undefined} onClick={() => void page.answerNeed(item, "yes")}>{tr("agents.need.approve")}</Button>
        <Button size="sm" variant="ghost" onClick={() => void page.answerNeed(item, "no")}>{tr("agents.need.decline")}</Button>
      </div>
    );
  }
  return (
    <div className="standing-offer-actions">
      <Button size="sm" onClick={() => void page.answerNeed(item, "done")}>{tr("agents.need.done")}</Button>
    </div>
  );
}

function AttentionRow({ item }: { item: AttentionItem }) {
  const { agent, host, openSession } = useAgentPage();
  const [busy, setBusy] = useState(false);
  if (item.kind === "need") return null;
  let title = "";
  let detail = "";
  let meta = "";
  let actions: ReactNode = null;
  if (item.kind === "stopped") {
    title = item.reason === "budget" ? tr("agents.trippedBudget") : tr("agents.attention.stoppedTitleValue", { count: item.count });
    detail = item.reason === "budget" ? `${item.detail ?? ""} ${tr("agents.attention.budgetDetail")}`.trim() : tr("agents.attention.stoppedDetail");
    if (item.reason !== "budget") {
      actions = (
        <>
          {item.last?.sessionId && openSession && <Button size="sm" variant="ghost" onClick={() => openSession(item.last!.sessionId!)}>{tr("agents.openSession")}</Button>}
          <Button size="sm" variant="primary" disabled={busy} onClick={() => { setBusy(true); void pauseAgent(agent, false).finally(() => setBusy(false)); }}>{tr("agents.resume")}</Button>
        </>
      );
    }
  } else if (item.kind === "route") {
    title = tr("agents.attention.routeTitle");
    detail = item.detail;
    const harnessId = (item.run.backup ? agent.fallbackModels?.[item.run.backup - 1]?.harnessId : undefined) ?? pinnedHarnessOf(agent);
    meta = sinceLabel(item.run.finishedAt ?? item.run.startedAt);
    actions = host && harnessId
      ? <Button size="sm" onClick={() => host.navigation.openSettingsPage("harnesses", { itemId: harnessId })}>{tr("agents.signIn.settings")}</Button>
      : null;
  } else if (item.kind === "approval") {
    title = tr("agents.attention.approvalTitle");
    detail = tr("agents.fail.approvalDetail");
    meta = sinceLabel(item.run.finishedAt ?? item.run.startedAt);
    actions = item.run.sessionId && openSession
      ? <Button size="sm" onClick={() => openSession(item.run.sessionId!)}>{tr("agents.openSession")}</Button>
      : null;
  }
  return (
    <li className="standing-attention-item" data-kind={item.kind}>
      <span className="standing-attention-words">
        <b>{title}</b>
        {detail && <span>{detail}</span>}
      </span>
      {meta && <span className="standing-attention-meta">{meta}</span>}
      {actions && <span className="standing-attention-actions">{actions}</span>}
    </li>
  );
}

function NeedsView(_: StandingEntryProps) {
  const page = useAgentPage();
  const { labels, stream } = useStanding();
  const zone = stream.getState().timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [openMap, setOpenMap] = useState<Record<string, boolean>>({});
  const { agent } = page;
  const items = agentAttention(agent);
  const others = items.filter((item) => item.kind !== "need");
  const open = [...page.needs].sort((a, b) => b.since - a.since);
  const chosen = open[0] ? needKey(open[0].runId, open[0].index) : null;
  const outcomes = [...page.needOutcomes.values()];
  const runOf = (runId: string) => (agent.history ?? []).find((run) => run.runId === runId);
  return (
    <section className="standing-needs" aria-label={tr("agents.needsTitle")}>
      <p className="standing-kicker">{tr("agents.needsTitle")}</p>
      {others.length > 0 && (
        <ul className="standing-attention" aria-label={tr("agents.needsYou")}>
          {others.map((item) => <AttentionRow key={item.key} item={item} />)}
        </ul>
      )}
      {open.length > 0 && (
        <StandingFolds label={tr("agents.needsTitle")}>
          {open.map((need) => {
            const key = needKey(need.runId, need.index);
            const item = items.find((candidate): candidate is Extract<AttentionItem, { kind: "need" }> => candidate.kind === "need" && needKey(candidate.need.runId, candidate.need.index) === key);
            const isOpen = openMap[key] ?? key === chosen;
            const day = dayOf(need.since, zone);
            return (
              <li key={key}>
                <StandingFold
                  title={need.text}
                  gist={key === chosen ? undefined : labels.date(day)}
                  open={isOpen}
                  onToggle={() => { setOpenMap((current) => ({ ...current, [key]: !isOpen })); page.touch(); }}
                >
                  <div className="standing-need-body">
                    {need.detail && <p className="standing-note">{need.detail}</p>}
                    <NeedFiles url={need.url} run={runOf(need.runId)} />
                    {item && <NeedActions need={item} isOpen={isOpen} />}
                    <NeedReportLink since={need.since} runId={need.runId} />
                  </div>
                </StandingFold>
              </li>
            );
          })}
        </StandingFolds>
      )}
      {outcomes.map((outcome) => {
        const run = outcome.run ?? runOf(outcome.need.runId);
        const outcomeText = outcome.state === "sending" ? tr("agents.sending")
          : outcome.state === "sent" ? tr("agents.need.approvedAtValue", { time: labels.time(outcome.at ?? Date.now()) })
            : outcome.state === "failed" ? tr("agents.need.sendFailed")
              : outcome.state === "declined" ? tr("agents.need.declinedAtValue", { time: labels.time(outcome.at ?? Date.now()) })
                : tr("agents.need.done");
        return (
          <article key={outcome.key} className="standing-offer standing-need-answered" data-state="answered" aria-label={outcome.need.text}>
            <h3 className="standing-title">{outcome.need.text}</h3>
            {outcome.need.detail && <p className="standing-note">{outcome.need.detail}</p>}
            <NeedFiles url={outcome.need.url} run={run} />
            <p className="standing-note">{outcomeText}</p>
            <div className="standing-offer-actions">
              {outcome.state === "failed" && (
                <StandingAct onClick={() => void page.retryNeed(outcome.need)}>{tr("agents.need.tryAgain")}</StandingAct>
              )}
              {outcome.state === "declined" && (
                <StandingAct onClick={() => void page.undoNeed(outcome)}>{tr("agents.need.undo")}</StandingAct>
              )}
              <NeedReportLink since={outcome.need.since} runId={outcome.need.runId} />
            </div>
          </article>
        );
      })}
    </section>
  );
}

// ---- notes, paused and draft ----------------------------------------------

function NoteView({ entry, past }: StandingEntryProps) {
  const { agent } = useAgentPage();
  const data = entry.data as { noteId?: string; text?: string; by?: string };
  const when = typeof agent.nextRunAt === "number"
    ? (new Date(agent.nextRunAt).toDateString() === new Date().toDateString()
      ? tr("agents.noteReadAtTodayValue", { time: timeOf(agent.nextRunAt) })
      : tr("agents.noteReadAtValue", { when: formatWake(agent.nextRunAt) }))
    : tr("agents.noteReadLater");
  return (
    <StandingRecord
      icon={ClockIcon}
      past={past}
      actions={data.noteId && (
        <StandingAct onClick={() => void dropWakeNote(agent, data.noteId!)}>{tr("agents.noteDrop")}</StandingAct>
      )}
    >
      <b>{when}</b> {data.text ?? entry.text ?? ""}
      {data.by === "agent" && <span> · {tr("agents.nextWakeByAgent")}</span>}
    </StandingRecord>
  );
}

function PausedView({ entry }: StandingEntryProps) {
  const page = useAgentPage();
  const { live, agent } = page;
  const draft = live.phase === "draft";
  const text = draft ? tr("agents.draftNotice") : tr("agents.pausedNotice");
  const [busy, setBusy] = useState(false);
  return (
    <div className="standing-paused">
      <StandingSaid entry={{ ...entry, kind: "them", text }} />
      <div className="standing-offer-actions">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => {
          setBusy(true);
          void pauseAgent(agent, false).finally(() => setBusy(false));
        }}>{draft ? tr("scheduleview.activate") : tr("agents.resumeChecks")}</Button>
      </div>
    </div>
  );
}

function YouView({ entry }: StandingEntryProps) {
  const queued = !!(entry.data as { queued?: boolean } | undefined)?.queued;
  return (
    <>
      <StandingYou entry={entry} />
      {queued && <StandingMishap side="you" icon={ClockIcon}>{tr("standing.queued")}</StandingMishap>}
    </>
  );
}

export const agentKinds = {
  you: { view: YouView },
  report: { view: ReportEntry, name: tr("agents.reportLabel"), stands: "turn" as const, ownTime: true },
  failed: { view: ReportEntry, name: tr("agents.failedLabel"), stands: "turn" as const, ownTime: true },
  quiet: { view: QuietView, gathered: QuietChecks, name: tr("agents.quietChecksName"), stands: "part" as const, ownTime: true, gathers: true, quiet: true },
  needs: { view: NeedsView, stands: "turn" as const, ownTime: true },
  note: { view: NoteView, name: tr("agents.noteName"), stands: "part" as const },
  paused: { view: PausedView, stands: "turn" as const, ownTime: true },
};
