// Everything an agent is set to, as rows that say their value and open in
// place: what most people change first, and under "Fine-tuning" the rest.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { HarnessSelection, Project } from "@polyth/contracts";
import type { WebPackageHost } from "@polyth/web-sdk";
import { api, type AgentEventSourceDto, type ScheduleTaskDto } from "@polyth/session/web-api";
import ModelPicker, { modelChipDisplay } from "@polyth/models/model-picker";
import { useHarnessColors, useOtherHarnessModels, useRuntimeCatalog } from "@polyth/models/runtime-catalog";
import { useStore } from "../../../apps/web/src/store.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  AssistIcon, BellIcon, BrainIcon, Button, ChatIcon, ChevronDownIcon, CodeIcon, EditIcon, GaugeIcon, HeartbeatIcon, Icon, JudgeIcon, Notice, ReadFileIcon,
  ScheduleIcon, Select, ShieldIcon, Switch, Textarea, TextInput, ViewOptionsIcon, WarningIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { AGENT_ICON_IDS } from "../src/agentPrompt.ts";
import { defaultWeeklyView, validateCadenceView, viewToCadence } from "../src/cadenceView.ts";
import AgentGlyph, { AgentStandingMark } from "./AgentGlyph.tsx";
import { AgentChoice, AgentFold, AgentFoldHead, AgentLine, FoldsProvider, scrollerOf, useFolds } from "./AgentFold.tsx";
import { FailuresPanel, FilePanel, fineValues, LimitsPanel, MemoryPanel, ReviewPanel, WakesPanel } from "./AgentFine.tsx";
import { onAgentPageRequest, takeAgentSettingsRow } from "./agentsStore.ts";
import { formatWake } from "./agentTime.ts";
import {
  AGENT_COLORS, routeHarnessId, routeWithHarness, routeWithModel, type AgentDraftState, type AgentRoute, type PermissionChoice,
} from "./agentModel.ts";
import PlannerProjectPicker from "./PlannerProjectPicker.tsx";
import BackupModels from "./BackupModels.tsx";
import PlannerScheduleFields, { type EditableCadenceView } from "./PlannerScheduleFields.tsx";
import { recurrenceSummary } from "./plannerShared.ts";

/** What the page of an agent puts among the settings. */
export interface EditorSlots {
  /** The page names the agent itself: a phone's head shows its mark alone. */
  who?: { status: string; working: boolean };
  /** Under the name: what can be done with it now. */
  actions?: ReactNode;
  /** After what most people change: the agent's other pages. */
  places?: ReactNode;
  /** How its conversation is shown here. */
  view?: { value: string; content: ReactNode };
  /** What can be done with its file. */
  file?: ReactNode;
  end?: ReactNode;
}

const PERMISSION_CHOICES: readonly PermissionChoice[] = ["inherit", "ask", "routine", "all"];

// Fine-tuning open or not: one choice for every agent, kept in this browser.
const FINE_KEY = "polyth.agents.advancedSettings";
const fineListeners = new Set<() => void>();
function readFine(): boolean {
  try { return globalThis.localStorage?.getItem(FINE_KEY) === "1"; } catch { return false; }
}
function writeFine(on: boolean): void {
  try {
    if (on) globalThis.localStorage?.setItem(FINE_KEY, "1");
    else globalThis.localStorage?.removeItem(FINE_KEY);
  } catch { /* private mode: this window only */ }
  for (const listener of fineListeners) listener();
}
const watchFine = (listener: () => void) => { fineListeners.add(listener); return () => { fineListeners.delete(listener); }; };

/** The first sentence, for a row that has room for two lines. */
const firstSentence = (text: string): string => {
  const line = text.split(/\n+/).map((part) => part.trim()).find(Boolean) ?? "";
  return line.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? line;
};

const TEXT = 'textarea, input:not([type="checkbox"], [type="radio"], [type="range"])';
const isText = (target: EventTarget | null): boolean => target instanceof Element && target.matches(TEXT);

/** The models an agent's route can choose from. */
export function useRouteCatalog(projectId: string, spaceId: string | undefined, route: AgentRoute) {
  const globalModels = useStore((state) => state.models);
  const globalAgents = useStore((state) => state.agents);
  const chosenHarnessId = routeHarnessId(route);
  const catalog = useRuntimeCatalog(null, globalModels, globalAgents, {
    ...(spaceId ? { spaceId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(chosenHarnessId ? { harnessId: chosenHarnessId } : {}),
  });
  const harnessId = chosenHarnessId ?? catalog.harnessId;
  const models = useMemo(
    () => harnessId ? catalog.models.filter((candidate) => !candidate.harnessId || candidate.harnessId === harnessId) : catalog.models,
    [catalog.models, harnessId],
  );
  return { models, harnessId, loading: catalog.discovery.state === "pending" };
}

/** What an agent runs on: the catalog, the picker and the harness tabs the
 *  chat composer uses. In the agent's settings and in its own composer. */
export function AgentRoutePicker({ projectId, spaceId, route, onChange, host, direction = "down", triggerStyle = "chip", emptyLabel = tr("agents.modelDefault"), pinned = false }: {
  projectId: string;
  spaceId?: string;
  route: AgentRoute;
  onChange: (next: AgentRoute) => void;
  host?: WebPackageHost;
  direction?: "up" | "down";
  triggerStyle?: "chip" | "field";
  /** What it runs on while no model is chosen. */
  emptyLabel?: string;
  /** A chosen model always carries its harness, as a backup does. */
  pinned?: boolean;
}) {
  const { models, harnessId, loading } = useRouteCatalog(projectId, spaceId, route);
  const otherHarnesses = useOtherHarnessModels({
    ...(spaceId ? { spaceId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(harnessId ? { excludeHarnessId: harnessId } : {}),
  });
  const harnessColors = useHarnessColors(projectId || undefined, spaceId);
  return (
    <ModelPicker
      models={models}
      otherHarnesses={otherHarnesses}
      harnessColors={harnessColors}
      triggerStyle={triggerStyle}
      {...(harnessId ? { harnessId } : {})}
      {...(route.model ? { value: route.model, thinking: route.model.variant || null } : {})}
      emptyLabel={emptyLabel}
      direction={direction}
      catalogLoading={loading}
      header={host ? (
        <host.ui.Slot
          slot="modelPicker.header"
          context={{
            ...(spaceId ? { spaceId } : {}),
            ...(projectId ? { projectId } : {}),
            harnessSelection: route.harness,
            ...(harnessId ? { resolvedHarnessId: harnessId } : {}),
            pendingHarnessSelection: route.harness,
            onSelectHarness: (selection: HarnessSelection) => onChange(routeWithHarness(route, selection)),
          }}
        />
      ) : undefined}
      onPick={(model) => onChange(routeWithModel(route, model && pinned && harnessId ? { harnessId, ...model } : model))}
    />
  );
}

export default function AgentEditor({
  draft,
  onChange,
  onSettled,
  charter = null,
  onCharter,
  projects,
  task,
  readOnly = false,
  host,
  footer,
  otherAgents = [],
  sources = [],
  hookUrls = {},
  fileId,
  onFileError,
  onRenewHook,
  slots = {},
}: {
  draft: AgentDraftState;
  onChange: (next: AgentDraftState) => void;
  /** Nothing is being written any more: what was changed can be saved. */
  onSettled?: () => void;
  /** Instructions being written and not confirmed yet. */
  charter?: string | null;
  /** Without it the instructions are part of the draft from the first letter. */
  onCharter?: (text: string | null) => void;
  projects: readonly Project[];
  /** The saved agent when editing; drives the preview's journal context. */
  task: ScheduleTaskDto | null;
  /** Repository-managed agents: their definition lives in a file. */
  readOnly?: boolean;
  host?: WebPackageHost;
  footer?: ReactNode;
  /** Agents this one may wake after (never itself). */
  otherAgents?: ReadonlyArray<{ id: string; name: string }>;
  /** Registered integration sources. */
  sources?: readonly AgentEventSourceDto[];
  /** Webhook URLs issued by the last save, by wake id (shown once). */
  hookUrls?: Readonly<Record<string, string>>;
  /** Id the agent has (or would have) as `.agents/agents/<id>.md`. */
  fileId: string;
  /** An invalid "Edit as file" text, which blocks saving; "" when valid. */
  onFileError: (error: string) => void;
  /** Issue a new address for a saved webhook wake. */
  onRenewHook?: (triggerId: string) => Promise<void>;
  slots?: EditorSlots;
}) {
  const root = useRef<HTMLDivElement>(null);
  const hookKey = Object.keys(hookUrls).join(",");
  const folds = useFolds(hookKey ? "wakes" : !task && !draft.name.trim() ? "look" : null);
  const fine = useSyncExternalStore(watchFine, readFine, () => false);
  const [confirmAll, setConfirmAll] = useState(false);
  const set = <K extends keyof AgentDraftState>(key: K, value: AgentDraftState[K]) => onChange({ ...draft, [key]: value });

  // ---- when a change is done --------------------------------------------------
  // A choice is done at once; words are done when the field is left.
  const settled = useRef(onSettled);
  settled.current = onSettled;
  useEffect(() => {
    const at = document.activeElement;
    if (!at || !root.current?.contains(at) || !(isText(at) || at.matches('[type="range"]'))) settled.current?.();
  }, [draft]);
  /** The draft as it was when the field was entered: Escape goes back to it. */
  const entered = useRef<AgentDraftState | null>(null);
  const onFocus = (event: FocusEvent) => { if (isText(event.target)) entered.current = draft; };
  const onBlur = (event: FocusEvent) => { entered.current = null; if (event.target.matches("input, textarea")) onSettled?.(); };
  // A finger on a button leaves the field it was in before focused.
  const onClick = (event: MouseEvent) => { if (!isText(event.target)) onSettled?.(); };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!isText(event.target) || event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement)) onSettled?.();
    if (event.key === "Escape" && entered.current && entered.current !== draft) {
      event.preventDefault();
      onChange(entered.current);
    }
  };

  // A guide leads to one row of these settings.
  const shownAgent = task?.id;
  useEffect(() => {
    if (!shownAgent) return;
    const show = () => { const row = takeAgentSettingsRow(shownAgent); if (row) folds.show(row); };
    show();
    return onAgentPageRequest(show);
  }, [shownAgent]);

  // A freshly issued webhook URL is shown once: bring it into view.
  useEffect(() => {
    if (!hookKey) return;
    if (!readFine()) writeFine(true);
    folds.show("wakes");
    const frame = requestAnimationFrame(() => {
      const hook = root.current?.querySelector<HTMLElement>(".agent-hook-url")?.closest<HTMLElement>(".agent-hook");
      const scroller = hook && scrollerOf(hook);
      if (hook && scroller) scroller.scrollTop += hook.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3;
    });
    return () => cancelAnimationFrame(frame);
  }, [hookKey]);

  const spaceId = projects.find((item) => item.id === draft.projectId)?.spaceId;
  const { models } = useRouteCatalog(draft.projectId, spaceId, draft);
  const modelName = draft.model ? modelChipDisplay({ models, value: draft.model, emptyLabel: tr("agents.modelDefault") }).label : tr("agents.modelDefault");

  const editableView: EditableCadenceView | null = draft.view.mode === "once" || draft.view.mode === "weekly" || draft.view.mode === "monthly"
    ? draft.view
    : null;
  const cadenceOk = validateCadenceView(draft.view).ok;
  const wakeSummary = draft.scheduled
    ? cadenceOk ? recurrenceSummary(viewToCadence(draft.view)) : tr("agents.blockerSchedule")
    : tr("agents.onDemand");

  // Next wakes, from the same cadence path the executor uses.
  const [upcoming, setUpcoming] = useState<number[]>([]);
  const cadenceKey = draft.scheduled && cadenceOk ? JSON.stringify(viewToCadence(draft.view)) : "";
  useEffect(() => {
    if (!cadenceKey) { setUpcoming([]); return; }
    let live = true;
    const timer = setTimeout(() => {
      void api.schedulePreview(JSON.parse(cadenceKey), 5)
        .then((preview) => { if (live) setUpcoming(Array.isArray(preview?.runs) ? preview.runs : []); })
        .catch(() => { if (live) setUpcoming([]); });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [cadenceKey]);

  const showWakes = () => { writeFine(true); folds.show("wakes"); };
  const words = charter ?? draft.charter;
  const permissionHint = (choice: PermissionChoice): string => (choice === "routine" || choice === "all"
    ? `${tr(`agents.permission.${choice}`)}. ${tr(`agents.permissionHint.${choice}`)}` : tr(`agents.permissionHint.${choice}`));
  const notifyLabel = { alerts: tr("agents.notifyAlerts"), updates: tr("agents.notifyUpdates"), off: tr("agents.notifyOff") };

  const lookPanel = (
    <>
      <label className="agent-field">
        <span className="agent-field-label">{tr("agents.name")}</span>
        <TextInput
          value={draft.name}
          invalid={!draft.name.trim()}
          placeholder={tr("agents.namePlaceholder")}
          onChange={(event) => set("name", event.target.value)}
        />
        {task && !draft.name.trim() && <span className="agent-field-error">{tr("agents.blockerName")}</span>}
      </label>
      <label className="agent-field">
        <span className="agent-field-label">{tr("agents.purpose")}</span>
        <TextInput
          value={draft.description}
          placeholder={tr("agents.purposePlaceholder")}
          onChange={(event) => set("description", event.target.value)}
        />
      </label>
      <div className="agent-field">
        <span className="agent-field-label" id="agent-look-label">{tr("agents.look")}</span>
        <div className="agent-look" role="group" aria-labelledby="agent-look-label">
          <div className="agent-icon-grid">
            {AGENT_ICON_IDS.map((icon) => (
              <button
                key={icon}
                type="button"
                className="agent-icon-choice"
                aria-pressed={draft.icon === icon}
                aria-label={tr("agents.iconValue", { icon })}
                onClick={() => set("icon", icon)}
              >
                <AgentGlyph icon={icon} color={draft.icon === icon ? draft.color : "neutral"} size="sm" />
              </button>
            ))}
          </div>
          <div className="agent-color-row">
            {AGENT_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                className="agent-color-choice"
                data-color={color}
                aria-pressed={draft.color === color}
                aria-label={tr(`agents.color.${color}`)}
                onClick={() => set("color", color)}
              />
            ))}
          </div>
        </div>
      </div>
      <AgentLine label={tr("scheduleview.project")}>
        <PlannerProjectPicker
          label={tr("scheduleview.project")}
          projects={projects}
          value={draft.projectId || null}
          onChange={(id) => {
            if (!id || id === draft.projectId) return;
            onChange({ ...draft, projectId: id, model: undefined, sessionId: "" });
          }}
        />
      </AgentLine>
    </>
  );
  const lookRow = (
    <AgentFold id="look" icon={EditIcon} label={tr("agents.rowLook")} value={draft.name.trim() || tr("agents.blockerName")} disabled={readOnly}>
      {lookPanel}
    </AgentFold>
  );

  // A scheduled message and an agent of a repository file are not reviewed.
  const reviewed = !readOnly && draft.context !== "session";
  const rows = {
    wakes: fineValues.wakes(draft), memory: fineValues.memory(draft), failures: fineValues.failures(draft), limits: fineValues.limits(draft),
    review: reviewed ? fineValues.review(draft) : "",
  };
  const names = {
    wakes: tr("agents.wakesOther"), memory: tr("agents.memoryTalks"), failures: tr("agents.failures"), limits: tr("agents.limits"), review: tr("agents.review.title"),
  };
  const changedRows = (Object.keys(rows) as Array<keyof typeof rows>).filter((id) => rows[id]).map((id) => names[id]);
  const standard = tr("agents.standard");

  return (
    <div ref={root} className="agent-editor" onFocus={onFocus} onBlur={onBlur} onClick={onClick} onKeyDown={onKeyDown}>
      <FoldsProvider value={folds}>
        {slots.who && (
          <AgentFoldHead
            id="look" name={draft.name.trim() || tr("agents.untitled")} status={slots.who.status} sign={folds.open === "look" ? ChevronDownIcon : EditIcon} disabled={readOnly}
            mark={<AgentStandingMark icon={draft.icon} working={slots.who.working} />}
          >
            {lookPanel}
          </AgentFoldHead>
        )}
        {slots.actions}
        {readOnly && <p className="agent-control-note">{tr("agents.fileReadOnly")}</p>}

        <div className="agent-folds">
          {!task && lookRow}
          <AgentFold id="charter" icon={ReadFileIcon} label={tr("agents.rowWhat")} value={draft.description.trim() || firstSentence(draft.charter) || tr("agents.blockerCharter")}>
            <Textarea
              className="agent-charter"
              aria-label={tr("agents.sectionCharter")}
              autoGrow
              minRows={5}
              maxRows={24}
              value={words}
              readOnly={readOnly}
              invalid={!words.trim()}
              placeholder={tr("agents.charterPlaceholder")}
              onChange={(event) => { if (onCharter) onCharter(event.target.value); else set("charter", event.target.value); }}
            />
            {onCharter && !words.trim() && <p className="agent-field-error">{tr("agents.blockerCharter")}</p>}
            {onCharter && charter !== null && (
              <div className="agent-fold-actions">
                <Button size="sm" variant="primary" disabled={!words.trim()} onClick={() => { set("charter", words); onCharter(null); }}>{tr("common.done")}</Button>
                <Button size="sm" variant="ghost" onClick={() => onCharter(null)}>{tr("common.cancel")}</Button>
              </div>
            )}
            {task && !readOnly && <p className="agent-field-hint">{tr("scheduleview.changesApplyToFutureRuns")}</p>}
          </AgentFold>

          <AgentFold id="when" icon={ScheduleIcon} label={tr("agents.sectionWakes")} value={wakeSummary} disabled={readOnly}>
            <AgentLine label={tr("agents.onSchedule")} hint={draft.scheduled ? undefined : tr("agents.byHandNote")}>
              <Switch checked={draft.scheduled} onChange={(next) => set("scheduled", next)} label={tr("agents.onSchedule")} />
            </AgentLine>
            {draft.scheduled && (editableView ? (
              <PlannerScheduleFields view={editableView} disabled={readOnly} onChange={(view) => set("view", view)} />
            ) : (
              <div className="agent-wake-legacy">
                <span>{wakeSummary}</span>
                <Button size="sm" onClick={() => set("view", defaultWeeklyView())}>{tr("scheduleview.changeSchedule")}</Button>
              </div>
            ))}
            {draft.scheduled && !cadenceOk && <p className="agent-field-error">{tr("agents.blockerSchedule")}</p>}
            {draft.scheduled && upcoming.length > 0 && (
              <p className="agent-upcoming">
                <span>{tr("agents.nextWakes")}</span>
                {upcoming.slice(0, 3).map((at) => <time key={at} dateTime={new Date(at).toISOString()}>{formatWake(at)}</time>)}
              </p>
            )}
            {!readOnly && <div className="agent-fold-actions"><Button size="sm" variant="ghost" iconStart={HeartbeatIcon} onClick={showWakes}>{tr("agents.wakesOtherLink")}</Button></div>}
          </AgentFold>

          <AgentFold id="model" icon={AssistIcon} label={tr("agents.model")} value={modelName} disabled={readOnly}>
            <div className="agent-model">
              <AgentRoutePicker
                projectId={draft.projectId}
                {...(spaceId ? { spaceId } : {})}
                route={draft}
                triggerStyle="field"
                {...(host ? { host } : {})}
                onChange={(route) => onChange({ ...draft, model: route.model, harness: route.harness })}
              />
            </div>
            {/* A repository agent's route is written in its file. */}
            {!readOnly && (
              <div data-guide="agent:simple-composer">
                <AgentLine label={tr("agents.simpleComposer")} hint={tr("agents.simpleComposerHint")}>
                  <Switch checked={draft.simpleComposer} label={tr("agents.simpleComposer")} onChange={(on) => set("simpleComposer", on)} />
                </AgentLine>
              </div>
            )}
            <BackupModels
              draft={draft}
              {...(spaceId ? { spaceId } : {})}
              {...(host ? { host } : {})}
              onChange={(backups) => set("backups", backups)}
            />
          </AgentFold>

          <AgentFold id="allowed" icon={ShieldIcon} label={tr("agents.sectionSkills")} value={tr(`agents.allow.${draft.permissions}`)} disabled={readOnly}>
            <AgentChoice
              label={tr("agents.sectionSkills")}
              value={draft.permissions}
              options={PERMISSION_CHOICES.map((id) => ({ id, label: tr(`agents.allow.${id}`), hint: permissionHint(id) }))}
              onChange={(id) => { setConfirmAll(id === "all"); if (id !== "all") set("permissions", id); }}
            />
            {confirmAll && draft.permissions !== "all" ? (
              <Notice
                tone="warning"
                role="alert"
                heading={tr("agents.allowAllTitle")}
                actions={(
                  <>
                    <Button size="sm" onClick={() => setConfirmAll(false)}>{tr("common.cancel")}</Button>
                    <Button size="sm" variant="primary" onClick={() => { setConfirmAll(false); set("permissions", "all"); }}>{tr("agents.allowAllConfirm")}</Button>
                  </>
                )}
              >
                <p>{tr("agents.permissionAllWarning")}</p>
              </Notice>
            ) : <p className="agent-field-hint">{tr("agents.permissionsScope")}</p>}
            <AgentLine label={tr("agents.ifRequestWaits")}>
              <Select
                label={tr("agents.ifRequestWaits")}
                align="end"
                value={draft.approvalAction}
                options={[
                  { value: "wait", label: tr("agents.approvalWait") },
                  { value: "reject", label: tr("agents.approvalReject") },
                  { value: "stop", label: tr("agents.approvalStop") },
                ]}
                onChange={(value) => set("approvalAction", value as AgentDraftState["approvalAction"])}
              />
            </AgentLine>
            {draft.approvalAction !== "wait" && (
              <AgentLine label={tr("agents.approvalAfter")}>
                <Select
                  label={tr("agents.approvalAfter")}
                  align="end"
                  value={String(draft.approvalMinutes)}
                  options={[...new Set([5, 15, 30, 60, 240, draft.approvalMinutes])].sort((a, b) => a - b)
                    .map((minutes) => ({ value: String(minutes), label: tr("agents.minutesValue", { count: minutes }) }))}
                  onChange={(value) => set("approvalMinutes", Number(value))}
                />
              </AgentLine>
            )}
          </AgentFold>

          <AgentFold id="notify" icon={BellIcon} label={tr("agents.sectionReports")} value={notifyLabel[draft.notify]} disabled={readOnly}>
            <AgentChoice
              label={tr("agents.sectionReports")}
              value={draft.notify}
              options={(["alerts", "updates", "off"] as const).map((id) => ({ id, label: notifyLabel[id] }))}
              onChange={(id) => set("notify", id)}
            />
            <p className="agent-field-hint">{tr("agents.reportsBody")}</p>
          </AgentFold>
          {task && !slots.who && lookRow}
        </div>

        {slots.places && <div className="agent-folds">{slots.places}</div>}

        <div className="agent-folds agent-fine">
          <h3 className="agent-fold-title">
            <button type="button" className="agent-fold-head" aria-expanded={fine} onClick={() => writeFine(!fine)}>
              <Icon icon={ViewOptionsIcon} size="lg" />
              <span className="agent-fold-words">
                <span className="agent-fold-label">{tr("agents.fine")}</span>
                {!fine && (
                  <span className="agent-fold-value" data-standard={!changedRows.length || undefined}>
                    {changedRows.length ? tr("agents.fineChangedValue", { list: changedRows.join(", ") }) : tr("agents.fineStandard")}
                  </span>
                )}
              </span>
              <Icon icon={ChevronDownIcon} size="sm" className="agent-fold-sign" />
            </button>
          </h3>
          {fine && (
            <>
              <AgentFold id="wakes" line icon={HeartbeatIcon} label={names.wakes} value={rows.wakes || standard} standard={!rows.wakes} disabled={readOnly}>
                <WakesPanel
                  draft={draft} onChange={onChange} task={task} otherAgents={otherAgents} sources={sources} hookUrls={hookUrls} onRenewHook={onRenewHook}
                  checkModel={(
                    <AgentRoutePicker
                      projectId={draft.projectId}
                      {...(spaceId ? { spaceId } : {})}
                      // Until one is chosen it offers what the agent's own harness has.
                      route={routeHarnessId(draft.heartbeatRoute) ? draft.heartbeatRoute : routeWithModel(draft, undefined)}
                      triggerStyle="field"
                      emptyLabel={tr("agents.heartbeatModelSame")}
                      pinned
                      {...(host ? { host } : {})}
                      onChange={(route) => set("heartbeatRoute", route)}
                    />
                  )}
                />
              </AgentFold>
              <AgentFold id="memory" line icon={BrainIcon} label={names.memory} value={rows.memory || standard} standard={!rows.memory} disabled={readOnly}>
                <MemoryPanel draft={draft} onChange={onChange} />
              </AgentFold>
              <AgentFold id="failures" line icon={WarningIcon} label={names.failures} value={rows.failures || standard} standard={!rows.failures} disabled={readOnly}>
                <FailuresPanel draft={draft} onChange={onChange} />
              </AgentFold>
              <AgentFold id="limits" line icon={GaugeIcon} label={names.limits} value={rows.limits || standard} standard={!rows.limits} disabled={readOnly}>
                <LimitsPanel draft={draft} onChange={onChange} />
              </AgentFold>
              {reviewed && (
                <AgentFold id="review" line icon={JudgeIcon} label={names.review} value={rows.review || standard} standard={!rows.review}>
                  <ReviewPanel
                    draft={draft} onChange={onChange} task={task}
                    onOpen={host ? (sessionId) => void host.conversation.openSession(sessionId, { back: true }) : undefined}
                  />
                </AgentFold>
              )}
              {slots.view && (
                <AgentFold id="view" line icon={ChatIcon} label={tr("agents.talkLook")} value={slots.view.value || standard} standard={!slots.view.value}>
                  {slots.view.content}
                </AgentFold>
              )}
              <AgentFold id="file" line icon={CodeIcon} label={tr("agents.fileOf")} value={readOnly ? tr("agents.fileInRepo") : ""}>
                <FilePanel draft={draft} onChange={onChange} task={task} fileId={fileId} readOnly={readOnly} onFileError={onFileError} actions={slots.file} />
              </AgentFold>
            </>
          )}
        </div>

        {slots.end && <div className="agent-folds">{slots.end}</div>}
      </FoldsProvider>
      {footer}
    </div>
  );
}
