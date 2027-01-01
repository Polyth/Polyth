// The finer settings of an agent, for whoever wants them: each a folded row
// under "Fine-tuning" that says its value, or that it is as every agent has it.
import { useMemo, useState, type ReactNode } from "react";
import { type AgentEventLogEntryDto, type AgentEventSourceDto, type AgentEventTriggerDto, type ScheduleTaskDto } from "@polyth/session/web-api";
import { useStore } from "../../../apps/web/src/store.ts";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import {
  Button, ChevronRightIcon, confirmAlert, Menu, Notice, PlusIcon, Select, Switch, Textarea, TextInput, type MenuEntry,
} from "../../../apps/web/src/components/ui/index.ts";
import { composeAgentPrompt } from "../src/agentPrompt.ts";
import { beatsPerDay, CHECKLIST_LIMIT, clockOf, HEARTBEAT_STEPS } from "../src/agentHeartbeat.ts";
import { WEEK_MS } from "../src/agentReview.ts";
import { viewToCadence } from "../src/cadenceView.ts";
import AgentFileEditor from "./AgentFileEditor.tsx";
import { AgentChoice, AgentLine } from "./AgentFold.tsx";
import { reviewAgent } from "./agentActions.ts";
import { dayLabel } from "./agentDates.ts";
import EventTriggerRow from "./EventTriggerRow.tsx";
import {
  charterTokens, emptyDraft, heartbeatOf, heartbeatRests, newEventTrigger, parseBudget, type AgentDraftState, type ContextMode,
} from "./agentModel.ts";
import { intervalLabel } from "./agentText.ts";
import { formatWake } from "./agentTime.ts";

export interface PanelProps { draft: AgentDraftState; onChange: (next: AgentDraftState) => void }

/** "08:00" → 480; anything else → undefined. */
const minutesOf = (value: string): number | undefined => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : undefined;
};

/** The same words as a chat's memory card; a rolling thread also has "later",
 *  because here Polyth itself decides when it is full. */
const ROTATE_PRESETS = { earlier: 40, usual: 60, later: 80 } as const;

// ---- what the folded rows say -------------------------------------------------
const STANDARD = emptyDraft("");
const joined = (parts: ReadonlyArray<string | false | undefined>): string => parts.filter(Boolean).join(" · ");
const contextLabel = (mode: ContextMode): string =>
  tr(mode === "rolling" ? "agents.contextRolling" : mode === "session" ? "agents.contextSession" : "agents.contextFresh");
const overlapLabel = (overlap: AgentDraftState["overlap"]): string =>
  tr(overlap === "skip" ? "agents.overlapSkip" : overlap === "queue" ? "agents.overlapQueue" : "agents.overlapParallel");
const failuresLabel = (count: number): string => count === 0 ? tr("agents.never") : tr("agents.failuresValue", { count });

/** What differs from a new agent, in a few words; empty when nothing does. */
export const fineValues = {
  wakes: (draft: AgentDraftState): string => joined([
    draft.heartbeatOn && tr(draft.heartbeatRandom ? "agents.heartbeatShortRandom" : "agents.heartbeatShortValue", { interval: intervalLabel(draft.heartbeatEvery) }),
    draft.eventTriggers.length > 0 && tr("agents.wakesEventsValue", { count: draft.eventTriggers.length }),
  ]),
  memory: (draft: AgentDraftState): string => {
    const rolling = draft.context === "rolling";
    return joined([
      !rolling && contextLabel(draft.context),
      rolling && draft.rotateAtPercent !== STANDARD.rotateAtPercent && tr("agents.rotateAtValue", { percent: draft.rotateAtPercent }),
      rolling && draft.whenFull !== STANDARD.whenFull && tr("agents.whenFullCompact"),
      rolling && draft.keepWarm !== STANDARD.keepWarm && tr("agents.keepWarm"),
      draft.context !== "session" && !draft.heartbeatOn && draft.conversations !== STANDARD.conversations && tr("agents.convModeManual"),
    ]);
  },
  failures: (draft: AgentDraftState): string => joined([
    draft.catchUp !== STANDARD.catchUp && tr("scheduleview.catchUpSkip"),
    draft.overlap !== STANDARD.overlap && overlapLabel(draft.overlap),
    draft.pauseAfterFailures !== STANDARD.pauseAfterFailures && failuresLabel(draft.pauseAfterFailures),
  ]),
  limits: (draft: AgentDraftState): string => {
    const { budget } = parseBudget(draft);
    return joined((["runsPerDay", "tokensPerDay", "costPerDay"] as const)
      .map((key) => budget[key] !== undefined && `${tr(`agents.${key}`)}: ${budget[key]!.toLocaleString(getLocale())}`));
  },
  review: (draft: AgentDraftState): string => (draft.review ? "" : tr("agents.review.off")),
};

// ---- the panels ----------------------------------------------------------------
function eventLogLabel(entry: AgentEventLogEntryDto): string {
  const count = entry.count;
  if (entry.outcome === "fired") return tr("agents.logFiredValue", { count });
  if (entry.outcome === "rate-limited") return tr("agents.logRateLimitedValue", { count });
  if (entry.outcome === "chain-limit") return tr("agents.logChainLimit");
  if (entry.outcome === "budget") return tr("agents.logBudget");
  if (entry.outcome === "script-skip") return tr("agents.logScriptSkip") + (entry.text ? ` — ${entry.text}` : "");
  if (entry.outcome === "script-pause") return tr("agents.logScriptPause") + (entry.text ? ` — ${entry.text}` : "");
  if (entry.outcome === "script-error") return tr("agents.logScriptErrorValue", { error: entry.text ?? "" });
  if (entry.outcome === "held") return tr("agents.logHeldValue", { count }) + (entry.text ? ` — ${entry.text}` : "");
  return tr("agents.logBusy");
}


export function WakesPanel({ draft, onChange, task, otherAgents, sources, hookUrls, onRenewHook, checkModel }: PanelProps & {
  task: ScheduleTaskDto | null;
  otherAgents: ReadonlyArray<{ id: string; name: string }>;
  sources: readonly AgentEventSourceDto[];
  hookUrls: Readonly<Record<string, string>>;
  onRenewHook?: ((triggerId: string) => Promise<void>) | undefined;
  /** The picker of the model light checks run on. */
  checkModel?: ReactNode;
}) {
  const set = <K extends keyof AgentDraftState>(key: K, value: AgentDraftState[K]) => onChange({ ...draft, [key]: value });
  // One just added is open: it is what the person came for.
  const [added, setAdded] = useState<ReadonlySet<string>>(() => new Set());
  const setTriggers = (eventTriggers: AgentEventTriggerDto[]) => {
    const known = new Set(draft.eventTriggers.map(({ id }) => id));
    const fresh = eventTriggers.filter(({ id }) => !known.has(id)).map(({ id }) => id);
    if (fresh.length) setAdded((now) => new Set([...now, ...fresh]));
    onChange({ ...draft, eventTriggers });
  };
  const remove = async (trigger: AgentEventTriggerDto) => {
    // Its address is known elsewhere, and no other can be put back in its place.
    if (trigger.kind === "webhook" && trigger.hasToken && !await confirmAlert(tr("agents.webhookRemoveBody"), {
      title: tr("agents.webhookRemoveTitle"), confirmLabel: tr("common.remove"), destructive: true,
    })) return;
    setTriggers(draft.eventTriggers.filter(({ id }) => id !== trigger.id));
  };
  const addEntries: MenuEntry[] = [
    { id: "session-failed", label: tr("agents.addWakeSessionFailed"), onSelect: () => setTriggers([...draft.eventTriggers, newEventTrigger("session-failed", draft.eventTriggers)]) },
    { id: "session-completed", label: tr("agents.addWakeSessionCompleted"), onSelect: () => setTriggers([...draft.eventTriggers, newEventTrigger("session-completed", draft.eventTriggers)]) },
    {
      id: "agent",
      label: tr("agents.addWakeAgent"),
      disabled: otherAgents.length === 0,
      ...(otherAgents.length === 0 ? { detail: tr("agents.noOtherAgents") } : {}),
      onSelect: () => setTriggers([...draft.eventTriggers, newEventTrigger("agent", draft.eventTriggers, otherAgents.length === 1 ? otherAgents[0]!.id : "")]),
    },
    { id: "webhook", label: tr("agents.addWakeWebhook"), onSelect: () => setTriggers([...draft.eventTriggers, newEventTrigger("webhook", draft.eventTriggers)]) },
    ...(sources.length ? ["separator" as const] : []),
    ...sources.map((source): MenuEntry => ({
      id: `source-${source.id}`,
      label: tr("agents.addWakeSourceValue", { source: source.label }),
      onSelect: () => setTriggers([...draft.eventTriggers, newEventTrigger("integration", draft.eventTriggers, source.id, source.types.map((type) => type.id))]),
    })),
  ];

  const heartbeat = heartbeatOf(draft);
  const everyLabel = tr(draft.heartbeatRandom ? "agents.heartbeatEveryAbout" : "agents.heartbeatEvery");
  const pace = heartbeat?.random && !heartbeat.checklist && task && heartbeatRests(task)
    ? tr("agents.heartbeatResting")
    : heartbeat && tr("agents.heartbeatPerDayValue", { count: beatsPerDay(heartbeat) });
  return (
    <>
      <AgentLine label={tr("agents.heartbeat")} hint={tr("agents.heartbeatHint")}>
        <Switch
          checked={draft.heartbeatOn} label={tr("agents.heartbeat")}
          // A heartbeat continues one ongoing conversation.
          onChange={(on) => onChange({ ...draft, heartbeatOn: on, ...(on && draft.context !== "rolling" ? { context: "rolling" as ContextMode } : {}) })}
        />
      </AgentLine>
      {heartbeat && (
        <>
          <AgentLine label={tr("agents.heartbeatRandom")} hint={tr("agents.heartbeatRandomHint")}>
            <Switch checked={draft.heartbeatRandom} label={tr("agents.heartbeatRandom")} onChange={(on) => set("heartbeatRandom", on)} />
          </AgentLine>
          <AgentLine label={tr("agents.heartbeatLight")} hint={tr("agents.heartbeatLightHint")}>
            <Switch checked={draft.heartbeatLight} label={tr("agents.heartbeatLight")} onChange={(on) => set("heartbeatLight", on)} />
          </AgentLine>
          {draft.heartbeatLight && checkModel && <AgentLine label={tr("agents.heartbeatModel")}><div className="agent-model">{checkModel}</div></AgentLine>}
          <AgentLine label={everyLabel}>
            <Select
              label={everyLabel}
              align="end"
              value={String(draft.heartbeatEvery)}
              options={[...new Set([...HEARTBEAT_STEPS, draft.heartbeatEvery])].sort((a, b) => a - b)
                .map((minutes) => ({ value: String(minutes), label: intervalLabel(minutes) }))}
              onChange={(value) => set("heartbeatEvery", Number(value))}
            />
          </AgentLine>
          <AgentLine label={tr("agents.heartbeatActive")}>
            <Select
              label={tr("agents.heartbeatActive")}
              align="end"
              value={draft.heartbeatAllDay ? "all" : "hours"}
              options={[
                { value: "hours", label: tr("agents.heartbeatHours") },
                { value: "all", label: tr("agents.heartbeatAllDay") },
              ]}
              onChange={(value) => set("heartbeatAllDay", value === "all")}
            />
          </AgentLine>
          {!draft.heartbeatAllDay && (
            <div className="agent-field-row">
              <label className="agent-field"><span className="agent-field-label">{tr("agents.heartbeatFrom")}</span>
                <TextInput
                  type="time"
                  value={clockOf(draft.heartbeatFrom)}
                  onChange={(event) => {
                    const minutes = minutesOf(event.target.value);
                    if (minutes !== undefined) set("heartbeatFrom", minutes);
                  }}
                />
              </label>
              <label className="agent-field"><span className="agent-field-label">{tr("agents.heartbeatTo")}</span>
                <TextInput
                  type="time"
                  value={clockOf(draft.heartbeatTo % (24 * 60))}
                  onChange={(event) => {
                    const minutes = minutesOf(event.target.value);
                    if (minutes !== undefined) set("heartbeatTo", minutes === 0 ? 24 * 60 : minutes);
                  }}
                />
              </label>
            </div>
          )}
          {!draft.heartbeatAllDay && draft.heartbeatFrom === draft.heartbeatTo % (24 * 60) && (
            <p className="agent-field-error">{tr("agents.blockerHeartbeatHours")}</p>
          )}
          <label className="agent-field">
            <span className="agent-field-label">{tr("agents.heartbeatChecklist")}</span>
            <Textarea
              autoGrow
              minRows={3}
              maxRows={12}
              maxLength={CHECKLIST_LIMIT}
              value={draft.heartbeatChecklist}
              placeholder={tr("agents.heartbeatChecklistPlaceholder")}
              onChange={(event) => set("heartbeatChecklist", event.target.value)}
            />
            <span className="agent-field-hint">{`${pace} · ${draft.heartbeatTimeZone}`}</span>
          </label>
        </>
      )}
      {draft.eventTriggers.map((trigger, index) => (
        <EventTriggerRow
          key={trigger.id}
          trigger={trigger}
          projectId={draft.projectId}
          {...(task ? { agentId: task.id } : {})}
          agents={otherAgents}
          sources={sources}
          begun={added.has(trigger.id)}
          {...(hookUrls[trigger.id] ? { hookUrl: hookUrls[trigger.id] } : {})}
          {...(task && onRenewHook && task.eventTriggers?.some((saved) => saved.id === trigger.id)
            ? { onRenewHook: () => onRenewHook(trigger.id) }
            : {})}
          onChange={(next) => setTriggers(draft.eventTriggers.map((item, i) => i === index ? next : item))}
          onRemove={() => void remove(trigger)}
        />
      ))}
      {draft.eventTriggers.length < 8 && (
        <Menu label={tr("agents.addWake")} align="start" entries={addEntries}>
          {(trigger) => (
            <span><Button size="sm" iconStart={PlusIcon} {...trigger}>{tr("agents.addWake")}</Button></span>
          )}
        </Menu>
      )}
      {task?.eventLog?.length ? (
        <div className="agent-event-log">
          <h4 className="agent-field-label">{tr("agents.recentEventWakes")}</h4>
          <ol>
            {task.eventLog.slice(0, 8).map((entry, index) => (
              <li key={`${entry.at}-${index}`} data-outcome={entry.outcome}>
                <time dateTime={new Date(entry.at).toISOString()}>{formatWake(entry.at)}</time>
                <span>{eventLogLabel(entry)}</span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </>
  );
}

export function MemoryPanel({ draft, onChange }: PanelProps) {
  const set = <K extends keyof AgentDraftState>(key: K, value: AgentDraftState[K]) => onChange({ ...draft, [key]: value });
  const allSessions = useStore((state) => state.sessions);
  const projectSessions = useMemo(
    () => allSessions.filter((session) => session.projectId === draft.projectId && session.status !== "archived"),
    [allSessions, draft.projectId],
  );
  const [rotateCustom, setRotateCustom] = useState(false);
  // Automatic conversations cost extra model use: the person confirms first.
  const [confirmAuto, setConfirmAuto] = useState(false);
  const rotatePreset = rotateCustom
    ? "custom"
    : (Object.entries(ROTATE_PRESETS).find(([, percent]) => percent === draft.rotateAtPercent)?.[0] ?? "custom");
  return (
    <>
      <AgentChoice
        label={tr("agents.sectionContext")}
        value={draft.context}
        onlyChosen
        options={[
          { id: "rolling", label: contextLabel("rolling"), hint: tr("agents.contextRollingHint") },
          { id: "fresh", label: contextLabel("fresh"), hint: tr("agents.contextFreshHint"), disabled: draft.heartbeatOn },
          { id: "session", label: contextLabel("session"), hint: tr("agents.contextSessionHint"), disabled: draft.heartbeatOn },
        ]}
        onChange={(context) => set("context", context)}
      />
      {draft.heartbeatOn && <p className="agent-field-hint">{tr("agents.heartbeatNeedsRolling")}</p>}
      {draft.context === "session" && (
        <>
          <AgentLine label={tr("agents.targetSession")}>
            <Select
              label={tr("agents.targetSession")}
              align="end"
              value={draft.sessionId}
              placeholder={tr("agents.chooseSession")}
              options={projectSessions.map((session) => ({ value: session.id, label: session.title || session.id }))}
              onChange={(value) => set("sessionId", value)}
            />
          </AgentLine>
          {!draft.sessionId && <p className="agent-field-error">{tr("agents.blockerSession")}</p>}
        </>
      )}
      {draft.context !== "session" && !draft.heartbeatOn && (
        confirmAuto ? (
          <Notice
            tone="warning"
            role="alert"
            className="agent-conv-mode-confirm"
            heading={tr("agents.convModeConfirmTitle")}
            actions={(
              <>
                <Button size="sm" onClick={() => setConfirmAuto(false)}>{tr("common.cancel")}</Button>
                <Button size="sm" variant="primary" onClick={() => { setConfirmAuto(false); set("conversations", "auto"); }}>
                  {tr("agents.convModeConfirmEnable")}
                </Button>
              </>
            )}
          >
            <p>{tr("agents.convModeConfirmBody")}</p>
            <p>{draft.context === "rolling" ? tr("agents.convModeConfirmUsageRolling") : tr("agents.convModeConfirmUsage")}</p>
          </Notice>
        ) : (
          <AgentLine
            label={tr("agents.conversations")}
            hint={draft.conversations === "manual" ? tr("agents.convModeManualHint")
              : draft.context === "rolling" ? tr("agents.convModeAutoRollingHint") : tr("agents.convModeAutoHint")}
          >
            <Select
              label={tr("agents.conversations")}
              align="end"
              value={draft.conversations}
              options={[
                { value: "manual", label: tr("agents.convModeManual") },
                { value: "auto", label: tr("agents.convModeAuto") },
              ]}
              onChange={(value) => {
                if (value === "auto" && draft.conversations !== "auto") setConfirmAuto(true);
                else set("conversations", value as AgentDraftState["conversations"]);
              }}
            />
          </AgentLine>
        )
      )}
      {draft.context === "rolling" && (
        <>
          <AgentLine label={tr("agents.whenFull")} hint={draft.whenFull === "compact" ? tr("agents.whenFullCompactHint") : tr("agents.whenFullNewHint")}>
            <Select
              label={tr("agents.whenFull")}
              align="end"
              value={draft.whenFull}
              options={[
                { value: "new-session", label: tr("agents.whenFullNew") },
                { value: "compact", label: tr("agents.whenFullCompact") },
              ]}
              onChange={(value) => set("whenFull", value as AgentDraftState["whenFull"])}
            />
          </AgentLine>
          <AgentLine
            label={tr("agents.rotateWhen")}
            hint={rotatePreset !== "custom" ? tr("agents.rotateWhenHint", { percent: `${draft.rotateAtPercent}%` }) : undefined}
          >
            <Select
              label={tr("agents.rotateWhen")}
              align="end"
              value={rotatePreset}
              options={[
                { value: "earlier", label: tr("agents.rotateEarlier") },
                { value: "usual", label: tr("agents.rotateUsual") },
                { value: "later", label: tr("agents.rotateLater") },
                { value: "custom", label: tr("agents.rotateCustom") },
              ]}
              onChange={(value) => {
                setRotateCustom(value === "custom");
                if (value !== "custom") set("rotateAtPercent", ROTATE_PRESETS[value as keyof typeof ROTATE_PRESETS]);
              }}
            />
          </AgentLine>
          {rotatePreset === "custom" && (
            <label className="agent-field">
              <span className="agent-field-label">{tr("agents.rotateAt")}</span>
              <span className="agent-range">
                <input
                  type="range"
                  min={30}
                  max={90}
                  step={5}
                  value={draft.rotateAtPercent}
                  aria-valuetext={`${draft.rotateAtPercent}%`}
                  onChange={(event) => set("rotateAtPercent", Number(event.target.value))}
                />
                <output>{draft.rotateAtPercent}%</output>
              </span>
              <span className="agent-field-hint">{tr("agents.rotateAtHint")}</span>
            </label>
          )}
          <AgentLine label={tr("agents.keepWarm")} hint={tr("agents.keepWarmHint")}>
            <Switch checked={draft.keepWarm === "auto"} label={tr("agents.keepWarm")} onChange={(on) => set("keepWarm", on ? "auto" : "off")} />
          </AgentLine>
        </>
      )}
    </>
  );
}

export function FailuresPanel({ draft, onChange }: PanelProps) {
  const set = <K extends keyof AgentDraftState>(key: K, value: AgentDraftState[K]) => onChange({ ...draft, [key]: value });
  return (
    <>
      {draft.scheduled && (
        <AgentLine label={tr("scheduleview.ifMissed")}>
          <Select
            label={tr("scheduleview.ifMissed")}
            align="end"
            value={draft.catchUp}
            options={[
              { value: "once", label: tr("scheduleview.catchUpOnce") },
              { value: "skip", label: tr("scheduleview.catchUpSkip") },
            ]}
            onChange={(value) => set("catchUp", value as AgentDraftState["catchUp"])}
          />
        </AgentLine>
      )}
      <AgentLine label={tr("agents.ifStillRunning")}>
        <Select
          label={tr("agents.ifStillRunning")}
          align="end"
          value={draft.overlap}
          options={(["skip", "queue", "parallel"] as const).map((value) => ({ value, label: overlapLabel(value) }))}
          onChange={(value) => set("overlap", value as AgentDraftState["overlap"])}
        />
      </AgentLine>
      <AgentLine label={tr("agents.stopAfterFailures")}>
        <Select
          label={tr("agents.stopAfterFailures")}
          align="end"
          value={String(draft.pauseAfterFailures)}
          options={[...new Set([0, 2, 3, 5, draft.pauseAfterFailures])].sort((a, b) => a - b).map((count) => ({ value: String(count), label: failuresLabel(count) }))}
          onChange={(value) => set("pauseAfterFailures", Number(value))}
        />
      </AgentLine>
    </>
  );
}

export function LimitsPanel({ draft, onChange }: PanelProps) {
  const invalid = new Set(parseBudget(draft).invalid);
  return (
    <>
      {(["runsPerDay", "tokensPerDay", "costPerDay"] as const).map((key) => (
        <label key={key} className="agent-line">
          <span className="agent-line-label">{tr(`agents.${key}`)}</span>
          <TextInput
            className="agent-limit"
            inputMode={key === "costPerDay" ? "decimal" : "numeric"}
            value={draft[key]}
            invalid={invalid.has(key)}
            placeholder={tr("agents.noLimit")}
            onChange={(event) => onChange({ ...draft, [key]: event.target.value })}
          />
          {key === "costPerDay" && <span className="agent-field-hint">{tr("agents.costHint")}</span>}
        </label>
      ))}
      {invalid.size > 0 && <p className="agent-field-error" role="alert">{tr("agents.blockerBudget")}</p>}
      <p className="agent-field-hint">{tr("agents.budgetNote")}</p>
    </>
  );
}

/** The weekly look at its work: on or off, what the last one came to, and one more now. */
export function ReviewPanel({ draft, onChange, task, onOpen }: PanelProps & {
  task: ScheduleTaskDto | null;
  onOpen?: ((sessionId: string) => void) | undefined;
}) {
  const [asked, setAsked] = useState(false);
  const last = task?.lastReview;
  const running = asked || last?.state === "running";
  const worked = task?.history?.some(({ startedAt, status }) => startedAt > Date.now() - WEEK_MS && status !== "skipped" && status !== "running");
  return (
    <>
      <AgentLine label={tr("agents.review.weekly")} hint={tr("agents.review.hint")}>
        <Switch checked={draft.review} label={`${tr("agents.review.title")}: ${tr("agents.review.weekly")}`} onChange={(review) => onChange({ ...draft, review })} />
      </AgentLine>
      {last && (
        <AgentLine label={tr("agents.review.last")}>
          <Button size="sm" variant="ghost" iconEnd={ChevronRightIcon} disabled={!onOpen} onClick={() => onOpen?.(last.sessionId)}>
            {last.state === "running" ? tr("agents.review.running")
              : `${dayLabel(last.at)} · ${last.state === "failed" ? tr("agents.review.failed")
                : last.proposed ? tr("agents.review.proposedValue", { count: last.proposed }) : tr("agents.review.nothing")}`}
          </Button>
        </AgentLine>
      )}
      {task && (
        <div className="agent-fold-actions">
          <Button
            size="sm" busy={running} disabled={running || !worked}
            onClick={() => { setAsked(true); void reviewAgent(task).finally(() => setAsked(false)); }}
          >{tr("agents.review.run")}</Button>
          {!worked && <span className="agent-field-hint">{tr("agents.review.noWork")}</span>}
        </div>
      )}
    </>
  );
}

export function FilePanel({ draft, onChange, task, fileId, readOnly, onFileError, actions }: PanelProps & {
  task: ScheduleTaskDto | null; fileId: string; readOnly: boolean; onFileError: (error: string) => void; actions?: ReactNode;
}) {
  const [text, setText] = useState(false);
  const heartbeat = heartbeatOf(draft);
  const firstRun = useMemo(() => composeAgentPrompt(
    {
      prompt: draft.charter || "…",
      cadence: viewToCadence(draft.view),
      history: task?.history ?? [],
      ...(task?.notebook ? { notebook: task.notebook } : {}),
      ...(heartbeat ? { heartbeat } : {}),
    },
    { trigger: draft.scheduled ? "schedule" : heartbeat ? "heartbeat" : "manual", ...(!draft.scheduled && heartbeat?.light ? { light: true as const } : {}), at: task?.nextRunAt ?? Date.now() },
    { continuing: false },
  ), [draft.charter, draft.view, draft.scheduled, task?.history, task?.notebook, task?.nextRunAt, JSON.stringify(heartbeat)]);
  return (
    <>
      <div className="agent-fold-actions">
        <Button size="sm" aria-expanded={text} onClick={() => setText(!text)}>{tr(text ? "agents.openAsForm" : "agents.openAsFile")}</Button>
        {actions}
      </div>
      {text && <AgentFileEditor draft={draft} fileId={fileId} readOnly={readOnly} onChange={onChange} onError={onFileError} />}
      <details className="agent-dry-run">
        <summary>
          {tr("agents.firstRunSends")}
          <span>{tr("agents.firstRunTokensValue", { count: charterTokens(firstRun).toLocaleString(getLocale()) })}</span>
        </summary>
        <pre>{firstRun}</pre>
      </details>
    </>
  );
}
