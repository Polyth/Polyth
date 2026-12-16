import { handoffReviewScope } from "./reviewScopeHandoff.ts";
import { cloneElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode, type RefObject } from "react";
import type { HarnessSelection, IsolationStatusDto, ModelRef, SessionIsolation, SessionProjection } from "@polyth/contracts";
import type { WebPackageHost } from "@polyth/web-sdk";
import ModelPicker from "@polyth/models/model-picker";
import { useHarnessColors, useHarnessName, useOtherHarnessModels, useRuntimeCatalog } from "@polyth/models/runtime-catalog";
import { delegatedChildRunning, isManagedIsolationBranch, isolationActions, isolationBlocksUserMutation, isolationNeedsRecovery, isolationRuntimeUnsettled, runningSubagents, SESSION_PURPOSE_CONVERSATION } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { reportGitError } from "./gitRefusal.ts";
import { canIsolateSession } from "./IsolationMenuAction.tsx";
import { activateSession, clearRuntimeFeatures, getState, openChanges, setSessions, upsertSession, useStore, workspacePresentationKey, type AppState } from "../../../apps/web/src/store.ts";
import { announce } from "../../../apps/web/src/components/a11y/announce.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { createIsolationClient } from "./isolationClient.ts";
import { useIntegrationMark } from "./isolationIntegrating.ts";
import {
  CARD_DONE_BEAT_MS,
  cardCanAnimate,
  cardMotionRunning,
  collapsedCardBox,
  measureNaturalCardBox,
  playCardMotion,
  readCardBox,
  settleCardMotion,
  type CardBox,
} from "./isolationCardMotion.ts";
import {
  BranchIcon,
  Button,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CombineIcon,
  DeleteIcon,
  Dialog,
  DockCard,
  HideIcon,
  Icon,
  IconButton,
  LockIcon,
  Menu,
  MoreIcon,
  PushIcon,
  Spinner,
  TextInput,
  WarningIcon,
  WorktreeIcon,
  confirmAlert,
  type MenuEntry,
} from "../../../apps/web/src/components/ui/index.ts";

const isolationOf = (session: SessionProjection | null | undefined): SessionIsolation | null =>
  session?.isolation?.kind === "git-worktree" ? session.isolation : null;

function applySession(next: SessionProjection): void {
  upsertSession(next);
}

type StepState = "done" | "current" | "pending";

const ISOLATION_STATE_KEYS = {
  active: "isolation.stateActive", "merge-ready": "isolation.stateMergeReady", merging: "isolation.stateMerging",
  publishing: "isolation.statePublishing", conflict: "isolation.stateConflict", "rebind-pending": "isolation.stateRebindPending",
  "cleanup-pending": "isolation.stateCleanupPending", missing: "isolation.stateMissing", unowned: "isolation.stateUnowned",
  corrupt: "isolation.stateCorrupt",
} as const;
const STALLED_PHASE_MS = 4_000;
const RESOLVE_START_GRACE_MS = 15_000;

type BusyKind = "merge" | "resolve" | "recover" | "delete" | "abandon" | "push" | "return" | "reisolate";

/** Backoff for a status read that failed in transit. A phone resumed from the
 *  background can spend longer than the shared read retry (about 4 s) getting
 *  its Link connection back, and a busy repository can fail one read with a
 *  5xx, which that retry never repeats. The card only shows once a read
 *  succeeds, so without another one an idle, merge-ready session kept no
 *  card until something else about the session changed. */
const STATUS_RETRY_MS: readonly number[] = [1_000, 3_000, 10_000, 30_000, 60_000];

/** `value: null` records the server refusing this session (a 4xx): nothing
 *  is shown for it, not even the projection's provisional answer. */
type HeldStatus = { sessionId: string; key: string; value: IsolationStatusDto | null };

/** Recent answers per session, keyed by connection/account/Space/project/
 *  session, so returning to a session shows its card at once while a fresh
 *  read confirms it. In memory only, bounded, and used only for the exact
 *  state it was read for. */
const statusCache = new Map<string, { key: string; value: IsolationStatusDto }>();
const STATUS_CACHE_LIMIT = 48;

function rememberStatus(cacheKey: string, key: string, value: IsolationStatusDto): void {
  statusCache.delete(cacheKey);
  statusCache.set(cacheKey, { key, value });
  while (statusCache.size > STATUS_CACHE_LIMIT) statusCache.delete(statusCache.keys().next().value!);
}

/** A merge-ready projection already carries the server's verdict from the end
 *  of the turn, so the card can say "Changes ready" before the status read
 *  returns. The server re-checks everything when Merge is pressed, and the
 *  read replaces this answer as soon as it lands. */
function provisionalStatus(isolation: SessionIsolation): IsolationStatusDto {
  return {
    isolation,
    suggestion: {
      eligible: true,
      hasChanges: true,
      targetBranch: isolation.targetBranch,
      targetDirty: false,
      revision: "",
    },
    effectiveState: "merge-ready",
    actions: {
      canReview: true,
      canMerge: true,
      canKeep: true,
      canResolve: false,
      canDiscard: true,
      canRecover: false,
      canAbandon: false,
    },
  };
}

/** The answer the card shows: one read for this exact state, then the
 *  projection's own merge-ready verdict, then (to avoid a blank flash) the
 *  same session's last answer. Never another session's, and never an answer
 *  for another state over a conflict the projection already records ("Changes
 *  ready" read before the merge attempt): the card then shows the recorded
 *  conflict, and its actions wait for the server's own read. */
function currentStatus(
  held: HeldStatus | null,
  sessionId: string | null,
  key: string | null,
  cacheKey: string | null,
  isolation: SessionIsolation | null,
  working: boolean,
): IsolationStatusDto | null {
  if (!sessionId || !key || !isolation) return null;
  if (held?.sessionId === sessionId && held.key === key) return held.value;
  const cached = cacheKey ? statusCache.get(cacheKey) : undefined;
  if (cached?.key === key) return cached.value;
  if (isolation.state === "merge-ready" && !working) return provisionalStatus(isolation);
  const previous = held?.sessionId === sessionId ? held.value : null;
  if (isolation.state === "conflict" && previous?.isolation?.state !== "conflict") return null;
  return previous;
}

/** A prompt the session is about to work on. Its echo is on screen before the
 *  server admits it, and an admitted prompt still reads as idle until its turn
 *  starts; the timeline treats that prompt as a turn in progress too. */
function promptOwnsNextTurn(state: AppState, sessionId: string): boolean {
  if (state.pendingSends.some((send) => send.sessionId === sessionId)) return true;
  const status = state.sessions.find((candidate) => candidate.id === sessionId)?.status;
  if (status === undefined || isolationBlocksUserMutation(status)) return false;
  const events = state.events[sessionId];
  if (!events) return false;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = events[index]!.type;
    if (type === "user/message") return true;
    if (type === "assistant/message" || type === "turn/started" || type === "turn/stopped") return false;
  }
  return false;
}

/** Worth asking again: no answer, or a gateway/server failure. A 4xx is the
 *  server's actual verdict on this session. */
function transientStatusFailure(cause: unknown): boolean {
  const status = (cause as { status?: unknown } | null)?.status;
  return typeof status !== "number" || status >= 500 || status === 408 || status === 429;
}

function recoverySteps(integrating: boolean, liveState: string): Array<{ id: string; label: string; state: StepState }> {
  const returningDone = liveState === "cleanup-pending";
  const returning = {
    id: "returning",
    label: returningDone ? tr("isolation.returnedWorkspace") : tr("isolation.returningWorkspace"),
    state: (liveState === "rebind-pending" ? "current" : returningDone ? "done" : "pending") as StepState,
  };
  const cleaning = {
    id: "cleaning",
    label: tr("isolation.cleaningWorkspace"),
    state: (returningDone ? "current" : "pending") as StepState,
  };
  if (!integrating) return [returning, cleaning];
  return [
    {
      id: "integrating",
      label: tr("isolation.integratingChanges"),
      state: liveState === "merging" || liveState === "publishing" ? "current" : "done",
    },
    returning,
    cleaning,
  ];
}

/** A delegated agent merges into its parent's isolated workspace; that
 *  managed branch name means nothing to a person reading the card. */
const targetLabel = (branch: string): string =>
  isManagedIsolationBranch(branch) ? tr("isolation.parentWorkspace") : branch;

function badgeDetails(isolation: SessionIsolation): string {
  return [
    isolation.targetBranch,
    isolation.worktreeBranch,
    isolation.worktreePath,
    isolation.createdAt,
  ].join(" · ");
}

/** A step mark. Each state mounts its own element (keyed by state at the call
 *  site), so a step that completes draws its check in rather than swapping a
 *  glyph in place. */
function StepMark({ state }: { state: StepState }) {
  if (state === "done") return <DrawnCheck className="isolation-card-progress-mark" state="done" />;
  return <span className="isolation-card-progress-mark" data-state={state} aria-hidden="true" />;
}

function DrawnCheck({ className, state }: { className: string; state?: StepState }) {
  return (
    <svg className={`isolation-card-check ${className}`} data-state={state} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle className="isolation-card-check-disc" cx="8" cy="8" r="8" />
      <path className="isolation-card-check-tick" d="M4.6 8.3l2.25 2.25L11.4 5.9" pathLength={1} />
    </svg>
  );
}

function ProgressSteps({ steps }: { steps: Array<{ id: string; label: string; state: StepState }> }) {
  return (
    <ol className="isolation-card-progress">
      {steps.map((step, index) => (
        <li
          key={step.id}
          className={step.state === "done" ? "isolation-card-progress-done" : undefined}
          aria-current={step.state === "current" ? "step" : undefined}
          style={{ "--isolation-step": index } as CSSProperties}
        >
          <StepMark key={step.state} state={step.state} />
          <span key={step.label} className="isolation-card-progress-label">{step.label}</span>
        </li>
      ))}
    </ol>
  );
}

/** A branch the work can be integrated into: one checked out somewhere
 *  (`path` set, from `status.targets`) or one checked out nowhere (no
 *  `path`, from `status.branches`; the server opens a checkout first). */
type Destination = { key: string; branch: string; path?: string; origin: boolean; current: boolean };

const destinationKey = (branch: string, path?: string): string => path === undefined ? `branch:${branch}` : `path:${path}`;

/** Past this many choices the list gets a filter field. */
const DESTINATION_FILTER_AT = 8;

/**
 * Where the work goes, as a disclosure inside the card. Collapsed it is one
 * quiet row naming the destination, so the card keeps its two-plus-one shape;
 * expanded it lists the checked-out branches (the original checkout marked)
 * and then every other local branch. Picking a row only chooses: the card's
 * primary button, whose label always names the chosen branch, is the one
 * place that integrates.
 */
function DestinationPicker({
  checkedOut, others, selected, open, disabled, onOpenChange, onSelect,
}: {
  checkedOut: readonly Destination[];
  others: readonly Destination[];
  selected: Destination | null;
  open: boolean;
  disabled: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (destination: Destination) => void;
}) {
  const panelId = useId();
  const otherHeadingId = useId();
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  const total = checkedOut.length + others.length;
  const needle = query.trim().toLowerCase();
  const matches = (destination: Destination) => !needle
    || destination.branch.toLowerCase().includes(needle)
    || (destination.path?.toLowerCase().includes(needle) ?? false);
  const shownCheckedOut = checkedOut.filter(matches);
  const shownOthers = others.filter(matches);
  useEffect(() => { if (!open) setQuery(""); }, [open]);

  const radios = () => [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [])];
  const choose = (destination: Destination) => {
    onSelect(destination);
    onOpenChange(false);
    toggleRef.current?.focus();
  };
  // Radio-group keys: arrows move the choice with focus, Escape folds the
  // list back into its row.
  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onOpenChange(false);
      toggleRef.current?.focus();
      return;
    }
    const keys: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
    const all = radios();
    if (!all.length) return;
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | null = null;
    if (event.key in keys) next = at < 0 ? 0 : (at + keys[event.key]! + all.length) % all.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = all.length - 1;
    if (next === null) return;
    event.preventDefault();
    all[next]!.focus();
    const key = all[next]!.dataset.destination;
    const destination = [...checkedOut, ...others].find((candidate) => candidate.key === key);
    if (destination) onSelect(destination);
  };
  const tabbable = selected && [...shownCheckedOut, ...shownOthers].some((candidate) => candidate.key === selected.key)
    ? selected.key
    : (shownCheckedOut[0] ?? shownOthers[0])?.key;

  const row = (destination: Destination) => {
    const checked = selected?.key === destination.key;
    return (
      <button
        key={destination.key}
        type="button"
        role="radio"
        aria-checked={checked}
        data-destination={destination.key}
        tabIndex={destination.key === tabbable ? 0 : -1}
        className="ui-dock-card-row isolation-target-row"
        disabled={disabled}
        onClick={() => choose(destination)}
      >
        <span className="isolation-target-mark" aria-hidden="true">
          {checked ? <Icon icon={CheckIcon} size="sm" /> : null}
        </span>
        <span className="isolation-target-text">
          <span className="isolation-target-name">
            <span className="isolation-target-branch ui-ellipsis">{targetLabel(destination.branch)}</span>
            {destination.origin && <span className="isolation-target-tag">{tr("isolation.targetOrigin")}</span>}
          </span>
          {destination.path !== undefined && (
            <span className="isolation-target-path" title={destination.path}><bdi>{destination.path}</bdi></span>
          )}
        </span>
      </button>
    );
  };

  return (
    <div className="isolation-target ui-dock-card-well" data-open={open ? "" : undefined}>
      <button
        ref={toggleRef}
        type="button"
        className="ui-dock-card-row isolation-target-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
      >
        <span className="ui-dock-card-row-label">{tr("isolation.destination")}</span>
        <span className="ui-dock-card-row-value isolation-target-value">
          {selected ? (
            <>
              <span className="isolation-target-branch ui-ellipsis">{targetLabel(selected.branch)}</span>
              {selected.path === undefined && <span className="ui-dock-card-row-hint">{tr("isolation.targetOpensCheckout")}</span>}
            </>
          ) : <span className="ui-dock-card-row-hint">{tr("isolation.chooseDestination")}</span>}
        </span>
        <span className="ui-dock-card-row-end isolation-target-change">
          {tr("isolation.changeDestination")}
          <Icon icon={ChevronDownIcon} size="sm" className="isolation-target-chevron" />
        </span>
      </button>
      {open && (
        <div id={panelId} className="isolation-target-panel" role="group" aria-label={tr("isolation.integrateElsewhere")}>
          {total > DESTINATION_FILTER_AT && (
            <div className="isolation-target-filter">
              <TextInput
                type="search"
                uiSize="sm"
                value={query}
                placeholder={tr("isolation.filterBranches")}
                aria-label={tr("isolation.filterBranches")}
                aria-controls={`${panelId}-list`}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") { event.preventDefault(); radios()[0]?.focus(); }
                  else if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); }
                }}
              />
            </div>
          )}
          <div
            ref={listRef}
            id={`${panelId}-list`}
            className="isolation-target-list"
            role="radiogroup"
            aria-label={tr("isolation.integrateElsewhere")}
            onKeyDown={onListKeyDown}
          >
            {shownCheckedOut.length > 0 && (
              <div className="isolation-target-group" role="presentation">
                <span className="isolation-target-heading" aria-hidden="true">{tr("isolation.targetsCheckedOut")}</span>
                {shownCheckedOut.map(row)}
              </div>
            )}
            {shownOthers.length > 0 && (
              <div className="isolation-target-group" role="presentation">
                <span id={otherHeadingId} className="isolation-target-heading">
                  {tr("isolation.targetsOther")}
                  <span className="isolation-target-heading-hint">{tr("isolation.targetsOtherHint")}</span>
                </span>
                {shownOthers.map(row)}
              </div>
            )}
            {shownCheckedOut.length + shownOthers.length === 0 && (
              <p className="isolation-target-empty ui-meta" role="status">{tr("isolation.noMatchingBranches")}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const sameModel = (left: ModelRef | undefined, right: ModelRef | undefined): boolean =>
  left?.providerID === right?.providerID && left?.modelID === right?.modelID
  && (left?.variant ?? null) === (right?.variant ?? null);

/** The route the AI resolve runs on, chosen in the conflict card: another
 *  harness, another model, or both. A missing field keeps the chat's own;
 *  a harness without a model runs on that harness's default. */
export type ResolveRoute = { harnessId?: string; model?: ModelRef };

/** What "Resolve with AI and proceed" sends for a chosen route. */
export function resolveRequest(route: ResolveRoute | undefined): { model?: ModelRef; harness?: HarnessSelection } {
  return {
    ...(route?.model ? { model: route.model } : {}),
    ...(route?.harnessId ? { harness: { mode: "pinned", harnessId: route.harnessId } } : {}),
  };
}

/**
 * The route the AI resolve runs on: one quiet row of the conflict card,
 * "Model  Same as the chat  [Opus 5.5 ⌄]". The trigger opens the composer's
 * own picker: the harness tabs in its header, the chosen harness's models,
 * and a search that also finds other harnesses' models. Nothing unfolds
 * inside the card and nobody is asked about models they did not need.
 * Picking only chooses (no harness switch starts from here): "Resolve with
 * AI and proceed" sends the turn, and a harness or model picked here stays
 * the chat's afterwards, like one picked in the composer.
 */
function ResolveModelRow({
  host, session, route, disabled, onPick,
}: {
  host: WebPackageHost | undefined;
  session: SessionProjection;
  route: ResolveRoute | undefined;
  disabled: boolean;
  onPick: (route: ResolveRoute | undefined) => void;
}) {
  const stagedHarnessId = route?.harnessId;
  const { models, harnessId, loading, otherHarnesses, harnessColors, spaceId, stagedHarnessName } = useResolveCatalog(session, stagedHarnessId);
  // Another harness has no use for the chat's model: until one is picked
  // there, the turn runs on that harness's default.
  const shown = route?.model ?? (stagedHarnessId ? undefined : session.model);
  const chatLabel = tr("isolation.resolveModelChat");
  const emptyLabel = stagedHarnessId
    ? tr("isolation.resolveModelHarnessDefault", { harness: stagedHarnessName ?? stagedHarnessId })
    : chatLabel;
  // Without a chat model the chip itself reads "Same as the chat".
  const hint = route ? tr("isolation.resolveModelStays") : shown ? chatLabel : null;
  const selectHarness = (next: HarnessSelection) => {
    const id = next.mode === "pinned" ? next.harnessId : undefined;
    // Back on the chat's own harness: nothing to switch.
    if (!id || id === session.resolvedHarnessId) {
      onPick(undefined);
      return;
    }
    // A model belongs to its harness; another harness starts on its default.
    onPick(id === stagedHarnessId ? route : { harnessId: id });
  };
  const pickModel = (picked?: ModelRef & { harnessId?: string }) => {
    // The leading row: the chosen harness's default, or the chat's own route.
    if (!picked) {
      onPick(stagedHarnessId ? { harnessId: stagedHarnessId } : undefined);
      return;
    }
    const model: ModelRef = {
      providerID: picked.providerID,
      modelID: picked.modelID,
      ...(picked.variant ? { variant: picked.variant } : {}),
    };
    // A model found under another harness brings that harness with it.
    const target = picked.harnessId ?? harnessId;
    const switching = target && (target === stagedHarnessId || target !== (session.resolvedHarnessId ?? harnessId));
    if (switching) {
      onPick({ harnessId: target, model });
      return;
    }
    // The chat's own model is no override: the turn runs on it anyway.
    onPick(sameModel(model, session.model) ? undefined : { model });
  };
  const Slot = host?.ui.Slot;
  const header = Slot ? (
    <Slot
      slot="modelPicker.header"
      context={{
        ...(spaceId ? { spaceId } : {}),
        projectId: session.projectId,
        harnessSelection: session.harness ?? { mode: "auto" },
        ...(session.resolvedHarnessId ? { resolvedHarnessId: session.resolvedHarnessId } : {}),
        ...(stagedHarnessId ? { pendingHarnessSelection: { mode: "pinned", harnessId: stagedHarnessId } } : {}),
        // No `sessionId`: a tab only stages the choice for the resolve turn
        // and never asks the server to switch this chat's harness.
        onSelectHarness: selectHarness,
      }}
    />
  ) : undefined;
  return (
    <div className="ui-dock-card-well isolation-model">
      <div className="ui-dock-card-row">
        <span className="ui-dock-card-row-label">{tr("isolation.resolveModel")}</span>
        <span className="ui-dock-card-row-value">
          {hint && <span className="ui-dock-card-row-hint">{hint}</span>}
        </span>
        <span className="ui-dock-card-row-end" {...(disabled ? { inert: true } : {})}>
          <ModelPicker
            models={models}
            {...(harnessId ? { harnessId } : {})}
            {...(shown ? { value: { ...shown, ...(harnessId ? { harnessId } : {}) } } : {})}
            direction="up"
            catalogLoading={loading}
            emptyLabel={emptyLabel}
            otherHarnesses={otherHarnesses}
            harnessColors={harnessColors}
            {...(header ? { header } : {})}
            className="isolation-model-trigger"
            onPick={pickModel}
          />
        </span>
      </div>
    </div>
  );
}

/** The catalog the resolve turn can run on: the chosen harness's, else the
 *  session's own, plus every other runnable harness's for the search. */
function useResolveCatalog(session: SessionProjection, stagedHarnessId: string | undefined) {
  const globalModels = useStore((state) => state.models);
  const globalAgents = useStore((state) => state.agents);
  const spaceId = useStore((state) => state.projectRegistry.projects.find((project) => project.id === session.projectId)?.spaceId);
  // The project folder, as the composer reads it, so both share warmed catalogs.
  const cwd = useStore((state) => state.projectRegistry.projects.find((project) => project.id === session.projectId)?.path);
  const scope = {
    projectId: session.projectId,
    ...(spaceId ? { spaceId } : {}),
    ...(cwd ? { cwd } : {}),
  };
  const catalog = useRuntimeCatalog(session, globalModels, globalAgents, {
    ...scope,
    ...(stagedHarnessId ? { harnessId: stagedHarnessId } : {}),
  });
  const harnessId = stagedHarnessId ?? catalog.harnessId ?? session.resolvedHarnessId;
  const models = useMemo(
    () => harnessId ? catalog.models.filter((candidate) => !candidate.harnessId || candidate.harnessId === harnessId) : catalog.models,
    [catalog.models, harnessId],
  );
  const otherHarnesses = useOtherHarnessModels({ ...scope, ...(harnessId ? { excludeHarnessId: harnessId } : {}) });
  const harnessColors = useHarnessColors(session.projectId, spaceId);
  const stagedHarnessName = useHarnessName(session.projectId, spaceId, stagedHarnessId);
  return {
    models,
    harnessId,
    loading: catalog.discovery.state === "pending",
    otherHarnesses,
    harnessColors,
    spaceId,
    stagedHarnessName,
  };
}

/** Something the card points at: a conflicted file, a delegated agent. */
type CardLink = {
  key: string;
  name: string;
  hint?: string;
  /** The whole name when `name` and `hint` split it (a file's full path):
   *  the row's accessible name and its tooltip. */
  label?: string;
  onOpen: () => void;
};

/** Past this many links the well ends in a "+N more" row. */
const CARD_LINKS_SHOWN = 4;

/**
 * A short list of things the card points at, as rows of one dock-card well:
 * the name leads, a quiet hint (a file's folder) follows and gives way first,
 * and each whole row opens its thing. Past four the last row says how many
 * more there are and, when there is one, opens the place that lists them all.
 */
function CardLinks({ label, links, onMore, mono = false }: {
  label: string;
  links: readonly CardLink[];
  onMore?: () => void;
  /** File paths read in the code face. */
  mono?: boolean;
}) {
  const shown = links.length > CARD_LINKS_SHOWN + 1 ? links.slice(0, CARD_LINKS_SHOWN) : links;
  const rest = links.length - shown.length;
  const more = rest > 0 ? tr("isolation.conflictFilesMore", { count: String(rest) }) : null;
  return (
    <ul className="ui-dock-card-well isolation-card-links" aria-label={label} data-mono={mono ? "" : undefined}>
      {shown.map((link) => (
        <li key={link.key}>
          <button
            type="button"
            className="ui-dock-card-row isolation-card-link"
            aria-label={link.label}
            title={link.label}
            onClick={link.onOpen}
          >
            <span className="ui-dock-card-row-value">
              <span className="isolation-card-link-name ui-ellipsis">{link.name}</span>
              {link.hint && <span className="ui-dock-card-row-hint isolation-card-link-hint"><bdi>{link.hint}</bdi></span>}
            </span>
            <span className="ui-dock-card-row-end isolation-card-link-go" aria-hidden="true">
              <Icon icon={ChevronRightIcon} size="sm" />
            </span>
          </button>
        </li>
      ))}
      {more && (
        <li>
          {onMore
            ? (
              <button type="button" className="ui-dock-card-row isolation-card-link isolation-card-link-more" onClick={onMore}>
                <span className="ui-dock-card-row-value">{more}</span>
                <span className="ui-dock-card-row-end isolation-card-link-go" aria-hidden="true">
                  <Icon icon={ChevronRightIcon} size="sm" />
                </span>
              </button>
            )
            : <span className="ui-dock-card-row isolation-card-link-more">{more}</span>}
        </li>
      )}
    </ul>
  );
}

/** A repository path as a link: the file's name, then its folder. */
const fileLink = (path: string, onOpen: () => void): CardLink => {
  const cut = path.lastIndexOf("/");
  return cut < 0
    ? { key: path, name: path, onOpen }
    : { key: path, name: path.slice(cut + 1), hint: path.slice(0, cut), label: path, onOpen };
};

/** The card's root element; a held copy is cloned with `inert`. */
type CardElement = ReactElement<{ inert?: boolean }>;

type CardView = {
  sessionId: string | null;
  /** The live card, or null when this session has nothing to say. */
  card: CardElement | null;
  /** The merged state shown once the isolation has been integrated. */
  done: CardElement | null;
  /** Dialogs, rendered outside the animated card. */
  overlays: ReactNode;
  /** The live card is integrating this session's work (or asked to). */
  integrating: boolean;
  /** When the session's merge receipt was recorded (ms epoch), if any. */
  mergedAt: number | null;
};

/** A merge receipt this recent belongs to the card that just left, even when
 *  no integrating phase reached this client before the final projection. */
const FRESH_MERGE_MS = 120_000;

function mergedCard(cardRef: RefObject<HTMLElement | null>, targetBranch: string): CardElement {
  const title = tr("isolation.mergedIntoBranch", { branch: targetBranch });
  return (
    <DockCard
      ref={cardRef}
      tone="success"
      className="isolation-card"
      role="status"
      aria-label={title}
      glyph={<span key="done" className="isolation-card-glyph-swap"><DrawnCheck className="isolation-card-done-mark" /></span>}
      title={title}
      titleKey={title}
      actions={null}
    >
      {/* The live card's body slots (note, conflict files, delegated agents,
          steps, path, destination), so React keeps the steps that were
          already done and only the last one draws its check. */}
      {null}
      {null}
      {null}
      <ProgressSteps
        steps={[
          { id: "integrating", label: tr("isolation.integratingChanges"), state: "done" },
          { id: "returning", label: tr("isolation.returnedWorkspace"), state: "done" },
          { id: "cleaning", label: tr("isolation.cleanedWorkspace"), state: "done" },
        ]}
      />
      {null}
      {null}
    </DockCard>
  );
}

/**
 * The isolation card with presence. The card lives below the last transcript
 * row, so its box is transcript geometry: it grows in, morphs between states
 * and, once the work is back in the original workspace, shows the merged
 * state for a beat and then collapses into nothing while the merge notice
 * takes over in the transcript. Nothing in the conversation jumps; see
 * isolationCardMotion.ts.
 */
export function IsolationCard({ host }: {
  /** Renders the model picker's harness tabs; without it the picker lists
   *  the session's own harness (and finds other harnesses by search). */
  host?: WebPackageHost;
}) {
  const cardRef = useRef<HTMLElement | null>(null);
  const { sessionId, card, done, overlays, integrating, mergedAt } = useIsolationCardView(cardRef, host);
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const lastLive = useRef<{ sessionId: string; node: CardElement; integrating: boolean } | null>(null);
  const leaving = useRef<{ sessionId: string; node: CardElement; stage: "done" | "exit" } | null>(null);
  const morph = useRef<{ element: HTMLElement | null; box: CardBox | null; signature: string | null; observer: ResizeObserver | null }>({
    element: null, box: null, signature: null, observer: null,
  });

  // Presence is decided while rendering so the card's DOM node is reused from
  // the live state into the held one: the commit that loses the isolation
  // never removes the card first and re-inserts a copy.
  if (sessionId === null || (lastLive.current !== null && lastLive.current.sessionId !== sessionId)) {
    // A session switch is not an exit: the other session's card goes at once.
    lastLive.current = null;
    leaving.current = null;
  }
  if (card && sessionId) {
    lastLive.current = { sessionId, node: card, integrating: integrating || lastLive.current?.integrating === true };
    leaving.current = null;
  } else if (!card && lastLive.current && !leaving.current) {
    if (cardCanAnimate(cardRef.current)) {
      // An old receipt from an earlier merge must not dress up a discard.
      const merged = done && (lastLive.current.integrating || (mergedAt !== null && Date.now() - mergedAt < FRESH_MERGE_MS))
        ? done
        : null;
      leaving.current = {
        sessionId: lastLive.current.sessionId,
        node: merged ?? lastLive.current.node,
        stage: merged ? "done" : "exit",
      };
    } else {
      lastLive.current = null;
    }
  }
  const held = card ? null : leaving.current;
  const stage = card ? "live" : held?.stage ?? null;
  // A held card is a picture of the last state, never a control surface.
  const rendered = card ?? (held ? cloneElement(held.node, { inert: true }) : null);

  // Morph: any change to the card's content animates its box from where it is
  // now to its new natural size. Passive resizes (a narrower window, a font
  // load) only refresh the remembered box.
  useLayoutEffect(() => {
    const state = morph.current;
    const element = cardRef.current;
    if (state.element !== element) {
      state.observer?.disconnect();
      state.observer = null;
      state.box = null;
      state.signature = null;
    }
    if (!element) {
      state.element = null;
      return;
    }
    const fresh = state.element !== element;
    const signature = `${element.className}\u0000${element.innerHTML}`;
    if (!fresh && signature === state.signature) return;
    const motion = cardMotionRunning(element);
    if (motion === "exit" && stage === "exit") return;
    state.element = element;
    state.signature = signature;
    if (fresh && typeof ResizeObserver === "function") {
      state.observer = new ResizeObserver(() => {
        if (morph.current.element === element && morph.current.box && !cardMotionRunning(element)) {
          morph.current.box = readCardBox(element);
        }
      });
      state.observer.observe(element);
    }
    if (!cardCanAnimate(element)) {
      settleCardMotion(element);
      state.box = null;
      return;
    }
    const from = fresh ? collapsedCardBox(element) : motion ? readCardBox(element) : state.box;
    settleCardMotion(element);
    const to = measureNaturalCardBox(element, from?.height ?? 0);
    state.box = to;
    if (from) playCardMotion(element, fresh || motion === "enter" || motion === "exit" ? "enter" : "morph", from, to);
  });

  useEffect(() => () => morph.current.observer?.disconnect(), []);

  // The merged beat: long enough to read once, then the card hands over.
  useEffect(() => {
    if (stage !== "done") return;
    const timer = setTimeout(() => {
      if (leaving.current?.stage !== "done") return;
      leaving.current = { ...leaving.current, stage: "exit" };
      rerender();
    }, CARD_DONE_BEAT_MS);
    return () => clearTimeout(timer);
  }, [stage, sessionId]);

  // The exit collapses the card's whole share of the timeline (box, padding
  // and the gap before it) and unmounts it only once that share is zero.
  useLayoutEffect(() => {
    if (stage !== "exit") return;
    const element = cardRef.current;
    const finish = () => {
      if (leaving.current?.stage !== "exit") return;
      leaving.current = null;
      lastLive.current = null;
      rerender();
    };
    if (!cardCanAnimate(element)) {
      finish();
      return;
    }
    playCardMotion(element, "exit", readCardBox(element), collapsedCardBox(element), finish);
  }, [stage, sessionId]);

  return (
    <>
      {rendered && sessionId ? cloneElement(rendered, { key: sessionId }) : null}
      {overlays}
    </>
  );
}

function useIsolationCardView(cardRef: RefObject<HTMLElement | null>, host: WebPackageHost | undefined): CardView {
  const sessionId = useStore((state) => state.activeSessionId);
  const session = useStore((state) =>
    state.sessions.find((candidate) => candidate.id === state.activeSessionId) ?? null,
  );
  const isolation = isolationOf(session);
  // Subagents still at work (the "Waiting for subagents" line) are the
  // agent's task in progress: the card reads them as the session working, so
  // it never offers to integrate half-done work.
  const subagentsRunning = useStore((state) => sessionId !== null && runningSubagents(state.sessions, sessionId).length > 0);
  const sessionWorking = session ? isolationBlocksUserMutation(session.status) || subagentsRunning : false;
  const promptPending = useStore((state) => sessionId !== null && promptOwnsNextTurn(state, sessionId));
  // A turn the provider cut short is not over: the server holds its resume
  // timer and re-sends it, and the chat shows that limit window meanwhile.
  // The work is that unfinished turn's, so the card stays out of the way
  // rather than offering to integrate half-done changes next to it.
  const resumePending = useStore((state) => sessionId !== null
    && state.sessions.find((candidate) => candidate.id === sessionId)?.resume !== undefined);
  // A person paused the turn: the session reads idle meanwhile, but its work
  // is unfinished until they continue it (or stop it for good), so the card
  // stays out of the way exactly as it does for a held resume.
  const pausedPending = useStore((state) => sessionId !== null
    && state.sessions.find((candidate) => candidate.id === sessionId)?.paused !== undefined);
  // The agent armed a wake (a polyth_wait on a test run, a watch on a child
  // chat): its turn ended, but it will continue when the wait fires, so the
  // work is unfinished and the card stays out of the way meanwhile.
  const waitPending = useStore((state) => sessionId !== null
    && (state.sessions.find((candidate) => candidate.id === sessionId)?.waits?.length ?? 0) > 0);
  // Isolating again needs a project that still offers isolation on this
  // machine. The server re-checks the checkout, membership and runtime.
  const isolatable = useStore((state) => {
    if (!session || session.purpose === SESSION_PURPOSE_CONVERSATION) return false;
    const project = state.projectRegistry.projects.find((candidate) => candidate.id === session.projectId);
    return canIsolateSession(project, session.status);
  });
  // What a status answer describes: read while the agent worked, for an
  // earlier isolation state or for a target since changed, it says nothing
  // about the session now.
  const statusKey = session && isolation
    ? `${session.id}\u0000${isolation.state}\u0000${isolation.dismissedRevision ?? ""}\u0000${sessionWorking ? "working" : "resting"}\u0000${isolation.targetBranch}\u0000${isolation.originPath ?? ""}`
    : null;
  const cacheKey = session && isolation ? workspacePresentationKey("isolation-status", session.projectId, session.id) : null;
  // The last answer and the session it belongs to: a failed or pending read
  // keeps it only for that same session, never another session's card.
  const [held, setHeld] = useState<HeldStatus | null>(null);
  // Delegated agents still merging into this checkout block Merge, which the
  // projection alone cannot tell; such a card waits for the server's answer.
  const worktreePath = isolation?.worktreePath ?? null;
  const hostsDelegated = useStore((state) => worktreePath !== null && state.sessions.some((candidate) =>
    candidate.id !== state.activeSessionId
    && candidate.isolation?.kind === "git-worktree"
    && candidate.isolation.originPath === worktreePath));
  const status = currentStatus(held, sessionId, statusKey, cacheKey, isolation, sessionWorking || hostsDelegated);
  // A delegated agent still at work belongs to the subagent list under the
  // chat, and its parent merges it once woken. Its live status comes from the
  // store, since the status answer is re-read only when this session changes.
  const delegatedRunning = useStore((state) => (status?.delegated ?? []).some((child) =>
    delegatedChildRunning(state.sessions.find((candidate) => candidate.id === child.sessionId)?.status ?? child.status)));
  // Requests in flight belong to the session they were made for. The card is
  // one component across session switches, so a merge still running for one
  // session must never dress another session's card as integrating.
  const [busyBySession, setBusyBySession] = useState<Readonly<Record<string, BusyKind>>>({});
  const busy = sessionId ? busyBySession[sessionId] ?? null : null;
  const markBusy = useCallback((id: string, kind: BusyKind | null) => setBusyBySession((current) => {
    if (kind !== null) return { ...current, [id]: kind };
    if (!(id in current)) return current;
    const { [id]: _done, ...rest } = current;
    return rest;
  }), []);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // "Hide until next turn" is view-only: the card comes back with the session's
  // next admitted turn, because `lastTurnAt` is stamped at every turn start.
  // Keyed by session so switching chats never inherits another card's dismissal.
  const [hiddenFor, setHiddenFor] = useState<{ sessionId: string; turn: number | null } | null>(null);
  const turn = session?.lastTurnAt ?? null;
  const cardHidden = hiddenFor !== null && hiddenFor.sessionId === sessionId && hiddenFor.turn === turn;
  const [pushDialogOpen, setPushDialogOpen] = useState(false);
  const [pushBranchName, setPushBranchName] = useState("");
  const [pushMessage, setPushMessage] = useState("");
  const statusRequest = useRef(0);
  const [statusFailures, setStatusFailures] = useState(0);
  // The session waiting for its agent to finish resolving conflicts before
  // an automatic merge. Set by "Resolve with AI and proceed"; `started` once
  // its resolve turn has been seen running.
  const [pendingAutoMergeOf, setPendingAutoMergeOf] = useState<{ sessionId: string; started: boolean } | null>(null);
  const pendingAutoMergeFor = pendingAutoMergeOf?.sessionId ?? null;
  const pendingAutoMerge = sessionId !== null && pendingAutoMergeFor === sessionId;
  const [rowBusyFor, setRowBusyFor] = useState<{ sessionId: string; key: string } | null>(null);
  const rowBusy = rowBusyFor && rowBusyFor.sessionId === sessionId ? rowBusyFor.key : null;
  // The branch a chosen-target merge in flight goes to, so its progress names
  // that branch before the server's status read reports the new target.
  const [mergingIntoFor, setMergingIntoFor] = useState<{ sessionId: string; branch: string } | null>(null);
  const mergingInto = mergingIntoFor && mergingIntoFor.sessionId === sessionId ? mergingIntoFor.branch : null;
  // The destination picked in the card's picker, and whether the picker is
  // open; both belong to the session they were chosen for.
  const [destinationFor, setDestinationFor] = useState<{ sessionId: string; key: string } | null>(null);
  const [destinationOpenFor, setDestinationOpenFor] = useState<{ sessionId: string; open: boolean } | null>(null);
  // The harness and model picked for the AI resolve; they belong to the
  // session they were chosen for.
  const [resolveRouteFor, setResolveRouteFor] = useState<{ sessionId: string; route: ResolveRoute } | null>(null);
  const resolveRoute = resolveRouteFor?.sessionId === sessionId ? resolveRouteFor.route : undefined;
  const rowClient = useRef(createIsolationClient()).current;

  const refresh = useCallback(async () => {
    const request = ++statusRequest.current;
    // Do NOT null-clear status here — keeping the previous status during a
    // refresh avoids the blank-flash between states (e.g. the merge animation
    // jump or the conflict card disappearing while status reloads).
    // Only null-clear when there is genuinely nothing to show (no session /
    // no isolation).
    if (!sessionId || !isolation || !statusKey || !cacheKey) {
      setHeld(null);
      setStatusFailures(0);
      return;
    }
    try {
      const next = await api.isolationStatus(sessionId);
      if (request !== statusRequest.current) return;
      rememberStatus(cacheKey, statusKey, next);
      setHeld({ sessionId, key: statusKey, value: next });
      setStatusFailures(0);
    } catch (cause) {
      if (request !== statusRequest.current) return;
      if (transientStatusFailure(cause)) {
        // Keep what this session already showed; the retry below asks again.
        setHeld((current) => current?.sessionId === sessionId ? current : null);
        setStatusFailures((count) => count + 1);
      } else {
        statusCache.delete(cacheKey);
        setHeld({ sessionId, key: statusKey, value: null });
        setStatusFailures(0);
      }
    }
    // While the agent works the answer is fixed ("working"); projection churn
    // from the turn must not re-ask the server on every update. A delegated
    // agent coming to rest does change the answer.
  }, [sessionId, statusKey, cacheKey, sessionWorking ? "working" : session?.updatedAt, delegatedRunning]);

  // A request that finishes after a session switch re-reads the session now
  // shown; the old session's closure would cancel that session's own read.
  const refreshLatest = useRef(refresh);
  refreshLatest.current = refresh;

  useEffect(() => {
    void refresh();
    return () => { statusRequest.current += 1; };
  }, [refresh]);

  // A failed read is retried with backoff, and at once when the page returns
  // to the foreground or the network comes back. A hidden page waits for the
  // foreground instead of spending its retries.
  useEffect(() => {
    if (statusFailures === 0) return;
    const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
    const retry = () => { if (!hidden()) void refresh(); };
    const delay = STATUS_RETRY_MS[Math.min(statusFailures - 1, STATUS_RETRY_MS.length - 1)]!;
    const timer = setTimeout(retry, delay);
    window.addEventListener("online", retry);
    window.addEventListener("pageshow", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", retry);
      window.removeEventListener("pageshow", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [statusFailures, refresh]);

  useEffect(() => {
    setConfirmingDelete(false);
    setPushDialogOpen(false);
    setStatusFailures(0);
  }, [sessionId]);

  // Auto-merge when the agent finishes resolving conflicts. When
  // pendingAutoMerge is set we watch for the session to leave "working"/"waiting"
  // and then fire an automatic merge.
  // The pending session is watched even while another one is shown.
  const pendingAutoMergeStatus = useStore((state) => pendingAutoMergeFor === null
    ? undefined
    : state.sessions.find((candidate) => candidate.id === pendingAutoMergeFor)?.status);
  const isolationState = isolation?.state;
  useEffect(() => {
    const pending = pendingAutoMergeOf;
    if (!pending) return;
    const target = pending.sessionId;
    if (pendingAutoMergeStatus !== undefined && isolationBlocksUserMutation(pendingAutoMergeStatus)) {
      // Still resolving — wait.
      if (!pending.started) setPendingAutoMergeOf({ sessionId: target, started: true });
      return;
    }
    const proceed = () => {
      setPendingAutoMergeOf(null);
      markBusy(target, "merge");
      api.isolationMerge(target)
        .then((result) => { applySession(result.session); })
        .catch((cause) => { reportGitError(tr("common.error"), cause); })
        .finally(() => {
          markBusy(target, null);
          void refreshLatest.current();
        });
    };
    // Agent has finished. Attempt automatic merge.
    if (pending.started) { proceed(); return; }
    // The resolve request returns before this client necessarily sees its
    // turn start; an idle status then is not yet the agent finishing.
    const timer = setTimeout(proceed, RESOLVE_START_GRACE_MS);
    return () => clearTimeout(timer);
  }, [pendingAutoMergeOf, pendingAutoMergeStatus]);

  // A merging/publishing phase is normally a request in flight — possibly
  // from another client, so `busy` cannot see it. Retry is offered only once
  // that phase has sat unchanged long enough to be a stalled one.
  const phase = status?.effectiveState ?? isolationState;
  const [stalledPhase, setStalledPhase] = useState<string | null>(null);
  useEffect(() => {
    setStalledPhase(null);
    if (busy !== null || (phase !== "merging" && phase !== "publishing")) return;
    const timer = setTimeout(() => setStalledPhase(phase), STALLED_PHASE_MS);
    return () => clearTimeout(timer);
  }, [sessionId, phase, busy]);

  if (!sessionId || !session || !isolation) {
    const merged = session && !isolation ? session.isolationMerge : undefined;
    return {
      sessionId,
      card: null,
      done: merged ? mergedCard(cardRef, targetLabel(merged.targetBranch)) : null,
      overlays: null,
      integrating: false,
      mergedAt: merged?.at ?? null,
    };
  }

  const working = sessionWorking || promptPending || resumePending || pausedPending || waitPending;
  // A new prompt hands the work back to the agent, and the server answers
  // "working" for a running turn. Until the session status and a fresh read
  // say so, an answer read while it rested must not keep offering Integrate:
  // the card starts to leave with the send. A runtime not yet proven settled
  // still shows the verdict the server reads for it.
  const turnRunning = promptPending || (working && !isolationRuntimeUnsettled(session.status));
  const suggestion = turnRunning ? undefined : status?.suggestion;
  const live = status?.isolation ?? isolation;
  const serverState = status?.effectiveState ?? live.state;
  // The server persists its first integration phase only once it has
  // snapshotted the workspace and built the merge, which takes seconds on a
  // busy host. This card's own merge request is that integration from the
  // press on, so it shows the integrating step at once.
  const mergeRequested = busy === "merge" && !isolationNeedsRecovery(serverState);
  const liveState = mergeRequested ? "merging" : serverState;
  const targetBranch = targetLabel(mergeRequested && mergingInto ? mergingInto : live.targetBranch);
  const delegated = status?.delegated ?? [];
  const conflict = liveState === "conflict" && suggestion?.eligible !== true;
  const unavailable = liveState === "missing" || liveState === "unowned" || liveState === "corrupt" || suggestion?.reason === "missing";
  const ownershipUnverified = liveState === "unowned" || liveState === "corrupt";
  // New servers carry compatible dirty-target work forward. The reason is
  // retained as a legacy block when this client talks to an older server.
  const dirtyBlocked = suggestion?.reason === "dirty-target";
  const targetDirty = suggestion?.targetDirty === true;
  const destinationUnavailable = suggestion?.reason === "destination-unavailable";
  // Work waits on a chat whose runtime is not yet proven settled. Integrating
  // stays blocked, but the card says so rather than disappearing.
  const runtimeRecovering = suggestion?.reason === "runtime-recovering" && suggestion.hasChanges;
  const recovering = liveState === "merging" || liveState === "publishing" || liveState === "rebind-pending" || liveState === "cleanup-pending";
  const discarding = recovering && liveState !== "merging" && liveState !== "publishing" && !live.resultCommit;
  const integrating = recovering && !discarding;
  // While the delegating agent or any of its delegated agents runs,
  // integrating them is still the agent's job and the subagent list shows the
  // work. Only once all of them rest does the card explain why this session
  // cannot integrate yet: the work is then stranded.
  const delegatedPending = delegated.length > 0 && !working && !delegatedRunning;
  // Retry is for an unfinished phase nobody is driving: never while this
  // card's own request runs, the session works, or a merge is still moving.
  const recoveryNeeded = recovering && busy === null && !working
    && (liveState === "rebind-pending" || liveState === "cleanup-pending" || stalledPhase === liveState);
  const repositoryRows = session.workspace?.repositories.filter((row) => row.isolation) ?? [];
  const runRepositoryAction = async (repositoryId: string, action: "merge" | "keep" | "discard" | "recover") => {
    setRowBusyFor({ sessionId, key: `${repositoryId}:${action}` });
    try {
      const result = await rowClient[action](sessionId, repositoryId);
      applySession("session" in result ? result.session : result);
      await refreshLatest.current();
    } catch (cause) {
      reportGitError(tr("common.error"), cause);
    } finally {
      setRowBusyFor((current) => current?.sessionId === sessionId ? null : current);
    }
  };
  if (repositoryRows.length > 1) {
    return { sessionId, done: null, overlays: null, integrating: false, mergedAt: null, card: <DockCard ref={cardRef} className="isolation-card" aria-label={tr("isolation.repoActionsAria")} glyph={<WorktreeIcon size="sm" />} title={tr("isolation.repoWorkspaces")}>
      {repositoryRows.map((row) => {
        const rowIsolation = row.isolation!;
        const recoveringRow = ["merging", "publishing", "rebind-pending", "cleanup-pending"].includes(rowIsolation.state);
        const action = recoveringRow ? "recover" as const : rowIsolation.state === "merge-ready" || rowIsolation.state === "conflict" ? "merge" as const : "keep" as const;
        return <div className="isolation-repository-row" key={row.repositoryId}>
          <div><strong>{row.alias ?? row.repositoryId}</strong><span className="muted">{tr(ISOLATION_STATE_KEYS[rowIsolation.state] ?? "isolation.stateActive")} · {rowIsolation.targetBranch}</span></div>
          <div className="isolation-repository-actions">
            <Button size="sm" disabled={working || rowBusy !== null} busy={rowBusy === `${row.repositoryId}:${action}`} onClick={() => void runRepositoryAction(row.repositoryId, action)}>{action === "recover" ? tr("isolation.repoRecover") : action === "merge" ? tr("isolation.merge") : tr("isolation.repoKeep")}</Button>
            {!recoveringRow && <Button size="sm" disabled={working || rowBusy !== null} onClick={() => void runRepositoryAction(row.repositoryId, "discard")}>{tr("gitview.discard")}</Button>}
          </div>
        </div>;
      })}
    </DockCard> };
  }
  const fallbackActions = status ? isolationActions(status, session.status) : null;
  const actions = status?.actions ?? (fallbackActions ? {
    canReview: fallbackActions.canReview,
    canMerge: fallbackActions.canMerge,
    canResolve: fallbackActions.canResolve,
    canRecover: fallbackActions.needsRecovery,
    canAbandon: false,
    canChooseTarget: false,
  } : undefined);
  const ready = actions?.canMerge === true && !mergeRequested && !working;
  // Other checked-out branches the work can go to instead. When the recorded
  // origin checkout has since switched branches, its new branch is offered as
  // the way forward rather than a dead end.
  const choosing = actions?.canChooseTarget === true && !mergeRequested;
  const allTargets = choosing ? status?.targets ?? [] : [];
  const otherTargets = allTargets.filter((target) => !target.current);
  const originSwitched = destinationUnavailable ? otherTargets.find((target) => target.origin) : undefined;
  const canDelete = status !== null && !working && !recovering && !ownershipUnverified;
  // A vanished checkout holds nothing left to lose: the chat can start over
  // in a fresh isolated workspace, or leave isolation for the checkout it
  // came from. Only the live server answer offers this, and the server
  // re-checks the absence under the session lock. A wait, held resume or
  // paused turn owns no work here, so only a running turn or a prompt about
  // to start holds these back.
  const vanished = unavailable && !ownershipUnverified && status?.actions?.canDiscard === true;
  const canReisolate = vanished && isolatable;
  const vanishedBlocked = busy !== null || sessionWorking || promptPending;
  // Once resolving is handed to the agent, the conflict is its work in
  // progress: the card steps aside until the turn ends and the merge runs.
  const resolving = conflict && (busy === "resolve" || pendingAutoMerge || working);
  if (resolving || (!conflict && !unavailable && !dirtyBlocked && !destinationUnavailable && !ready && !recovering && !delegatedPending && !runtimeRecovering)) {
    return { sessionId, card: null, done: null, overlays: null, integrating: false, mergedAt: null };
  }

  // A switched origin checkout is not a dead end: its new branch takes the
  // work, so the card stays the calm ready card and only notes the switch.
  const stranded = destinationUnavailable && !originSwitched;
  const warn = conflict || unavailable || dirtyBlocked || stranded || delegatedPending || runtimeRecovering;

  const run = async (kind: "merge" | "resolve" | "recover" | "abandon" | "return" | "reisolate", action: () => Promise<void>) => {
    markBusy(sessionId, kind);
    try {
      await action();
      await refreshLatest.current();
    } catch (cause) {
      reportGitError(tr("common.error"), cause);
      await refreshLatest.current();
    } finally {
      markBusy(sessionId, null);
    }
  };

  const confirmDelete = async () => {
    setConfirmingDelete(false);
    markBusy(sessionId, "delete");
    try {
      const projectId = session.projectId;
      await api.deleteSession(sessionId);
      clearRuntimeFeatures(sessionId);
      const current = getState();
      setSessions(
        projectId,
        current.sessions.filter((candidate) => candidate.projectId === projectId && candidate.id !== sessionId),
      );
      if (current.activeSessionId === sessionId) activateSession(null);
    } catch (cause) {
      reportGitError(tr("common.error"), cause);
      await refreshLatest.current();
    } finally {
      markBusy(sessionId, null);
    }
  };

  const abandon = async () => {
    if (!await confirmAlert(tr("isolation.finishWithoutCleanupConfirm"), {
      title: tr("isolation.finishWithoutCleanup"),
      confirmLabel: tr("common.continue"),
    })) return;
    await run("abandon", async () => {
      applySession(await api.isolationAbandon(sessionId));
    });
  };

  // Leave the vanished workspace: the chat goes on in the checkout it came
  // from, and a branch that still holds commits stays in the repository.
  const returnFromVanished = () => run("return", async () => {
    applySession(await api.isolationReturn(sessionId));
    announce(tr("timeline.returnedFromIsolation"));
  });

  // Start over in a fresh isolated workspace: leave the vanished one, then
  // isolate again from the checkout the chat returned to. When the second
  // step is refused the chat stays out of isolation, which is what it shows.
  const reisolate = () => run("reisolate", async () => {
    const returned = await api.isolationReturn(sessionId);
    let result: Awaited<ReturnType<typeof api.isolationIsolate>>;
    try {
      result = await api.isolationIsolate(sessionId);
    } catch (cause) {
      applySession(returned);
      throw cause;
    }
    applySession(result.session);
    announce(tr("isolation.moved", { branch: targetLabel(result.targetBranch) }));
  });

  const openPushDialog = () => {
    // A branch the agent made in the checkout is the one to publish.
    setPushBranchName(status?.suggestion?.checkedOutBranch ?? live.worktreeBranch);
    setPushMessage(session.title?.trim() && session.title !== "New session" ? session.title.trim() : "");
    setPushDialogOpen(true);
  };

  const submitPush = async () => {
    markBusy(sessionId, "push");
    try {
      await api.isolationPush(sessionId, {
        branch: pushBranchName.trim() || undefined,
        message: pushMessage.trim() || undefined,
      });
      setPushDialogOpen(false);
      await refreshLatest.current();
    } catch (cause) {
      reportGitError(tr("common.error"), cause);
    } finally {
      markBusy(sessionId, null);
    }
  };

  // The merge ran in a throwaway checkout, so the session's own working tree
  // has nothing conflicted to show. Source Control's Conflicts view previews
  // the merge against the current target and opens at the chosen file.
  const reviewConflicts = (file = live.conflict?.files[0]) => {
    handoffReviewScope(workspacePresentationKey("git-review-handoff", session.projectId, sessionId), "conflicts", file);
    openChanges();
  };

  const title = stranded
    ? tr("isolation.cantReturnYet", { branch: targetBranch })
    : (liveState === "rebind-pending" || liveState === "cleanup-pending") && busy === null
      ? tr("isolation.recoveryNeeded")
    : recovering
      ? integrating
        ? liveState === "merging" || liveState === "publishing"
          ? tr("isolation.integratingInto", { branch: targetBranch })
          : liveState === "rebind-pending"
            ? tr("isolation.returningWorkspace")
            : tr("isolation.cleaningWorkspace")
        : liveState === "rebind-pending"
          ? tr("isolation.returningWorkspace")
          : tr("isolation.cleaningWorkspace")
      : ownershipUnverified
        ? tr("isolation.ownershipUnverified")
        : unavailable
          ? tr("isolation.missingWorkspace")
          : runtimeRecovering
            ? tr("isolation.runtimeRecovering")
          : dirtyBlocked
            ? tr("isolation.cantIntegrateYet", { branch: targetBranch })
            : conflict
              ? tr("isolation.mergeNeedsAttention")
              : delegatedPending
                ? tr("isolation.delegatedPending")
                : tr("isolation.changesAreReady");

  const detail = originSwitched
    ? tr("isolation.originSwitchedDetail", {
      path: originSwitched.path,
      current: targetLabel(originSwitched.branch),
      branch: targetBranch,
    })
    : stranded
    ? tr(otherTargets.length || (choosing && (status?.branches?.length ?? 0) > 0) ? "isolation.restoreOriginOrChoose" : "isolation.restoreOrigin", {
      path: live.originPath ?? live.targetPath,
      branch: targetBranch,
    })
    // "Retry cleanup" only describes a cleanup nobody is driving; while this
    // card's merge request still runs, the progress steps say what happens.
    : liveState === "cleanup-pending" && busy === null
      ? tr("isolation.cleanupPendingDetail")
      : ownershipUnverified
        ? tr("isolation.ownershipDetail")
        : canReisolate
          ? tr("isolation.missingDetail", { branch: targetBranch })
        : recovering
          ? null
          : runtimeRecovering
            ? tr("isolation.runtimeRecoveringDetail")
          : conflict
            ? (live.conflict?.message || tr("isolation.conflictDetail", { branch: targetBranch }))
            : delegatedPending
              ? tr("isolation.delegatedPendingDetail", { count: String(delegated.length) })
              : dirtyBlocked || (targetDirty && ready)
                ? tr("isolation.dirtyTargetDetail", { branch: targetBranch })
                : null;

  const showPath = unavailable || (recovering && busy === null);
  const steps = recovering ? recoverySteps(integrating, liveState) : null;
  // A durable recovery phase can be idle awaiting Retry. Motion belongs to
  // the request in flight (or a merge not yet judged stalled), rather than
  // the persisted unfinished phase.
  const moving = busy !== null
    || (!recoveryNeeded && (liveState === "merging" || liveState === "publishing"));
  const glyphIcon = unavailable ? WorktreeIcon : recovering || conflict || warn ? WarningIcon : CombineIcon;
  const glyphKey = recovering && moving
    ? "spinner"
    : unavailable ? "worktree" : recovering || conflict || warn ? "warning" : "combine";
  const glyph = recovering && moving
    ? <Spinner size="sm" />
    : <Icon icon={glyphIcon} size="sm" />;

  // Conflict file list — shown inline under the detail when files are known.
  const conflictFiles = conflict ? (live.conflict?.files ?? []) : [];

  // Integrating elsewhere rewrites the session's target on the server, then
  // runs the same merge-back; a conflict there is shown against that branch.
  // A branch checked out nowhere goes without a path: the server opens a
  // checkout of it first, and the session returns there.
  const integrateInto = (destination: { branch: string; path?: string }) => {
    setMergingIntoFor({ sessionId, branch: destination.branch });
    const target = destination.path === undefined
      ? { branch: destination.branch }
      : { branch: destination.branch, path: destination.path };
    void run("merge", async () => {
      applySession((await api.isolationMerge(sessionId, { target })).session);
    }).finally(() => setMergingIntoFor((current) => current?.sessionId === sessionId ? null : current));
  };

  // Every place the work can go: the checked-out branches (recorded target
  // first, then the original checkout), then the branches checked out
  // nowhere. A branch the agent checked out inside this workspace is never
  // one of them (the server leaves it out too).
  const rank = (target: { current: boolean; origin: boolean }) => target.current ? 0 : target.origin ? 1 : 2;
  const checkedOutDestinations: Destination[] = [...allTargets]
    .sort((left, right) => rank(left) - rank(right))
    .map((target) => ({ key: destinationKey(target.branch, target.path), branch: target.branch, path: target.path, origin: target.origin, current: target.current }));
  const agentBranch = status?.suggestion?.checkedOutBranch;
  const otherDestinations: Destination[] = (choosing ? status?.branches ?? [] : [])
    .filter((branch) => branch !== agentBranch)
    .map((branch) => ({ key: destinationKey(branch), branch, origin: false, current: false }));
  const allDestinations = [...checkedOutDestinations, ...otherDestinations];
  // The default is the recorded target; when the original checkout switched
  // branches, its new branch is the way forward instead.
  const defaultDestination = checkedOutDestinations.find((destination) => destination.current)
    ?? (originSwitched ? checkedOutDestinations.find((destination) => destination.path === originSwitched.path) : undefined)
    ?? null;
  const pickedKey = destinationFor?.sessionId === sessionId ? destinationFor.key : null;
  const selectedDestination = allDestinations.find((destination) => destination.key === pickedKey) ?? defaultDestination;
  const canPickDestination = choosing && !recovering && !unavailable && !working && !runtimeRecovering && !delegatedPending
    && allDestinations.some((destination) => destination !== defaultDestination);
  // Collapsed by default; when no recorded destination can take the work,
  // choosing one is the card's own way forward, so it starts open.
  const destinationOpen = canPickDestination
    && (destinationOpenFor?.sessionId === sessionId ? destinationOpenFor.open : !defaultDestination);
  const chosenElsewhere = choosing && selectedDestination !== null && !selectedDestination.current
    && !recovering && !unavailable && !working && !runtimeRecovering && !delegatedPending;

  // Destructive endings live behind the overflow whenever a better action is
  // on the card. They stay in the open only when they are the only way out.
  const overflow: MenuEntry[] = [];
  overflow.push({
    id: "hide",
    label: tr("isolation.hideUntilNextTurn"),
    icon: HideIcon,
    onSelect: () => setHiddenFor({ sessionId, turn }),
  });
  // A vanished workspace's card leads with starting over or returning, so
  // deleting the chat moves behind the overflow there too.
  if (canDelete && (!unavailable || vanished)) {
    overflow.push({
      id: "delete",
      label: tr("sidebar.sessionlist.deleteSession"),
      icon: DeleteIcon,
      danger: true,
      disabled: busy !== null || working,
      onSelect: () => setConfirmingDelete(true),
    });
  }
  if (recovering && actions?.canAbandon === true) {
    overflow.push({
      id: "abandon",
      label: tr("isolation.finishWithoutCleanup"),
      icon: WorktreeIcon,
      danger: true,
      disabled: busy !== null || working,
      onSelect: () => { void abandon(); },
    });
  }

  const actionButtons = (
    <>
      {(stranded || dirtyBlocked) && (
        <Button size="sm" disabled={busy !== null} onClick={() => void refresh()}>
          {tr("gitview.checkAgain")}
        </Button>
      )}
      {actions?.canReview === true && !recovering && !unavailable && !dirtyBlocked ? (
        <Button size="sm" disabled={busy !== null} onClick={conflict ? () => reviewConflicts() : () => { handoffReviewScope(workspacePresentationKey("git-review-handoff", session.projectId, sessionId), "branch"); openChanges(); }}>
          {conflict ? tr("isolation.reviewConflicts") : tr("isolation.reviewChanges")}
        </Button>
      ) : null}
      {status !== null && !recovering && !unavailable && !working && (
        <Button
          size="sm"
          iconStart={PushIcon}
          disabled={busy !== null || working}
          busy={busy === "push"}
          onClick={openPushDialog}
        >
          {tr("isolation.commitAndPush")}
        </Button>
      )}
      {unavailable && canDelete && !vanished && (
        <Button
          size="sm"
          variant="danger"
          className="ui-dock-card-lead"
          disabled={busy !== null || working}
          busy={busy === "delete"}
          onClick={() => setConfirmingDelete(true)}
        >
          {tr("sidebar.sessionlist.deleteSession")}
        </Button>
      )}
      {vanished && (
        <Button
          size="sm"
          variant={canReisolate ? "quiet" : "primary"}
          className={canReisolate ? undefined : "ui-dock-card-lead"}
          disabled={vanishedBlocked}
          busy={busy === "return"}
          onClick={() => void returnFromVanished()}
        >
          {tr("isolation.returnTo", { branch: targetBranch })}
        </Button>
      )}
      {canReisolate && (
        <Button
          size="sm"
          variant="primary"
          className="ui-dock-card-lead"
          iconStart={LockIcon}
          disabled={vanishedBlocked}
          busy={busy === "reisolate"}
          onClick={() => void reisolate()}
        >
          {tr("isolation.isolateAgain")}
        </Button>
      )}
      {recoveryNeeded && actions?.canRecover === true && (
        <Button
          size="sm"
          variant="primary"
          className="ui-dock-card-lead"
          onClick={() => void run("recover", async () => {
            applySession(await api.isolationRecover(sessionId));
          })}
        >
          {tr("isolation.retryRecovery")}
        </Button>
      )}
      {conflict && actions?.canResolve === true && !chosenElsewhere && (
        <Button
          size="sm"
          variant="primary"
          className="ui-dock-card-lead"
          disabled={busy !== null || working}
          onClick={() => void run("resolve", async () => {
            await api.isolationResolve(sessionId, resolveRequest(resolveRoute));
            setPendingAutoMergeOf({ sessionId, started: false });
          })}
        >
          {tr("isolation.resolveAndProceed")}
        </Button>
      )}
      {chosenElsewhere && selectedDestination && (
        <Button
          size="sm"
          variant="primary"
          className="ui-dock-card-lead"
          iconStart={CombineIcon}
          disabled={busy !== null || working}
          busy={busy === "merge"}
          onClick={() => integrateInto(selectedDestination)}
        >
          {tr("isolation.integrateInto", { branch: targetLabel(selectedDestination.branch) })}
        </Button>
      )}
      {!conflict && !unavailable && !dirtyBlocked && ready && !chosenElsewhere && (
        <Button
          size="sm"
          variant="primary"
          className="ui-dock-card-lead"
          iconStart={CombineIcon}
          disabled={busy !== null || working}
          busy={busy === "merge"}
          onClick={() => void run("merge", async () => {
            applySession((await api.isolationMerge(sessionId)).session);
          })}
        >
          {tr("isolation.integrateInto", { branch: targetBranch })}
        </Button>
      )}
    </>
  );

  const card = (
      <DockCard
        ref={cardRef}
        tone={warn ? "warning" : "info"}
        className="isolation-card"
        role="status"
        aria-label={title}
        aria-busy={busy !== null}
        data-moving={recovering && moving ? "" : undefined}
        // Keyed swaps: a new glyph or title mounts fresh and crossfades in.
        glyph={<span key={glyphKey} className="isolation-card-glyph-swap">{glyph}</span>}
        title={title}
        titleKey={title}
        meta={(ready || originSwitched) && (
          <span className="ui-dock-card-meta-line">
            <Icon icon={BranchIcon} size="sm" />
            <span>{tr("isolation.basedOn", { branch: targetBranch })}</span>
          </span>
        )}
        trailing={overflow.length > 0 && (
          <Menu label={tr("common.more")} align="end" entries={overflow}>
            {(trigger) => (
              <IconButton
                {...trigger}
                icon={MoreIcon}
                size="sm"
                disabled={busy !== null || working}
                label={tr("common.more")}
              />
            )}
          </Menu>
        )}
        actions={actionButtons}
      >
        {detail && <p className="ui-dock-card-note">{detail}</p>}
        {conflictFiles.length > 0 && (
          <CardLinks
            label={tr("isolation.conflictFiles")}
            mono
            links={conflictFiles.map((file) => fileLink(file, () => reviewConflicts(file)))}
            // The Conflicts view opens at the first file the card left out.
            onMore={() => reviewConflicts(conflictFiles[CARD_LINKS_SHOWN])}
          />
        )}
        {delegatedPending && !conflict && !recovering && (
          <CardLinks
            label={tr("isolation.delegatedPending")}
            links={delegated.map((child) => ({ key: child.sessionId, name: child.title, onOpen: () => activateSession(child.sessionId) }))}
          />
        )}
        {steps ? <ProgressSteps steps={steps} /> : null}
        {showPath && <p className="ui-dock-card-note isolation-card-path">{live.worktreePath}</p>}
        {canPickDestination && (
          <DestinationPicker
            checkedOut={checkedOutDestinations}
            others={otherDestinations}
            selected={selectedDestination}
            open={destinationOpen}
            disabled={busy !== null || working}
            onOpenChange={(open) => setDestinationOpenFor({ sessionId, open })}
            onSelect={(destination) => setDestinationFor({ sessionId, key: destination.key })}
          />
        )}
        {conflict && actions?.canResolve === true && !chosenElsewhere && !resolving && (
          <ResolveModelRow
            host={host}
            session={session}
            route={resolveRoute}
            disabled={busy !== null || working}
            onPick={(route) => setResolveRouteFor(route ? { sessionId, route } : null)}
          />
        )}
      </DockCard>
  );

  const overlays = (
    <>
      {confirmingDelete && (
        <Dialog
          title={tr("sidebar.sessionlist.deleteSession")}
          onClose={() => setConfirmingDelete(false)}
          footer={(
            <>
              <Button size="sm" onClick={() => setConfirmingDelete(false)}>{tr("common.cancel")}</Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy !== null}
                busy={busy === "delete"}
                onClick={() => { void confirmDelete(); }}
              >
                {tr("common.delete")}
              </Button>
            </>
          )}
        >
          <p>{tr("isolation.discardConfirmGeneric")}</p>
          <p>{tr("isolation.discardTargetUnchanged", { branch: targetBranch })}</p>
        </Dialog>
      )}
      {pushDialogOpen && (
        <Dialog
          title={tr("isolation.commitAndPush")}
          onClose={() => setPushDialogOpen(false)}
          footer={(
            <>
              <Button size="sm" onClick={() => setPushDialogOpen(false)}>{tr("common.cancel")}</Button>
              <Button
                size="sm"
                variant="primary"
                iconStart={PushIcon}
                disabled={busy !== null || !pushBranchName.trim()}
                busy={busy === "push"}
                onClick={() => { void submitPush(); }}
              >
                {tr("isolation.commitAndPush")}
              </Button>
            </>
          )}
        >
          <label className="isolation-push-field">
            <span>{tr("gitview.branch")}</span>
            <TextInput
              uiSize="sm"
              value={pushBranchName}
              placeholder={tr("gitview.branchNamePlaceholder")}
              aria-label={tr("gitview.branch")}
              onChange={(event) => setPushBranchName(event.target.value)}
            />
          </label>
          <label className="isolation-push-field">
            <span>{tr("gitview.commitMessage")}</span>
            <TextInput
              uiSize="sm"
              value={pushMessage}
              placeholder={tr("gitview.commitMessage")}
              aria-label={tr("gitview.commitMessage")}
              onChange={(event) => setPushMessage(event.target.value)}
            />
          </label>
          <p className="muted">{tr("isolation.commitAndPushHint")}</p>
        </Dialog>
      )}
    </>
  );

  return {
    sessionId,
    card: cardHidden ? null : card,
    done: null,
    overlays,
    integrating: busy === "merge" || pendingAutoMerge || integrating,
    mergedAt: null,
  };
}

export function IsolationLock() {
  const session = useStore((state) =>
    state.sessions.find((candidate) => candidate.id === state.activeSessionId) ?? null,
  );
  const isolation = isolationOf(session);
  if (!session || !isolation) return null;
  const branch = targetLabel(isolation.targetBranch);
  const details = badgeDetails(isolation);
  return (
    <span className="isolation-lock" title={details} aria-label={`${tr("isolation.isolatedBranch", { branch })}. ${details}`}>
      <LockIcon aria-hidden="true" />
    </span>
  );
}

export function IsolationListBadge({ sessionId }: { sessionId: string }) {
  // A merge receipt outranks the isolation marker: a published merge whose
  // cleanup is still pending is merged, not isolated work in progress.
  const mergedInto = useStore((state) =>
    state.sessions.find((candidate) => candidate.id === sessionId)?.isolationMerge?.targetBranch ?? null,
  );
  const isolated = useStore((state) => {
    const session = state.sessions.find((candidate) => candidate.id === sessionId);
    return session?.isolationSummary === "git-worktree" || session?.isolation?.kind === "git-worktree"
      || session?.branch?.startsWith("polyth/isolate/") === true;
  });
  // A merge started from the row's menu: the lock turns into a spinner, then
  // lands as the merged mark (also when cleanup already dropped the receipt).
  const integration = useIntegrationMark(sessionId);
  if (integration?.phase === "integrating") {
    const label = tr("isolation.integratingInto", { branch: integration.branch });
    return (
      <span className="isolation-list-badge is-integrating" role="img" title={label} aria-label={label}>
        <span className="ui-spinner ui-spinner--sm" aria-hidden="true" />
      </span>
    );
  }
  if (mergedInto !== null || integration?.phase === "landed") {
    const label = tr("isolation.mergedIntoBranch", { branch: mergedInto !== null ? targetLabel(mergedInto) : integration!.branch });
    return (
      <span
        className={`isolation-list-badge is-merged${integration?.phase === "landed" ? " is-landed" : ""}`}
        role="img"
        title={label}
        aria-label={label}
      >
        <BranchIcon aria-hidden="true" />
      </span>
    );
  }
  if (!isolated) return null;
  const label = tr("isolation.isolated");
  return (
    <span className="isolation-list-badge" title={label} aria-label={label}>
      <LockIcon aria-hidden="true" />
    </span>
  );
}
