import { Fragment, createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal, flushSync } from "react-dom";
import { createTimelineDerivation } from "../timelineDerivation.ts";
import type { HarnessSelection, RewindFilesOutcome, RewindFilesPreview, SessionEvent, SessionPerson } from "@polyth/contracts";
import { renderMarkdown } from "../markdown.tsx";
import { ChatRunChip, PlaceChip } from "../markdown/render.tsx";
import { parseFileLinkHref } from "../markdown/fileReference.ts";
import { workspaceFileRoots } from "../resources/resolveFile.ts";
import { chatRuns, type ChatRun } from "../sessionRefs.ts";
import { ConversationRepliesContext, createConversationReplies, followingReplies } from "../markdown/conversationReplies.ts";
import { chatDividerParts, emojiOnlyCount, fmtDuration } from "../format.ts";
import { textsBeforeAsk } from "../askedText.ts";
import { groupActivity, mergeThinking, promptIndex, loadDraft, activityGroup, type ActivityGroup, type ActivityItem } from "../utils.ts";
import { executionPresentation, reasoningContinuation, reasoningPreview, toolErrorIsCancellation } from "../execution.ts";
import { activityTitle } from "../activityTitle.ts";
import { useUiSettings } from "../uiPrefs.ts";
import { cancelResume, continuePausedSession, forkSession, loadOlderEvents, openSession, resumeNow, sendMessage, setResumeCompact } from "../init.ts";
import { friendlyError } from "../settings.ts";
import { resumeOptionsForModel } from "../rateLimitRecovery.ts";
import { selfInOpenSpace, useSpaces } from "../spaces.ts";

/** "Me" as the open Space's server names me: in a joined Space, the person's
 *  account on that server, which authors their messages there. */
const activeBrowserAccountId = (): string => selfInOpenSpace(localAccountId());
import { markSessionPerformance } from "../sessionPerformance.ts";
import { requestComposerReplace } from "../composerInsert.ts";
import { refreshSessionArtifacts } from "../sessionArtifacts.ts";
import {
  applyEvent, dismissUiError, focusComposer, getState, oldestSeq, reduceSessionModel, setUiError, usePendingPersonMessages, usePendingSends, useStore, workspaceProjectId, type PendingSend,
} from "../store.ts";
import { rememberPendingPersonRows, withPendingPersonRows } from "../pendingPersonRows.ts";
import { chatAmongOthers } from "../privateRoom.ts";
import { api } from "@polyth/session/web-api";
import {
  JUMP_TO_LATEST_NAME,
  PROMPT_NAV_NAME,
  assistantArticleName,
  assistantTime,
  draftStateOf,
  forkAvailability,
  guardsFromModel,
  mutationErrorMessage,
  promptJumpName,
  reasoningToggleName,
  revertAvailability,
  rewindSeedKey,
  userArticleName,
  userArticleNameFrom,
  type ActionAnnounceAnchor,
  type ActionAvailability,
  type MutationGuards,
} from "../messageActions.ts";
import { applyComposerSeed, discardComposerSeed, loadSeedRecord } from "../drafts.ts";
import { activeBrowserAccountId as localAccountId } from "../accountStorage.ts";
import { decideChatRequest, decidePersonAccess, firstNamesList, mentionTokensOf, personInitials, useSessionPeople } from "../sessionPeople.ts";
import { assignPersonTones, personToneOf } from "../personIdentity.ts";
import { canCollaborateSession } from "../sessionSharing.ts";
import {
  beginConversationSelection, closeConversationStart, conversationSelection, endConversationSelection,
  toggleConversationMessage, useConversationSelection,
  clearConversationStartRequest,
  useConversationStartRequest,
} from "../conversationSelection.ts";
import ConversationStartDialog from "./ConversationStartDialog.tsx";
import "./ConversationStart.css";
import {
  LOW_RESOURCE_TIMELINE_WINDOW,
  TIMELINE_AHEAD_SCREENS,
  TIMELINE_AUTO_CHUNK,
  TIMELINE_CHUNK,
  TIMELINE_FILL_MS,
  TIMELINE_HEAD_KEYS,
  grownLimit,
  heldWindowStart,
  locateWindowHead,
  initialTimelineWindow,
  limitToInclude,
  openingWindow,
  windowStart,
} from "../timelineWindow.ts";
import {
  RAIL_PANEL_ROWS,
  activePromptIndex,
  promptRowTops,
  cursorTickIndex,
  promptRailInset,
  promptRowLabel,
  railWindow,
  scrollbarRailBox,
  scrollbarThickness,
  tickWidth,
  type PromptRailSide,
  type RailBox,
} from "../promptRail.ts";
import { onTimelineTailRequest } from "../timelineTail.ts";
import { captureTimelineAnchor, loadTimelineAnchor, restoreScrollDelta, saveTimelineAnchor, type TimelineAnchor } from "../timelineAnchor.ts";
import { noteScroll, signedPx } from "../scrollJournal.ts";
import { readerAnchorShift, takeReaderAnchor, type ReaderAnchor } from "../timelineReaderAnchor.ts";
import { useTimelineCompanion, useTimelineSessionId } from "../timelineSession.ts";
import { publishPromptVisibility } from "../promptVisibility.ts";
import { landOnPassage, readingPositionIn } from "../conversationPassage.ts";
import { answerRowNode, registerConversationReveal, type ConversationRevealRequest, type RevealableRow } from "../conversationReveal.ts";
import {
  promptAnchorScroll,
  promptLead,
  timelineAskScroll,
  TIMELINE_REJOIN_PX,
  TIMELINE_TAIL_EPSILON,
  timelineFollows,
  timelineReaderPosition,
  timelineReveal,
  timelineTail,
  type TimelineAsk,
  type TimelineBlank,
  type TimelineHold,
} from "../timelineFollow.ts";
import { registerTimelineForecast } from "../timelineForecast.ts";
import {
  adoptTimelineLift,
  captureTimelineLiftRows,
  noteTimelineShift,
  playTimelineLeap,
  playTimelineLift,
  TIMELINE_LIFT_MIN_PX,
  TIMELINE_LIFT_ROW_SELECTOR,
  TIMELINE_SETTLE_EASE,
  timelineLiftMotionDisabled,
  timelineLiftRunning,
  type TimelineLiftRow,
} from "../timelineLift.ts";
import { timelineVisibleArea } from "../timelineVisibleArea.ts";
import { useTimelineStripLane } from "../timelineStripLane.ts";
import { claimTimelineMotion } from "../timelineMotionClaims.ts";
import { getShellMode } from "../responsiveShell.ts";
import {
  beginRestoreMotion,
  cancelRewindMotion,
  pendingRewindMotion,
  settleRewindMotion,
} from "../rewindMotion.ts";
import AttachmentPills from "./AttachmentPills.tsx";
import RewindMarker from "./RewindMarker.tsx";
import RewindFilesDialog, { rewindMarkerFilesLabel, type RewindFilesPhase } from "./RewindFilesDialog.tsx";
import IsolationNotice from "./IsolationNotice.tsx";
import SelectionMenu from "./SelectionMenu.tsx";
import SlotHost, { useSlotVersion } from "./slots/SlotHost.ts";
import { listSlots } from "../slots.ts";
import { coveredTimelineSeqs, mergeTimelineEntries, splitRowsAtEvents, withoutCoveredRows, type SpanningRow } from "../timelineEvents.ts";
import type {
  AssistantMsg,
  ConversationStartedMsg,
  PersonMessageMsg,
  QuestionMsg,
  RenderMessage,
  RenderModel,
  SubagentState,
  TaskActivityMsg,
  ToolMsg,
  UserMsg,
} from "../reduce.ts";
import { showsStreamingCaret } from "../reduce.ts";
import { Icon } from "../icons.tsx";
import ModelPicker from "@polyth/models/model-picker";
import { useRuntimeCatalog } from "@polyth/models/runtime-catalog";
import { rememberHarnessModel, useLastHarnessModels, useModelPrefs } from "@polyth/models/web-prefs";
import { hiddenModelMatcher } from "@polyth/models";
import { lastChosenHarnessModel } from "../composer/discovery.ts";
import { getLocale, tr } from "../i18n/index.ts";
import { normalizeQuestions, questionAnswerDraft, type AnswerMap } from "../questionSerializers.ts";
import { ToolKeepRunning, ToolPulseInline } from "./ToolPulse.tsx";
import TurnIncompleteNotice, { continueIncompleteTurn } from "./TurnIncompleteNotice.tsx";
import ExecutionRow, { ComposerShellRow, ExecutionIcon, useCollapsePresence, useExecutionStop, useExecutionSummary, type ExecutionSummary } from "./ExecutionRow.tsx";
import ActivityTicker, { useTickerKey } from "./ActivityTicker.tsx";
import { useSettledFlag } from "../activityTicker.ts";
import { ArchiveIcon, BotIcon, Button, CheckIcon, ChevronRightIcon, CloseIcon, DockCard, Icon as UiIcon, IconButton, Notice, QuoteIcon, RunSummary, StopIcon, Tooltip, WarningIcon, type RunSummaryState } from "./ui/index.ts";
import { PlayIcon } from "./ui/icons.ts";
import { confirmSessionDelete } from "../sessionActions.ts";
import PausedMark from "./PausedMark.tsx";
import type { TurnLimitState } from "../reduce.ts";
import { transientTurnNoticeKey } from "../turnNotice.ts";
import { startFailureText, startingQueuePrompts } from "../sessionStart.ts";
import { shortMessage } from "../errorPresentation.ts";
import ChatResponseFooter from "./ChatResponseFooter.tsx";
import MessageQuickActions from "./MessageQuickActions.tsx";
import QuestionPrompt from "./QuestionCards.tsx";
import QuestionRecord from "./QuestionRecord.tsx";
import RequestCancelledNotice from "./RequestCancelledNotice.tsx";
import PromptBookmark, { type PromptBookmarkTarget } from "./PromptBookmark.tsx";
import { usePromptTabContent } from "./promptTabs.ts";

const EMPTY_SESSION_EVENTS: SessionEvent[] = [];

/** Person-message selection for "Start session". A context keeps the state
 *  out of the memoized row contract: consumers update when selection changes,
 *  while every other transcript row keeps its identity. */
const PersonSelection = createContext<{
  active: boolean;
  selectable: boolean;
  selected: ReadonlySet<number>;
  toggle: (seq: number) => void;
  enter: (seq: number) => void;
}>({ active: false, selectable: false, selected: new Set(), toggle: () => {}, enter: () => {} });
/** Whether person messages name their authors. Only a one-to-one
 *  conversation (one other person can open it and only they have written)
 *  leaves names out: the header already says who it is. */
const PersonNames = createContext(true);
/** Each person's colour in this chat (personIdentity.ts). */
const PersonTones = createContext<ReadonlyMap<string, number> | null>(null);
const TASK_MARK = { done: "✓", active: "●", failed: "×", pending: "○" } as const;

const BOOKMARK_PREVIEW_LIMIT = 120;

function promptBookmarkPreview(text: string): string {
  const normalized = text.trim();
  return normalized.length > BOOKMARK_PREVIEW_LIMIT
    ? `${normalized.slice(0, BOOKMARK_PREVIEW_LIMIT - 1)}…`
    : normalized;
}

function conversationRowNode(
  timeline: HTMLElement | null,
  rows: readonly RevealableRow[],
  id: string,
): HTMLElement | null {
  return promptRowNode(timeline, id) ?? (timeline ? answerRowNode<HTMLElement>(timeline, rows, id) : null);
}

function promptRowNode(timeline: HTMLElement | null, id: string): HTMLElement | null {
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(id)
    : id.replace(/(["\\])/g, "\\$1");
  return timeline?.querySelector<HTMLElement>(`[data-msg-id="${escaped}"], [data-pending-send="${escaped}"]`) ?? null;
}

/** The transcript row an element stands in. */
function timelineRowOf(timeline: HTMLElement, node: Element): HTMLElement | null {
  let row: Element | null = node;
  while (row !== null && row.parentElement !== timeline) row = row.parentElement;
  return row instanceof HTMLElement ? row : null;
}

/** Where the in-flow transcript ends, in content pixels. The held blank is
 *  always the last in-flow child, starts exactly there, and no row motion ever
 *  transforms it. */
function timelineContentEnd(timeline: HTMLElement): number {
  const floor = timeline.querySelector<HTMLElement>(":scope > .timeline-extent-floor");
  const port = timeline.getBoundingClientRect();
  return (floor ? floor.getBoundingClientRect().top : port.bottom) - port.top + timeline.scrollTop;
}

/** The clearance kept below the last row, which the conversation surface
 *  publishes as its bottom scroll padding. */
function timelineTailClearance(timeline: HTMLElement): number {
  const clearance = Number.parseFloat(getComputedStyle(timeline).scrollPaddingBottom);
  return Number.isFinite(clearance) ? Math.max(0, clearance) : 0;
}

/** Transcript hidden below the line its tail rests on; negative while there is
 *  blank between the two. */
function timelineHiddenBelow(timeline: HTMLElement): number {
  return timelineContentEnd(timeline) - timeline.scrollTop - timeline.clientHeight + timelineTailClearance(timeline);
}

/** In-flow content below the last transcript row: package cards in
 *  `session.timeline.after` (an approval, a secret request) and notices. Layout
 *  offsets, so a running lift's transform never counts. An empty row (a hidden
 *  one reporting offset 0) never stands for the tail alone. */
function timelineTrailingHeight(timeline: HTMLElement): number {
  const floor = timeline.querySelector<HTMLElement>(":scope > .timeline-extent-floor");
  if (!floor) return 0;
  let tailBottom: number | null = null;
  for (const child of Array.from(timeline.children).reverse()) {
    if (!(child instanceof HTMLElement) || !child.matches(TIMELINE_LIFT_ROW_SELECTOR)) continue;
    tailBottom = Math.max(tailBottom ?? 0, child.offsetTop + child.offsetHeight);
    if (child.offsetHeight > 0) break;
  }
  return tailBottom === null ? 0 : Math.max(0, floor.offsetTop - tailBottom);
}

/** Everything that decides where the view rests (timelineFollow.ts), in the
 *  scroller's content pixels. Layout only: a running lift never counts. */
interface TimelineGeometry {
  content: number;
  trailing: number;
  port: number;
  inset: number;
  reading: number;
  gap: number;
  /** The conversation surface: the window less the keyboard. */
  surface: number;
  width: number;
}
interface SettledGeometry extends TimelineGeometry {
  anchor: number | null;
  /** The open question at its end, unless the reader jumped past it. */
  ask: TimelineAsk | null;
}

function surfaceHeight(timeline: HTMLElement): number {
  return timeline.closest<HTMLElement>(".focus-conversation")?.clientHeight ?? timeline.clientHeight;
}

function measureTimeline(timeline: HTMLElement): TimelineGeometry {
  const { inset } = timelineVisibleArea(timeline);
  const port = Math.max(0, timeline.clientHeight - timelineTailClearance(timeline));
  return {
    content: timelineContentEnd(timeline),
    trailing: timelineTrailingHeight(timeline),
    port,
    inset,
    reading: Math.max(0, port - inset),
    gap: Number.parseFloat(getComputedStyle(timeline).rowGap) || 0,
    surface: surfaceHeight(timeline),
    width: timeline.clientWidth,
  };
}

/** The open question the transcript ends with, and the text it is about: the
 *  answer right above it, past the block of any last step. */
function measureAsk(timeline: HTMLElement, geometry: TimelineGeometry, passed: string | null): TimelineAsk | null {
  let card: HTMLElement | null = null;
  for (const child of Array.from(timeline.children).reverse()) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.matches(".question-open")) card = child;
    else if (child.matches(TIMELINE_LIFT_ROW_SELECTOR)) break;
  }
  if (card === null || card.dataset.msgId === passed) return null;
  let above = card.previousElementSibling;
  while (above?.matches(".activity-group, .response-footer-row")) above = above.previousElementSibling;
  const start = above instanceof HTMLElement && above.matches(".msg.assistant:not(.reasoning-row, .question-record)") ? above : card;
  const place = { inset: geometry.inset, gap: geometry.gap, lead: 0 };
  let top = start.offsetTop;
  const prompt = start.previousElementSibling;
  if (prompt instanceof HTMLElement && prompt.matches(".msg.user")) {
    // Words right under their prompt are read with it, as while they arrived.
    top = prompt.offsetTop;
    place.lead = promptLead({ height: prompt.offsetHeight, gap: geometry.gap, reading: geometry.reading });
  } else {
    // Others stand clear of the bookmark that floats over the top.
    const bookmark = timeline.closest(".timeline-viewport")?.querySelector<HTMLElement>(".prompt-island");
    if (bookmark) place.inset = Math.max(place.inset, bookmark.getBoundingClientRect().bottom - timeline.getBoundingClientRect().top);
  }
  return {
    start: promptAnchorScroll({ top, ...place }),
    top: card.offsetTop,
    height: card.offsetHeight,
  };
}

/** Less than this is layout rounding. */
const GEOMETRY_EPSILON = 0.25;
/** A row that got shorter by this much is held over: scroll offsets round to
 *  whole pixels on some screens, where a third of one is a visible twitch. */
const LAYOUT_NOISE_PX = 0.05;
function sameGeometry(a: SettledGeometry, b: SettledGeometry): boolean {
  if ((a.anchor === null) !== (b.anchor === null) || (a.ask === null) !== (b.ask === null)) return false;
  return (["content", "trailing", "port", "inset", "gap", "surface", "width"] as const)
    .every((key) => Math.abs(a[key] - b[key]) < GEOMETRY_EPSILON)
    && Math.abs((a.anchor ?? 0) - (b.anchor ?? 0)) < GEOMETRY_EPSILON;
}

interface JumpOptions {
  focus?: boolean;
  /** Something else places the view right after: land at once. */
  still?: boolean;
}

/** Why the view does not follow right now, although nothing may have moved it. */
interface FollowPause {
  reason: "gesture" | "disclosure" | "selection";
  /** Where the view stood then. */
  scroll: number;
  /** The reader had left the tail before: there is nothing to go back to. */
  away: boolean;
  /** What they pressed open, in content pixels: the end of its control, and of
   *  the transcript, as they stood then. */
  opened: { from: number; content: number } | null;
}

/** The prompt that holds the top of the reading area. */
interface PinnedPrompt {
  id: string;
  /** Still the optimistic echo of a prompt being submitted. */
  echo: boolean;
  row: HTMLElement | null;
  /** How much of a tall one is above the top, for this width (promptLead). */
  lead: number;
  width: number;
}

/** The row at the top of the reading area: the first one whose layout box
 *  reaches below the visible top (`top`, in content pixels). Rows stack in
 *  layout order, so the scan runs from the tail and stops at the first row
 *  wholly above that edge — a followed tail reads only the rows in view. An
 *  empty row (a hidden row reporting offset 0) never stands for a position. */
function timelineReadingTopRow(timeline: HTMLElement, top: number): HTMLElement | null {
  let found: HTMLElement | null = null;
  for (let child = timeline.lastElementChild; child; child = child.previousElementSibling) {
    if (!(child instanceof HTMLElement) || !child.matches(TIMELINE_LIFT_ROW_SELECTOR)) continue;
    const height = child.offsetHeight;
    if (height <= 0) continue;
    if (child.offsetTop + height <= top) break;
    found = child;
  }
  return found;
}

/** One announcement per copy/mutation outcome; text is the accessible record,
 *  while the invoking icon carries the visual confirmation. Screen readers
 *  ignore repeats, so identical text gets an invisible nudge (same trick as
 *  a11y/live.tsx). The single hidden timeline region owns every announcement. */
type Announce = (text: string, anchor?: ActionAnnounceAnchor) => void;

// A thought is a quiet separator, not an activity item. Folded, it shows two
// clamped lines; opened, the whole thought takes the preview's place from its
// first word, so the clamp seems to lift and the text simply continues —
// nothing the clamp hid is skipped and nothing is repeated.
// The disclosure is a native, keyboard-operable control with
// a purpose-and-target name and truthful expanded state; expanding/collapsing
// appends no event.

// Reader-opened thoughts. A thought remounts without the reader closing it —
// its live row folds away, the render window moves, a live tail joins the
// settled prefix — and must come back as it was left. A Thinking mode change
// folds them all.
const openThoughts = new Set<string>();

type TimelineResourceContext = { projectId: string; sessionId: string | null; repositoryId?: string };

function AssistantProse({ m, live, entering = false, resourceContext }: { m: AssistantMsg; live: boolean; entering?: boolean; resourceContext?: TimelineResourceContext }) {
  return (
    <div className={`msg assistant${entering ? " timeline-row-enter" : ""}`} data-message-seq={m.eventSeq}>
      <div className="bubble" dir="auto">
        {renderMarkdown(m.text, m.id, { conversation: true, ...(resourceContext ? { resourceContext } : {}) })}
        {showsStreamingCaret(m, live) && <span className="caret" />}
      </div>
    </div>
  );
}

function Thinking({ m, live, entering = false, resourceContext, inActivity = false }: {
  m: AssistantMsg;
  live: boolean;
  entering?: boolean;
  resourceContext?: TimelineResourceContext;
  inActivity?: boolean;
}) {
  const prefs = useUiSettings();
  const displayMode = inActivity && prefs.thinkingDisplayMode === "activity"
    ? "collapsed"
    : prefs.thinkingDisplayMode;
  // Render provider chunks immediately; the stream owns the pacing.
  const reasoning = m.reasoning;
  const active = !m.finalized && live && m.text.trim() === "";
  // The reader owns the disclosure, including while reasoning streams.
  const openKey = `${resourceContext?.sessionId ?? ""}:${m.id}`;
  const [open, setOpenState] = useState(() => openThoughts.has(openKey));
  const setOpen = (next: boolean) => {
    if (next) openThoughts.add(openKey);
    else openThoughts.delete(openKey);
    setOpenState(next);
  };
  // Preferences change the thought's presentation, not the identity of the
  // entire timeline row. Only the disclosures reset when the mode changes.
  const shownMode = useRef(displayMode);
  useEffect(() => {
    if (shownMode.current === displayMode) return;
    shownMode.current = displayMode;
    openThoughts.clear();
    setOpenState(false);
  }, [displayMode]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const reasoningAtBottom = useRef(true);
  const bodyPresent = useCollapsePresence(open);
  // A single long paragraph can be one source line but many visual lines.
  // Keep the static fast path only for genuinely short thoughts.
  // ponytail: 240 chars approximates two compact lines; measure width only if
  // the typography or chat column becomes dynamic enough to justify it.
  const fullPreview = reasoningPreview(reasoning, false, 0);
  const expandable = reasoningContinuation(reasoning) !== "" || fullPreview.length > 240;
  // A live folded row shows its tail. Static short thoughts keep their full
  // text so a two-line thought never gains an ellipsis.
  const preview = reasoningPreview(reasoning, active, expandable ? 180 : 0);
  // Follow incoming chunks only while the reader is at the reasoning tail.
  useEffect(() => {
    if (!open || !active || !reasoningAtBottom.current) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, active, reasoning]);
  if (displayMode === "activity" && !inActivity) return null;
  const mark = (
    <span className={active ? "reasoning-mark running" : "reasoning-mark"} aria-hidden="true" />
  );
  const body = (
    <div className="reasoning-content">
      <div
        className="reasoning-body"
        ref={bodyRef}
        dir="auto"
        tabIndex={0}
        onScroll={(event) => {
          const el = event.currentTarget;
          reasoningAtBottom.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 16;
        }}
      >
        {renderMarkdown(reasoning, `${m.id}-reasoning`, {
          ...(active ? { streaming: true } : {}),
          ...(resourceContext ? { resourceContext } : {}),
        })}
      </div>
    </div>
  );
  if (displayMode === "expanded") {
    return (
      <div className={`reasoning reasoning-flat${entering ? " timeline-row-enter" : ""}`}>
        {mark}
        {body}
      </div>
    );
  }
  if (!expandable) {
    return (
      <div className={`reasoning reasoning-static${entering ? " timeline-row-enter" : ""}`}>
        <div className="reasoning-heading reasoning-static-header">
          {mark}
          <span className="reasoning-main">
            <span className="reasoning-preview">
              {preview || (active ? tr("timeline.workingThroughTheRequest") : tr("timeline.activityDetail"))}
            </span>
          </span>
        </div>
      </div>
    );
  }
  return (
    <div className={`reasoning${entering ? " timeline-row-enter" : ""}${open ? " open" : ""}`}>
      <button
        type="button"
        className="reasoning-toggle"
        aria-label={reasoningToggleName(open)}
        aria-expanded={open}
        onClick={() => {
          if (!open) reasoningAtBottom.current = true;
          setOpen(!open);
        }}
      >
        {mark}
        {/* Opened, the control keeps only its chevron in the same corner; the
            body below starts where the preview stood. */}
        {!open && (
          <span className="reasoning-main">
            <span className="reasoning-preview">
              {preview || (active ? tr("timeline.workingThroughTheRequest") : tr("timeline.activityDetail"))}
            </span>
          </span>
        )}
        <span className="reasoning-chevron" aria-hidden="true">{open ? <Icon.chevronUp /> : <Icon.chevronRight />}</span>
      </button>
      <div className="reasoning-expand-shell" aria-hidden={!open}>
        <div className="reasoning-collapse-content">
          {bodyPresent && body}
        </div>
      </div>
    </div>
  );
}

function TaskList({ plan }: { plan: NonNullable<RenderModel["tasks"]> }) {
  const completed = plan.items.filter((item) => item.status === "done").length;
  const failed = plan.items.filter((item) => item.status === "failed").length;
  const allDone = completed === plan.items.length;
  const settled = plan.items.every((item) => item.status === "done" || item.status === "failed");
  const active = plan.items.find((item) => item.status === "active");
  const [open, setOpen] = useState(false);
  const itemsPresent = useCollapsePresence(open);
  useEffect(() => {
    if (settled) setOpen(false);
  }, [settled]);
  const detail = [
    tr("timeline.valueCompleteOfValue", { completed, total: plan.items.length }),
    ...(failed > 0 ? [tr("timeline.valueFailedCount", { count: failed })] : []),
    ...(active && !settled ? [active.text] : []),
  ].join(" · ");
  const state: RunSummaryState = failed > 0 && settled ? "failed"
    : active ? "active"
      : allDone ? "completed"
        : "waiting";
  return (
    <section className={`task-list${open ? " open" : ""}`} aria-label={tr("timeline.currentTaskPlan")}>
      <RunSummary
        title={tr("timeline.tasks")}
        meta={detail}
        state={state}
        expanded={open}
        label={`${open ? tr("timeline.collapse") : tr("timeline.expand")} ${tr("timeline.tasks")}, ${detail}`}
        onToggle={() => setOpen((value) => !value)}
      />
      <div className="task-list-expand-shell" aria-hidden={!open}>
        <div className="task-list-collapse-content">
          {itemsPresent && (
            <ul>
              {plan.items.map((item) => (
                <li key={item.id} className={item.status}>
                  <span className="task-list-item-mark" aria-hidden="true">{TASK_MARK[item.status]}</span>
                  <span>{item.text}</span>
                  {item.status !== "pending" && <VisuallyHiddenStatus status={item.status} />}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

/** Text alternative for the task glyph so state never rides on shape alone. */
function VisuallyHiddenStatus({ status }: { status: "done" | "active" | "failed" }) {
  const label = status === "done" ? "completed" : status === "active" ? "in progress" : "failed";
  return <span className="sr-only">({label})</span>;
}

function AssistantView({
  m,
  announce,
  plan,
  regeneratePrompt,
  turn,
  terminal = false,
  segmentStartedAt,
  live = false,
  entering = false,
  leaving = false,
  progress = false,
  resourceContext,
  turnFiles,
  turnFrom,
  turnUntil,
}: {
  m: AssistantMsg;
  announce?: Announce;
  plan?: NonNullable<RenderModel["tasks"]>;
  regeneratePrompt?: { eventSeq: number; text: string; attachments?: UserMsg["attachments"] };
  turn?: RenderModel["turn"];
  /** The answer closes its finished or stopped turn, so the turn's footer sits
   *  under it. When other rows follow it, the footer is a row of its own
   *  after them (TurnFooterRow). */
  terminal?: boolean;
  segmentStartedAt?: number;
  /** True while this row is the latest assistant row of a working turn: its
   *  thinking block reflects incoming reasoning chunks immediately. */
  live?: boolean;
  entering?: boolean;
  leaving?: boolean;
  /** An activity block follows this answer, and nobody is asked about it
   *  (askedText.ts): it is a progress update, read in
   *  a quieter ink (a class, not a sibling :has(), which re-matched on every
   *  row insertion and reflowed stale on older touch WebKit). */
  progress?: boolean;
  resourceContext?: TimelineResourceContext;
  turnFiles?: readonly string[];
  /** A terminal answer's turn: event numbers from its prompt up to the next. */
  turnFrom?: number;
  turnUntil?: number;
}) {
  const reasoningOnly = m.text.trim() === "" && m.reasoning.trim() !== "";
  const hasAnswer = m.text.trim() !== "" || (!m.finalized && !reasoningOnly);
  const answer = m.text;
  const articleProps = hasAnswer
    ? ({ role: "article", "aria-label": assistantArticleName(m.finalized, assistantTime(m)) } as const)
    : undefined;
  return (
    <div className={`msg assistant${reasoningOnly ? " reasoning-row" : ""}${progress && hasAnswer ? " progress-update" : ""}${entering ? " timeline-row-enter" : ""}${leaving ? " rewind-leaving" : ""}`} data-message-seq={m.eventSeq} {...(articleProps ?? {})}>
      {m.reasoning.trim() !== "" && <Thinking m={m} live={live} resourceContext={resourceContext} />}
      {hasAnswer && (
        <div className="bubble" dir="auto">
          {renderMarkdown(answer || "", m.id, {
            conversation: true,
            // Only the live row of a working turn: a chunk-only answer of a
            // stopped turn never finalizes and must show its whole text.
            ...(live && !m.finalized ? { streaming: true } : {}),
            ...(resourceContext ? { resourceContext } : {}),
            ...(turnFiles && turnFiles.length > 0 ? { knownFiles: turnFiles } : {}),
          })}
          {showsStreamingCaret(m, live) && <span className="caret" />}
        </div>
      )}
      {/* Only a finished turn has the footer (model identity and quick
          actions), as its last line. */}
      {hasAnswer && terminal && (
        <ChatResponseFooter
          m={m}
          announce={announce}
          turn={turn}
          segmentStartedAt={segmentStartedAt}
          regeneratePrompt={regeneratePrompt}
          turnFrom={turnFrom}
          turnUntil={turnUntil}
        />
      )}
      {plan && plan.items.length > 0 && <TaskList plan={plan} />}
    </div>
  );
}

/** The footer of a turn whose last answer other rows follow (a stopped run's
 *  activity): the turn's last line, never between the answer and that work. */
const TurnFooterRow = memo(function TurnFooterRow({ rev: _rev, leaving, ...footer }: Parameters<typeof ChatResponseFooter>[0] & { rev: number; leaving: boolean }) {
  return (
    <div className={`msg response-footer-row${leaving ? " rewind-leaving" : ""}`}>
      <ChatResponseFooter {...footer} />
    </div>
  );
}, (prev, next) =>
  // model.turn mutates in place, as in MessageRow
  prev.turn === undefined && next.turn === undefined
  && prev.rev === next.rev
  && prev.m === next.m
  && prev.leaving === next.leaving
  && prev.announce === next.announce
  && prev.segmentStartedAt === next.segmentStartedAt
  && prev.regeneratePrompt === next.regeneratePrompt
  && prev.turnFrom === next.turnFrom
  && prev.turnUntil === next.turnUntil);

function shellCommandText(input: ToolMsg["input"]): string {
  return typeof input.command === "string" ? input.command : JSON.stringify(input, null, 2);
}

export function shellCardCopyText(
  input: ToolMsg["input"],
  output?: string,
  error?: string,
): string {
  const command = shellCommandText(input);
  return [command, output, error].filter((part): part is string => typeof part === "string" && part.length > 0).join("\n\n");
}

function TaskActivityRow({ activity, entering = false, leaving = false }: { activity: TaskActivityMsg; entering?: boolean; leaving?: boolean }) {
  const label = activity.action === "created"
    ? tr("timeline.taskCreated")
    : activity.action === "started"
      ? tr("timeline.taskStarted")
      : activity.action === "completed"
        ? tr("timeline.taskCompleted")
        : tr("timeline.taskFailed");
  return (
    <div className={`task-activity ${activity.action}${entering ? " timeline-row-enter" : ""}${leaving ? " rewind-leaving" : ""}`} data-task-id={activity.taskId}>
      <span className="task-activity-mark" aria-hidden="true">
        {activity.action === "completed" ? "✓" : activity.action === "failed" ? "✕" : "•"}
      </span>
      {/* Read like a step: what, then a quiet kind. */}
      <span className="task-activity-copy">
        <span className="task-activity-text">{activity.text}</span>
        <span className="task-activity-kind">{label}</span>
      </span>
    </div>
  );
}

// Contiguous technical work is projected into an activity group. Settled runs
// collapse to a summary; the current run shows one live row without promoting
// every tool to a separate card. A turn may contain several such groups when
// the agent resumes work after a visible assistant message.
function childForTool(tool: ToolMsg, subagents: SubagentState | null): SubagentState["agents"][number] | undefined {
  if (!subagents || executionPresentation(tool).kind !== "subagent") return undefined;
  const metadataId = ["sessionId", "sessionID", "childSessionId", "child_session_id"]
    .map((key) => tool.metadata?.[key])
    .find((value): value is string => typeof value === "string");
  if (metadataId) return subagents.agents.find((agent) => agent.sessionId === metadataId);
  const description = typeof tool.input.description === "string" ? tool.input.description : undefined;
  return subagents.agents.find((agent) =>
    agent.label === description || agent.currentTask === tool.input.prompt);
}

/** The composer dock comes to rest within this long after a turn ends: its
 *  status line leaves with the turn. The height it gives back stays blank, so
 *  the last lines of an answer never drop as it ends. */
const TURN_END_DOCK_MS = 1_000;
/** A wheel tick, a key or a finger that moved no scroll within this long meant
 *  something else: a code block under the pointer, a tap that trembled. */
const GESTURE_SETTLE_MS = 250;
/** A disclosure the reader opened has unfolded after this long. */
const DISCLOSURE_SETTLE_MS = 450;
/** Confirmed rewind rows remain in flow for one compact exit before removal
 *  (matches `rewind-row-exit` in styles.css). */
const REWIND_EXIT_MS = 220;
/** The survivors' glide to the composer edge once the cut rows are removed. */
const REWIND_GLIDE_MS = 280;
/** Revealed earlier history that lands in view fades in, opacity only. */
const PREPEND_FADE_MS = 180;
/** A finger's scroll has come to rest once no scroll event (momentum
 *  included) arrived for this long after it lifted. */
const TOUCH_SCROLL_REST_MS = 150;
/** A finger that ends this far from where it came down has scrolled. */
const TOUCH_SLOP_PX = 8;
/** Scrolling asks for older history again this long after it got none. */
const OLDER_RETRY_MS = 5_000;
/** Every move of the view goes through here and says how far, not where. A
 *  phone's browser scrolls in a process of its own, so the place the page knows
 *  is as old as its last frame. WebKit puts a written place over all the finger
 *  did since, two screens of it on a busy phone, and adds a distance to it. */
function scrollViewTo(timeline: HTMLElement, top: number): void {
  timeline.scrollBy(0, top - timeline.scrollTop);
}
/** Whether this window's reader scrolls by touch: the last scroll input was
 *  a finger, not a wheel or a mouse. Earlier history then mounts held, never
 *  with a scroll write (see the reveal effect): the next swipe may have begun
 *  before the commit is over, in a chat the finger has not touched yet too
 *  (the tap that opened it counts). */
let touchReader = false;
if (typeof window !== "undefined") {
  const listen = { passive: true, capture: true };
  window.addEventListener("touchstart", () => { touchReader = true; }, listen);
  window.addEventListener("wheel", () => { touchReader = false; }, listen);
  window.addEventListener("pointerdown", (event) => { if (event.pointerType === "mouse") touchReader = false; }, listen);
}
/** The composer draft a confirmed revert restores, bound to its session. */
type RewindDraft = {
  sessionId: string;
  markerSeq: number;
  atSeq: number;
  text: string;
  attachments?: UserMsg["attachments"];
};
/** A local Revert & edit: `confirming` until the marker for `atSeq` is in the
 *  model, then the in-place exit of the cut rows, then the survivors' glide. */
type RevertExit = {
  sessionId: string;
  atSeq: number;
  markerSeq: number | null;
  phase: "confirming" | "leaving" | "gliding";
};

function activityItemNode(
  item: ActivityItem,
  subagents: SubagentState | null,
  live: boolean,
  entering: boolean,
  sessionId: string | null,
  resourceContext?: TimelineResourceContext,
  headless = false,
): ReactNode {
  // A step shows what it is, not its whole output. Assistant text is the same
  // reading surface as the timeline answer — never secondary thinking type.
  if (item.kind === "tool") {
    return <ExecutionRow key={item.id} message={item} subagent={childForTool(item, subagents)} entering={entering} sessionId={sessionId} headless={headless} />;
  }
  if (item.kind === "assistant") {
    const thought = item.reasoning.trim() !== ""
      ? <Thinking key={`${item.id}-reasoning`} m={{ ...item, text: "" }} live={live} entering={entering} resourceContext={resourceContext} inActivity />
      : null;
    const prose = item.text.trim() !== ""
      ? <AssistantProse key={`${item.id}-text`} m={item} live={live} entering={entering} resourceContext={resourceContext} />
      : null;
    return thought && prose ? <Fragment key={item.id}>{thought}{prose}</Fragment> : thought ?? prose;
  }
  return <TaskActivityRow key={item.id} activity={item} entering={entering} />;
}

function derivedActivityState(g: ActivityGroup, live: boolean): RunSummaryState {
  const latestTasks = new Map(g.tasks.map((task) => [task.taskId, task]));
  if (g.tools.some((tool) => tool.status === "error" && toolErrorIsCancellation(tool.error))) return "cancelled";
  if (g.tools.some((tool) => tool.status === "error") || [...latestTasks.values()].some((task) => task.action === "failed")) return "failed";
  // Task starts and completions can live in separate blocks. Historical
  // headers must not animate from an unmatched start, but retain failures.
  if (!live) return "completed";
  if (g.tools.some((tool) => tool.status === "pending" || tool.status === "running") || [...latestTasks.values()].some((task) => task.action === "started")) return "active";
  return g.settled ? "completed" : "waiting";
}

/** The step a live block's line names: its newest action or thought. Task
 *  lifecycle rows never take the line — the session title and overview own
 *  their live presentation. */
function tickerStep(items: readonly ActivityItem[], thinkingInActivity: boolean): ActivityItem | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === "tool") return item;
    if (item.kind === "assistant" && (item.text.trim() !== "" || (thinkingInActivity && item.reasoning.trim() !== ""))) return item;
  }
  return undefined;
}

/** The words of a step's live line, exactly as the folded step reads them,
 *  and the same words as plain text for the block's accessible name (the
 *  visible line is always part of the name). */
function stepLine(item: ActivityItem, summary: ExecutionSummary | null): { glyph?: ExecutionSummary; label?: string; preview: string; command: boolean; spoken?: string } {
  if (item.kind === "tool" && summary) {
    // A step whose glyph names the action has no label: its content leads.
    return { glyph: summary, label: summary.title, preview: summary.preview, command: summary.kind === "shell" || summary.kind === "test", spoken: summary.spoken };
  }
  if (item.kind === "assistant") {
    return item.text.trim() !== ""
      ? { preview: reasoningPreview(item.text, true, 160), command: false }
      : { label: tr("timeline.thinking"), preview: reasoningPreview(item.reasoning, true, 160), command: false };
  }
  return { preview: item.kind === "task" ? item.text : "", command: false };
}

function StepLineView({ line, tail }: { line: ReturnType<typeof stepLine>; tail?: ReactNode }) {
  return <span className="activity-ticker-step live">
    {line.glyph && <span className="activity-ticker-glyph" aria-hidden="true"><ExecutionIcon glyph={line.glyph.glyph} image={line.glyph.image} /></span>}
    {line.label && <strong>{line.label}</strong>}
    {line.preview && <span className={`activity-ticker-preview${line.command ? " command" : ""}${line.glyph && !line.label ? " lead" : ""}`}>{line.preview}</span>}
    {tail}
  </span>;
}

/** The leaving line keeps its own words while it fades. */
function ToolStepLine({ tool, sessionId }: { tool: ToolMsg; sessionId: string | null }) {
  const summary = useExecutionSummary(tool, sessionId);
  return <StepLineView line={stepLine(tool, summary)} />;
}

/** A running command's Stop shows only once it has run this long: steps that
 *  finish within a beat never flash a control in and out beside the line. */
const LIVE_STOP_DELAY_MS = 700;

export function ActivityGroupView({
  g,
  subagents,
  state: stateOverride,
  entering = false,
  leaving = false,
  livePresentation = true,
  ticking = false,
  sessionId = null,
  resourceContext,
}: {
  g: ActivityGroup;
  subagents: SubagentState | null;
  state?: RunSummaryState;
  entering?: boolean;
  leaving?: boolean;
  /** False for idle/historical groups: their header never animates. */
  livePresentation?: boolean;
  /** The block is the live tail of a working turn: its line names the step
   *  in progress. Once anything follows it, the line settles on the summary. */
  ticking?: boolean;
  sessionId?: string | null;
  resourceContext?: TimelineResourceContext;
}) {
  const state = stateOverride ?? derivedActivityState(g, livePresentation);
  const active = state === "active" || state === "waiting";
  const prefs = useUiSettings();
  const thinkingInActivity = prefs.thinkingDisplayMode === "activity";
  // The block never opens itself. Running work is named by its own line;
  // opening the block is a reader decision only.
  const [open, setOpen] = useState(false);
  const itemsPresent = useCollapsePresence(open);
  const files = new Set(g.tools.flatMap((tool) => {
    const presentation = executionPresentation(tool);
    return [
      ...(tool.changedFiles ?? []),
      ...(presentation.files?.map((file) => file.path) ?? []),
      ...(presentation.path ? [presentation.path] : []),
    ];
  })).size;
  const lineStats = g.tools.reduce((acc, tool) => {
    const stats = executionPresentation(tool).stats;
    if (!stats) return acc;
    return { add: acc.add + stats.add, del: acc.del + stats.del };
  }, { add: 0, del: 0 });
  const stepCount = g.items.filter((item) => !thinkingInActivity || item.kind !== "assistant" || item.text.trim() !== "").length;
  const counts = [
    stepCount === 1 ? tr("timeline.valueStepCount", { count: stepCount }) : tr("timeline.valueStepsCount", { count: stepCount }),
    ...(files > 0 ? [files === 1 ? tr("timeline.valueFileCount", { count: files }) : tr("timeline.valueFilesCount", { count: files })] : []),
  ].join(" · ");
  const duration = fmtDuration(g.ms);
  const meta = `${counts} · ${duration}`;
  // The header names what happened inside instead of a generic "Activity".
  // The title already carries the counts, so narrow screens drop them from
  // the meta and keep the room for the title.
  const title = activityTitle(g);
  const metaNode = <><span className="activity-summary-counts">{counts} · </span>{duration}</>;
  // The live line: the newest step while the block is the working tail, the
  // summary otherwise. It swaps in place, so the block stays one row; what
  // describes the line (its name, the Stop) follows the words on screen.
  const target = ticking ? tickerStep(g.items, thinkingInActivity) : undefined;
  const ticker = useTickerKey(target?.id ?? "summary");
  const shownStep = ticker.shown === "summary" ? undefined : g.items.find((item) => item.id === ticker.shown);
  const shownTool = shownStep?.kind === "tool" ? shownStep : undefined;
  const shownSummary = useExecutionSummary(shownTool, sessionId);
  const shownLine = shownStep ? stepLine(shownStep, shownSummary) : null;
  // A block that holds one call names it once: open, the block's header stays
  // the only line (and the only toggle) and the call shows its details without
  // repeating its own summary row ("Test Run tests" over "Test Run tests").
  // The header then keeps the time and the Stop the row would have carried.
  const soleTool = g.items.length === 1 && g.items[0]!.kind === "tool"
    && executionPresentation(g.items[0]!).kind !== "subagent" ? g.items[0] : undefined;
  const renderLine = (key: string): ReactNode => {
    if (key === ticker.shown && shownLine) {
      // Open, the running row below shows the time itself: no second copy.
      return shownTool?.status === "running" && (!open || soleTool !== undefined)
        ? <StepLineView line={shownLine} tail={<ToolPulseInline sessionId={sessionId} callId={shownTool.callId} startedAt={shownTool.time} kept={shownTool.keptRunning === true} keptBy={shownTool.keptBy} />} />
        : <StepLineView line={shownLine} />;
    }
    const item = key === "summary" ? undefined : g.items.find((candidate) => candidate.id === key);
    if (!item) return <><strong>{title}</strong><small>{metaNode}</small></>;
    if (item.kind === "tool") return <ToolStepLine tool={item} sessionId={sessionId} />;
    return <StepLineView line={stepLine(item, null)} />;
  };
  // A command the line names while it runs gets a Stop beside the line, once
  // it has run for a beat. An open block shows the step's own Stop instead,
  // and a delegated agent is stopped from its own session.
  const stopCandidate = shownTool && shownTool.status === "running" && (!open || soleTool !== undefined)
    && shownSummary !== null && shownSummary.kind !== "subagent" ? shownTool : undefined;
  const stopper = useExecutionStop(stopCandidate, sessionId, stopCandidate !== undefined);
  const showStop = useSettledFlag(stopper.canStop, LIVE_STOP_DELAY_MS);
  const sectionRef = useRef<HTMLElement>(null);
  const stopFocused = useRef(false);
  // A Stop that leaves while it holds focus hands it to the block's line,
  // never to the page.
  useLayoutEffect(() => {
    if (showStop || !stopFocused.current) return;
    stopFocused.current = false;
    sectionRef.current?.querySelector<HTMLElement>(":scope > .ui-run-summary")?.focus();
  }, [showStop]);
  const lineText = shownLine ? shownLine.spoken ?? [shownLine.label, shownLine.preview].filter(Boolean).join(" ") : "";
  const labelValue = lineText ? `${lineText} · ${title} · ${meta}` : `${title} · ${meta}`;
  return (
    <section ref={sectionRef} className={`msg assistant activity-group${entering ? " timeline-row-enter" : ""}${open ? " open" : ""}${active ? " current" : ""}${leaving ? " rewind-leaving" : ""}${showStop ? " has-live-stop" : ""}`} aria-label={tr("timeline.agentActivity")}>
      <RunSummary
        title={title}
        meta={metaNode}
        copy={<ActivityTicker ticker={ticker} render={renderLine} />}
        state={state}
        expanded={open}
        additions={lineStats.add}
        deletions={lineStats.del}
        label={open
          ? tr("timeline.collapseActivityValue", { value: labelValue })
          : tr("timeline.expandActivityValue", { value: labelValue })}
        diffLabel={tr("timeline.valueAdditionsValueDeletions", { additions: lineStats.add, deletions: lineStats.del })}
        onToggle={() => setOpen((value) => !value)}
      />
      {showStop && (
        <span
          className="activity-live-stop"
          onFocus={() => { stopFocused.current = true; }}
          onBlur={() => { stopFocused.current = false; }}
        >
          {/* In the last two minutes before the silence stop, Keep running
              comes in before Stop, so Stop never moves. */}
          {stopCandidate && (
            <ToolKeepRunning
              sessionId={sessionId}
              callId={stopCandidate.callId}
              startedAt={stopCandidate.time}
              kept={stopCandidate.keptRunning === true}
              onKept={() => sectionRef.current?.querySelector<HTMLElement>(":scope > .ui-run-summary")?.focus()}
            />
          )}
          <Button
            className="execution-stop"
            variant="danger"
            size="sm"
            iconStart={StopIcon}
            busy={stopper.stopping}
            onPointerDown={stopper.armPointer}
            onClick={(event) => stopper.stop(event)}
          >
            {tr("common.stop")}
          </Button>
        </span>
      )}
      <div className="activity-group-expand-shell" aria-hidden={!open}>
        <div className="activity-group-collapse-content">
          {itemsPresent && (
            <div className="activity-group-items">
              {g.items.map((item, index) =>
                activityItemNode(item, subagents, ticking && index === g.items.length - 1, entering && active && index === g.items.length - 1, sessionId, resourceContext, item === soleTool))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/** True while the element is taller than its clamp. Measured only while the
 *  clamp is on, so expanding never erases the control that collapses it. */
function useClipped(ref: RefObject<HTMLElement | null>, clamped: boolean, lines: number): boolean {
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || !clamped) return;
    const measure = () => setClipped(element.scrollHeight - element.clientHeight > 1);
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, clamped, lines]);
  return clipped;
}

/** A sent prompt is a record, not a wall of text: the log keeps a few lines
 *  (four by default; Settings → Chat picks 4–20) and the rest stays one tap
 *  away. The same setting can turn the fold off, and then every prompt shows
 *  in full with no control. */
export function UserPrompt({ text, id, resourceContext }: { text: string; id: string; resourceContext?: TimelineResourceContext }) {
  const { collapseLongPrompts: collapse, collapsePromptLines: lines } = useUiSettings();
  const [open, setOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const clipped = useClipped(bodyRef, collapse && !open, lines) && collapse;
  return (
    <>
      <div
        className={`user-prompt${!collapse || open ? " open" : clipped ? " clipped" : ""}`}
        style={{ "--prompt-fold-lines": lines } as CSSProperties}
        ref={bodyRef}
      >
        {renderMarkdown(text, id, resourceContext ? { resourceContext } : {})}
      </div>
      {clipped && (
        <button
          type="button"
          className="user-prompt-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? tr("timeline.collapse") : tr("timeline.expand")}
          <span aria-hidden="true">{open ? <Icon.chevronUp /> : <Icon.chevronDown />}</span>
        </button>
      )}
    </>
  );
}

/** Lines a start message keeps while folded. */
const SEED_FOLD_LINES = 4;

/** The message a chat starts from (`session/seed`, or the unsent chat's own
 *  before it exists): shown as it was — a prompt bubble or answer prose —
 *  folded to a few lines with the rest one tap away, under a quiet caption
 *  saying where it came from. Always folded at first, whatever the prompt
 *  fold setting: it is context, and the person's own words follow it. */
export function SessionSeedPreview({ role, text, id, eventSeq, resourceContext }: {
  role: "user" | "assistant";
  text: string;
  id: string;
  eventSeq?: number;
  resourceContext?: TimelineResourceContext;
}) {
  const [open, setOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const clipped = useClipped(bodyRef, !open, SEED_FOLD_LINES);
  const caption = tr(role === "assistant" ? "timeline.seed.fromAnswer" : "timeline.seed.fromPrompt");
  return (
    <div className={`msg ${role} session-seed`} data-msg-id={id} data-message-seq={eventSeq} data-seed-role={role}
      role="article" aria-label={caption}>
      <div className="session-seed-caption ui-meta" dir="auto">
        <UiIcon icon={QuoteIcon} size="sm" />
        <span>{caption}</span>
      </div>
      <div className="bubble" dir="auto">
        <div
          className={`session-seed-body${open ? " open" : clipped ? " clipped" : ""}`}
          style={{ "--prompt-fold-lines": SEED_FOLD_LINES } as CSSProperties}
          ref={bodyRef}
        >
          {renderMarkdown(text, id, { ...(role === "assistant" ? { conversation: true } : {}), ...(resourceContext ? { resourceContext } : {}) })}
        </div>
        {clipped && (
          <button
            type="button"
            className="user-prompt-toggle"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? tr("timeline.collapse") : tr("timeline.expand")}
            <span aria-hidden="true">{open ? <Icon.chevronUp /> : <Icon.chevronDown />}</span>
          </button>
        )}
      </div>
    </div>
  );
}

/** The prompt the reader just submitted, shown at the tail while admission is
 *  still in flight. Deliberately the same row shape as a canonical user turn —
 *  the canonical event replaces it in one commit with no reflow — but it owns
 *  no message actions, because there is no canonical message to act on yet,
 *  and no `article` role, because it would have to claim a send time nothing
 *  has confirmed. The composer's activity dock carries the live status; the
 *  canonical row arrives seconds later with its real timestamped label. */
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One person message as a chat bubble: the reader's own at the inline end on
 *  the accent, everyone else's at the start. A run from one author shares one
 *  name (opening its first bubble) and one mark and tail (beside its last),
 *  both in that person's colour; a
 *  centered time divider opens each new stretch of time; the exact time shows
 *  on hover. A quiet note says when the agent gets it too. Never a prompt. */
function PersonMessageView({ m, entering = false }: { m: PersonMessageMsg; entering?: boolean }) {
  const selection = useContext(PersonSelection);
  const named = useContext(PersonNames);
  const tones = useContext(PersonTones);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressed = useRef(false);
  const clearLongPress = () => {
    if (longPressTimer.current !== null) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  };
  useEffect(() => clearLongPress, []);
  // A message still on its way has no place in the log to choose yet.
  const selectable = selection.selectable && !m.pending;
  const selected = selection.active && selection.selected.has(m.eventSeq);
  const self = activeBrowserAccountId();
  const authorName = m.author?.name?.trim() || tr("timeline.anotherPerson");
  const own = m.author?.userId === self;
  const time = new Date(m.time);
  const locale = getLocale();
  const timeLabel = time.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  const divider = m.timeBreak ? chatDividerParts(m.time, Date.now(), locale) : null;
  const emoji = useMemo(() => emojiOnlyCount(m.text), [m.text]);
  const mediaOnly = m.text.trim() === "" && (m.attachments?.length ?? 0) > 0;
  // A request to archive or delete sent without words: its sentence is the message.
  const bareRequest = m.chatRequest && m.text.trim() === "" && !mediaOnly ? chatRequestSentence(m.chatRequest) : null;
  const identity = named && !own;
  const tone = identity ? personToneOf(tones, m.author?.userId) : null;
  const parts = useMemo(() => {
    // A chat the message names (the composer's `@Title` token, a bare link or
    // the chat's id standing alone) is drawn as the transcript draws it.
    type Part = ChatRun & { mention?: SessionPerson; own?: boolean };
    const withChats: (text: string) => Part[] = chatRuns;
    const byToken = new Map<string, SessionPerson>();
    for (const mention of m.mentions) {
      for (const token of mentionTokensOf(mention.name ?? mention.userId)) {
        if (token.length > 1 && !byToken.has(token)) byToken.set(token, mention);
      }
    }
    if (byToken.size === 0) return withChats(m.text);
    const tokens = [...byToken.keys()].sort((a, b) => b.length - a.length);
    // A token ends at a word boundary, so "@Ann" never claims "@Anna".
    const pattern = new RegExp(`(${tokens.map((token) => escapeRegExp(token)).join("|")})(?![\\p{L}\\p{N}_])`, "gu");
    return m.text.split(pattern).flatMap((part): Part[] => {
      const mention = byToken.get(part);
      if (!mention) return withChats(part);
      return [{ text: part.replace(/_/g, " "), mention, own: mention.userId === self }];
    });
  }, [m.text, m.mentions, self]);
  return (
    <>
    {divider && (
      <div className="person-message-divider ui-meta">
        <time dateTime={time.toISOString()}><b>{divider.day}</b> {divider.time}</time>
      </div>
    )}
    <div
      className={`msg person-message${own ? " is-own" : ""}${mediaOnly ? " is-media-only" : ""}${m.continuation ? " is-continuation" : ""}${m.continued ? " is-continued" : ""}${identity ? " is-named" : ""}${entering ? " is-entering" : ""}${selectable ? " is-selectable" : ""}${selection.active ? " is-selecting" : ""}${selected ? " is-selected" : ""}${m.pending ? " is-sending" : ""}`}
      {...(m.pending ? { "aria-busy": true } : {})}
      data-msg-id={m.id}
      data-message-seq={m.eventSeq}
      role={selection.active ? "checkbox" : "article"}
      {...(selection.active ? { "aria-checked": selected, tabIndex: 0 } : {})}
      aria-label={selection.active
        ? tr("conversation.selectMessage", { name: authorName })
        : tr("timeline.personMessageFrom", { name: authorName })}
      onClick={selection.active ? () => {
        if (longPressed.current) { longPressed.current = false; return; }
        if (m.pending) return;
        selection.toggle(m.eventSeq);
      } : undefined}
      onKeyDown={selection.active ? (event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        if (m.pending) return;
        selection.toggle(m.eventSeq);
      } : undefined}
      onPointerDown={selectable && !selection.active ? (event) => {
        if (event.pointerType !== "touch") return;
        longPressed.current = false;
        clearLongPress();
        longPressTimer.current = setTimeout(() => {
          longPressTimer.current = null;
          longPressed.current = true;
          selection.enter(m.eventSeq);
        }, 500);
      } : undefined}
      onPointerUp={clearLongPress}
      onPointerLeave={clearLongPress}
      onPointerCancel={clearLongPress}
    >
      {selection.active && (
        <span className="ui-checkbox-box person-message-check" aria-hidden="true">
          {selected && <UiIcon icon={CheckIcon} size="sm" />}
        </span>
      )}
      {identity && !m.continued && (
        <span className="person-mark person-message-mark" data-person-tone={tone ?? undefined} aria-hidden="true">{personInitials(authorName)}</span>
      )}
      <div className="person-message-line">
        <div className="person-message-stack">
          {/* Attachments alone are the message: no bubble round them, the
              run's name (if any) stands above them as it does over emoji. */}
          {mediaOnly && identity && !m.continuation && (
            <span className="person-message-author" data-person-tone={tone ?? undefined} aria-hidden="true"><bdi>{authorName}</bdi></span>
          )}
          {!mediaOnly && <div className={`person-message-text${emoji ? " is-emoji" : ""}`} {...(emoji ? { "data-emoji": emoji } : {})}>
            {/* In a group the run's first bubble opens with its author's name,
                in their colour, so each voice reads at a glance. */}
            {identity && !m.continuation && (
              <span className="person-message-author" data-person-tone={tone ?? undefined} aria-hidden="true"><bdi>{authorName}</bdi></span>
            )}
            {bareRequest !== null ? bareRequest : parts.map((part, index) => part.mention
              ? (
                <span
                  key={index}
                  className={`person-mention${part.own ? " is-self" : ""}`}
                  data-person-tone={part.own ? undefined : personToneOf(tones, part.mention.userId) ?? undefined}
                  title={part.mention.name}
                >{part.text}</span>
              )
              : part.chat
                ? <ChatRunChip key={index} run={{ text: part.text, chat: part.chat }} />
                : part.place ? <PlaceChip key={index} place={part.place} />
                  : <Fragment key={index}>{part.text}</Fragment>)}
          </div>}
          {m.attachments && m.attachments.length > 0 && (
            <AttachmentPills attachments={m.attachments} />
          )}
        </div>
        <time className="person-message-time ui-meta" dateTime={time.toISOString()}>{timeLabel}</time>
      </div>
      {m.carryToAgent && (
        <div className="person-message-carry" {...(m.delivered ? { "data-delivered": "" } : {})}>
          <UiIcon icon={m.delivered ? CheckIcon : BotIcon} size="sm" />
          <span>{m.delivered ? tr("timeline.carryDelivered") : tr("timeline.carryPending")}</span>
        </div>
      )}
      {m.accessRequest && <PersonAccessNote m={m} request={m.accessRequest} own={own} />}
      {m.chatRequest && <PersonChatRequestNote m={m} request={m.chatRequest} bare={bareRequest !== null} />}
    </div>
    </>
  );
}

/** A message that asks to open the chat to people it names. Only the two people
 *  it concerns see this: whoever asked follows it here, and whoever was asked
 *  answers here, durably, when the alert is long gone. */
function PersonAccessNote({ m, request, own }: {
  m: PersonMessageMsg;
  request: NonNullable<PersonMessageMsg["accessRequest"]>;
  own: boolean;
}) {
  const sessionId = useTimelineSessionId();
  const [busy, setBusy] = useState<"share" | "decline" | null>(null);
  const [failed, setFailed] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const asked = request.approver.userId === activeBrowserAccountId();
  if (!own && !asked) return null;
  const locale = getLocale();
  const names = firstNamesList(request.people.map((person) => person.name ?? person.userId), locale);
  if (request.outcome) {
    return (
      <div className="person-message-access">
        <UiIcon icon={request.outcome === "shared" ? CheckIcon : CloseIcon} size="sm" />
        <span>{tr(request.outcome === "shared" ? "timeline.personAccess.shared" : "timeline.personAccess.declined", { names })}</span>
      </div>
    );
  }
  if (!asked) {
    return (
      <div className="person-message-access">
        <span>{tr("timeline.personAccess.asked", { name: firstNamesList([request.approver.name ?? request.approver.userId], locale) })}</span>
      </div>
    );
  }
  const answer = (decision: "share" | "decline") => {
    if (!sessionId || busy) return;
    setBusy(decision);
    setFailed(false);
    // The reducer takes the answer from the event, so success has nothing to do.
    void decidePersonAccess(sessionId, m.eventSeq, { decision }).catch(() => {
      if (live.current) setFailed(true);
    }).finally(() => {
      if (live.current) setBusy(null);
    });
  };
  return (
    <div className="person-message-access" role="group" aria-label={tr("timeline.personAccess.asks", { names })}>
      <span>{tr("timeline.personAccess.asks", { names })}</span>
      <button type="button" className="mention-access-action is-primary" disabled={busy !== null} onClick={() => answer("share")}>
        {tr("composer.people.access.share")}
      </button>
      <button type="button" className="mention-access-action" disabled={busy !== null} onClick={() => answer("decline")}>
        {tr("timeline.personAccess.notNow")}
      </button>
      {failed && <span className="person-message-access-error" role="alert">{tr("timeline.personAccess.failed")}</span>}
    </div>
  );
}

const firstNameOf = (person: SessionPerson): string => firstNamesList([person.name ?? person.userId], getLocale());

/** "Asked Max to archive this chat", or "Asked you…" to the person asked. */
const chatRequestSentence = (request: NonNullable<PersonMessageMsg["chatRequest"]>): string => {
  if (request.approver.userId === activeBrowserAccountId()) {
    return tr(request.action === "delete" ? "timeline.chatRequest.deleteYou" : "timeline.chatRequest.archiveYou");
  }
  return tr(request.action === "delete" ? "timeline.chatRequest.delete" : "timeline.chatRequest.archive", { name: firstNameOf(request.approver) });
};

/** A message that asks whoever manages the chat to archive or delete it.
 *  Everyone in the chat reads the request and its answer; only the person it
 *  went to answers, here or from the alert. A deleted chat leaves no answer. */
function PersonChatRequestNote({ m, request, bare }: {
  m: PersonMessageMsg;
  request: NonNullable<PersonMessageMsg["chatRequest"]>;
  /** The bubble already says what was asked. */
  bare: boolean;
}) {
  const sessionId = useTimelineSessionId();
  const [busy, setBusy] = useState<"archive" | "delete" | "decline" | null>(null);
  const [failed, setFailed] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  if (request.outcome) {
    return (
      <div className="person-message-access">
        <UiIcon icon={request.outcome === "archived" ? ArchiveIcon : CheckIcon} size="sm" />
        <span>{tr(request.outcome === "archived" ? "timeline.chatRequest.archived" : "timeline.chatRequest.kept")}</span>
      </div>
    );
  }
  const asked = request.approver.userId === activeBrowserAccountId();
  if (!asked) return bare ? null : <div className="person-message-access"><span>{chatRequestSentence(request)}</span></div>;
  const answer = async (decision: "archive" | "delete" | "decline") => {
    if (!sessionId || busy) return;
    if (decision === "delete") {
      const session = getState().sessions.find((row) => row.id === sessionId);
      if (!await confirmSessionDelete(session ?? { id: sessionId, title: "" })) return;
    }
    setBusy(decision);
    setFailed(false);
    // The reducer takes the answer from the event, so success has nothing to do.
    void decideChatRequest(sessionId, m.eventSeq, { decision }).catch(() => {
      if (live.current) setFailed(true);
    }).finally(() => {
      if (live.current) setBusy(null);
    });
  };
  const label = chatRequestSentence(request);
  return (
    <div className="person-message-access" role="group" aria-label={label}>
      {!bare && <span>{label}</span>}
      {request.action === "delete" && (
        <button type="button" className="mention-access-action is-primary" disabled={busy !== null} onClick={() => void answer("delete")}>
          {tr("common.delete")}
        </button>
      )}
      <button type="button" className={`mention-access-action${request.action === "archive" ? " is-primary" : ""}`} disabled={busy !== null} onClick={() => void answer("archive")}>
        {tr("common.archive")}
      </button>
      <button type="button" className="mention-access-action" disabled={busy !== null} onClick={() => void answer("decline")}>
        {tr("timeline.personAccess.notNow")}
      </button>
      {failed && <span className="person-message-access-error" role="alert">{tr("timeline.personAccess.failed")}</span>}
    </div>
  );
}

/** `conversation/session-started`: the conversation handed messages to a new
 *  agent session. One quiet link row; it opens that chat. */
function ConversationStartedView({ m }: { m: ConversationStartedMsg }) {
  const authorName = m.startedBy?.name?.trim() || tr("timeline.anotherPerson");
  const title = m.title.trim() || tr("timeline.untitledSession");
  return (
    <div className="msg conversation-started" data-msg-id={m.id} data-message-seq={m.eventSeq} role="article"
      aria-label={tr("timeline.sessionStartedBy", { name: authorName, title })}>
      <button
        type="button"
        className="conversation-started-card"
        onClick={() => { void openSession(m.sessionId, { back: true }).catch(() => { /* the row stays a readable card */ }); }}
      >
        <span className="conversation-started-icon" aria-hidden="true"><UiIcon icon={BotIcon} size="sm" /></span>
        <span className="conversation-started-copy">
          <span className="conversation-started-title" dir="auto">{title}</span>
          <span className="conversation-started-sub ui-meta">{tr("timeline.startedSession", { name: authorName })}</span>
        </span>
        <span className="conversation-started-open" aria-hidden="true"><UiIcon icon={ChevronRightIcon} size="sm" /></span>
      </button>
    </div>
  );
}

function PendingPrompt({ send }: { send: PendingSend }) {
  return (
    <div className="msg user msg-pending" data-pending-send={send.id} aria-busy="true">
      <div className="bubble" dir="auto">
        <UserPrompt text={send.text} id={send.id} />
      </div>
      {send.attachments.length > 0 && <AttachmentPills attachments={send.attachments} />}
      {/* The canonical metadata line has the same intrinsic height as this
          empty one, so echo handover adds no geometry under the bubble. */}
      <div className="msg-meta msg-meta-pending" aria-hidden="true" />
    </div>
  );
}

function MessageView({ m, announce, plan, regeneratePrompt, turn, terminal, progress, segmentStartedAt, live, entering, leaving = false, answerLeaving = false, onRevert, onFork, revert, fork, sessionId, resourceContext, canContinue = false, turnFiles, turnFrom, turnUntil }: {
  m: RenderMessage;
  /** A turn-incomplete or stopped-by-chat notice that is the chat's newest row of an idle turn. */
  canContinue?: boolean;
  announce?: Announce;
  plan?: NonNullable<RenderModel["tasks"]>;
  regeneratePrompt?: { eventSeq: number; text: string; attachments?: UserMsg["attachments"] };
  turn?: RenderModel["turn"];
  terminal?: boolean;
  progress?: boolean;
  segmentStartedAt?: number;
  live?: boolean;
  entering?: boolean;
  leaving?: boolean;
  /** A confirmed revert of this question's answer: only the answer exits. */
  answerLeaving?: boolean;
  onRevert?: (message: UserMsg | QuestionMsg) => void;
  onFork?: (message: UserMsg) => void;
  revert?: ActionAvailability;
  fork?: ActionAvailability;
  sessionId: string | null;
  resourceContext?: TimelineResourceContext;
  turnFiles?: readonly string[];
  turnFrom?: number;
  turnUntil?: number;
}) {
  if (m.kind === "person-message") return <PersonMessageView m={m} entering={entering} />;
  if (m.kind === "conversation-started") return <ConversationStartedView m={m} />;
  if (m.kind === "seed") {
    return <SessionSeedPreview role={m.role} text={m.text} id={m.id} eventSeq={m.eventSeq} resourceContext={resourceContext} />;
  }
  if (m.kind === "question") {
    if (m.status === "pending" && sessionId) {
      return <QuestionPrompt m={m} sessionId={sessionId} entering={entering} leaving={leaving} resourceContext={resourceContext} />;
    }
    return <QuestionRecord m={m} entering={entering} leaving={leaving} answerLeaving={answerLeaving} announce={announce} onRevert={onRevert} revert={revert} resourceContext={resourceContext} />;
  }
  if (m.kind === "user") {
    // In a shared session, name whoever else wrote a prompt; one's own stay unlabeled.
    // A judge's fixed message is always labeled: nobody typed it.
    const otherAuthor = m.author && m.author.userId !== activeBrowserAccountId() ? m.author : undefined;
    const otherName = otherAuthor ? otherAuthor.name ?? tr("timeline.anotherPerson") : undefined;
    const byJudge = m.author?.via === "judge" ? tr("timeline.sentByJudge") : undefined;
    const personLabel = byJudge ? (otherName ? `${otherName} · ${byJudge}` : byJudge) : otherName;
    // Attachments alone are the prompt: the cards stand without an empty bubble.
    const mediaOnly = m.text.trim() === "" && (m.attachments?.length ?? 0) > 0 && !m.uncertain && !(m.raw && m.raw !== m.text);
    return (
      <div className={`msg user${mediaOnly ? " is-media-only" : ""}${entering ? " timeline-row-enter" : ""}${leaving ? " rewind-leaving" : ""}`} data-msg-id={m.id} data-message-seq={m.eventSeq} data-via={m.author?.via} role="article" aria-label={`${otherName ? userArticleNameFrom(otherName, m.time) : userArticleName(m.time)}${byJudge ? `. ${byJudge}` : ""}`}>
        {personLabel && <div className="msg-person" dir="auto" aria-hidden="true">{personLabel}</div>}
        {!mediaOnly && <div className="bubble" dir="auto">
          <UserPrompt text={m.text} id={m.id} resourceContext={resourceContext} />
          {m.raw && m.raw !== m.text && (
            <div className="user-expanded-hint ui-meta">
              {tr("timeline.expandedFrom")}{" "}<code>{m.raw.split("\n")[0] ?? m.raw}</code>
            </div>
          )}
          {m.uncertain && (
            <div className="runtime-recovery-caption ui-meta">{tr("runtimeRecovery.uncertainTurn")}</div>
          )}
        </div>}
        {m.attachments && m.attachments.length > 0 && (
          <AttachmentPills attachments={m.attachments} />
        )}
        {announce && (
           <MessageQuickActions
             message={m}
             announce={announce}
             onRevert={onRevert}

            onFork={onFork}
            revert={revert}
            fork={fork}
          />
        )}
      </div>
    );
  }
  if (m.kind === "assistant") {
    return (
       <AssistantView
         m={m}
         announce={announce}
         plan={plan}

        regeneratePrompt={regeneratePrompt}
        turn={turn}
        terminal={terminal}
        progress={progress}
        segmentStartedAt={segmentStartedAt}
         live={live}
         entering={entering}
         leaving={leaving}
         resourceContext={resourceContext}
         {...(turnFiles ? { turnFiles } : {})}
         turnFrom={turnFrom}
         turnUntil={turnUntil}
      />
    );
  }
  // The conflict card itself is a package contribution to
  // `session.timeline.event`. The model keeps this row as a hidden prompt
  // boundary (grouping, regenerate, search and export), so render nothing.
  if (m.kind === "github-conflict") return null;
  if (m.kind === "notice" && (m.topic === "turn-incomplete" || m.topic === "turn-stopped-by-chat")) {
    return <TurnIncompleteNotice
      notice={m}
      entering={entering}
      leaving={leaving}
      onContinue={canContinue && sessionId ? () => { void continueIncompleteTurn(sendMessage, sessionId); } : undefined}
    />;
  }
  if (m.kind === "notice" && m.topic === "request-cancelled") {
    return <RequestCancelledNotice notice={m} entering={entering} leaving={leaving} />;
  }
  if (m.kind === "notice") return <IsolationNotice notice={m} entering={entering} leaving={leaving} />;
  if (m.kind === "task") return <TaskActivityRow activity={m} entering={entering} leaving={leaving} />;
  if (m.composerShell) return <ComposerShellRow message={m} entering={entering} leaving={leaving} />;
  return <ExecutionRow message={m} entering={entering} leaving={leaving} sessionId={sessionId} />;
}

// ---- memoized rows -----------------------------------------------------------
// reduceEvent mutates message objects IN PLACE, so identity checks cannot see
// changes: each row captures a scalar `rev` prop at render time (bumped by
// every in-place mutation, accumulated by mergeThinking for merged rows) and
// falls back to snapshot-field comparison for rows that merge re-creates.
// Net effect: a streamed chunk re-renders ONE row instead of the whole log.

function availabilityEqual(a?: ActionAvailability, b?: ActionAvailability): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.enabled && b.enabled) return true;
  if (!a.enabled && !b.enabled) return a.reason === b.reason;
  return false;
}

function sameMessage(a: RenderMessage, b: RenderMessage): boolean {
  if (a.kind !== b.kind || a.id !== b.id || a.eventSeq !== b.eventSeq || a.time !== b.time) return false;
  if (a.undone !== b.undone || a.rewindMarkerSeq !== b.rewindMarkerSeq) return false;
  if (a === b) return true; // same object → the rev prop covers mutations
  if (a.kind === "user" && b.kind === "user") {
    return a.text === b.text && a.raw === b.raw && a.attachments === b.attachments
      && a.uncertain === b.uncertain
      && a.author?.userId === b.author?.userId && a.author?.name === b.author?.name;
  }
  if (a.kind === "assistant" && b.kind === "assistant") {
    return a.text === b.text && a.reasoning === b.reasoning && a.finalized === b.finalized
      && a.completedAt === b.completedAt && a.tokens === b.tokens && a.cost === b.cost
      && a.model === b.model && a.agent === b.agent;
  }
  if (a.kind === "tool" && b.kind === "tool") {
    return a.status === b.status && a.output === b.output && a.error === b.error
      && a.title === b.title && a.metadata === b.metadata && a.input === b.input
      && a.finishTime === b.finishTime && a.changedFiles === b.changedFiles;
  }
  if (a.kind === "task" && b.kind === "task") {
    return a.action === b.action && a.text === b.text;
  }
  if (a.kind === "question" && b.kind === "question") {
    return a.status === b.status && a.answers === b.answers && a.answeredSeq === b.answeredSeq
      && a.answerRewindMarkerSeq === b.answerRewindMarkerSeq && a.answerReplaced === b.answerReplaced;
  }
  if (a.kind === "notice" && b.kind === "notice") {
    return a.topic === b.topic && a.branch === b.branch && a.commit === b.commit
      && a.incompleteKind === b.incompleteKind && a.autoContinued === b.autoContinued
      && a.fromProject === b.fromProject && a.toProject === b.toProject && a.person === b.person
      && a.bySessionId === b.bySessionId;
  }
  if (a.kind === "person-message" && b.kind === "person-message") {
    return a.text === b.text && a.carryToAgent === b.carryToAgent && a.replyToSeq === b.replyToSeq
      && a.pending === b.pending && a.eventSeq === b.eventSeq
      && a.accessRequest?.outcome === b.accessRequest?.outcome && !a.accessRequest === !b.accessRequest
      && a.chatRequest?.outcome === b.chatRequest?.outcome && !a.chatRequest === !b.chatRequest
      && a.delivered === b.delivered && a.continuation === b.continuation
      && a.continued === b.continued && a.timeBreak === b.timeBreak
      && a.author?.userId === b.author?.userId && a.author?.name === b.author?.name
      && a.mentions.length === b.mentions.length
      && a.mentions.every((mention, index) => mention.userId === b.mentions[index]?.userId
        && mention.name === b.mentions[index]?.name);
  }
  if (a.kind === "conversation-started" && b.kind === "conversation-started") {
    return a.sessionId === b.sessionId && a.title === b.title
      && a.startedBy?.userId === b.startedBy?.userId && a.startedBy?.name === b.startedBy?.name;
  }
  return true; // github-conflict: immutable after creation
}

const MessageRow = memo(function MessageRow(props: Parameters<typeof MessageView>[0] & { rev: number }) {
  const { rev: _rev, ...rest } = props;
  return <MessageView {...rest} />;
}, (prev, next) =>
  prev.rev === next.rev
  && sameMessage(prev.m, next.m)
  && prev.plan === next.plan
  // model.turn mutates in place: any row holding it must always re-render
  && prev.turn === undefined && next.turn === undefined
  && prev.terminal === next.terminal
  && prev.progress === next.progress
  && prev.live === next.live
  && prev.entering === next.entering
  && prev.leaving === next.leaving
  && prev.answerLeaving === next.answerLeaving
  && prev.segmentStartedAt === next.segmentStartedAt
  && prev.regeneratePrompt === next.regeneratePrompt
  && prev.announce === next.announce
  && prev.onRevert === next.onRevert
  && prev.onFork === next.onFork
  && prev.sessionId === next.sessionId
  && prev.canContinue === next.canContinue
  && prev.resourceContext?.projectId === next.resourceContext?.projectId
  && prev.resourceContext?.sessionId === next.resourceContext?.sessionId
  && prev.turnFiles === next.turnFiles
  && prev.turnFrom === next.turnFrom
  && prev.turnUntil === next.turnUntil
  && availabilityEqual(prev.revert, next.revert)
  && availabilityEqual(prev.fork, next.fork));

/** Sum of item revs + count: strictly grows on any member mutation/addition. */
function activityRev(g: ActivityGroup): number {
  let rev = g.items.length;
  for (const item of g.items) rev += item.rev ?? 0;
  return rev;
}

function sameActivity(a: ActivityGroup, b: ActivityGroup): boolean {
  if (a.id !== b.id || a.ms !== b.ms || a.settled !== b.settled || a.items.length !== b.items.length) return false;
  for (let i = 0; i < a.items.length; i += 1) {
    if (!sameMessage(a.items[i]!, b.items[i]!)) return false;
  }
  return true;
}

const ActivityRow = memo(function ActivityRow({
  g,
  subagents,
  state,
  entering,
  leaving,
  livePresentation,
  ticking,
  sessionId,
  resourceContext,
}: {
  rev: number;
  g: ActivityGroup;
  subagents: SubagentState | null;
  state?: RunSummaryState;
  entering?: boolean;
  leaving?: boolean;
  livePresentation?: boolean;
  ticking?: boolean;
  sessionId: string | null;
  resourceContext?: TimelineResourceContext;
}) {
  return <ActivityGroupView g={g} subagents={subagents} state={state} entering={entering} leaving={leaving} livePresentation={livePresentation} ticking={ticking} sessionId={sessionId} resourceContext={resourceContext} />;
}, (prev, next) => prev.rev === next.rev && sameActivity(prev.g, next.g)
  && prev.subagents === next.subagents && prev.state === next.state
  && prev.entering === next.entering && prev.livePresentation === next.livePresentation
  && prev.ticking === next.ticking
  && prev.leaving === next.leaving
  && prev.sessionId === next.sessionId
  && prev.resourceContext?.projectId === next.resourceContext?.projectId
  && prev.resourceContext?.sessionId === next.resourceContext?.sessionId);

// Edge prompt rail:
// a thin vertical tape of ticks in a 32.2px gutter hugging the chosen (right by
// default, or left) edge of the chat viewport, vertically centered. Shell
// chrome drawn over that edge pushes it inward (see promptRailInset). It is a SIBLING of the .timeline scroller
// (absolute within .timeline-viewport), so it never scrolls away and never
// competes with right-aligned user bubbles. Each tick is one real user prompt
// from this session; the active turn is tracked against the timeline scroll
// position, ticks swell in a proximity wave under the cursor, and hover/focus
// reveals a recent-turns panel. Click jumps like the bookmark does (jump()).
// Presentation-only — no SessionEvent.
export function PromptNavigator({ prompts, side, onJump, containerRef, canLoadOlder, olderBusy, onLoadOlder }: {
  prompts: Array<{ id: string; preview: string; text: string }>;
  side: PromptRailSide;
  onJump: (id: string) => void;
  containerRef: RefObject<HTMLDivElement | null>;
  canLoadOlder: boolean;
  olderBusy: boolean;
  onLoadOlder: () => void;
}) {
  const [active, setActive] = useState(-1);
  const [hovered, setHovered] = useState(-1);
  const [open, setOpen] = useState(false);
  const [panelStart, setPanelStart] = useState(0);
  const [inset, setInset] = useState<number | null>(null);
  const navRef = useRef<HTMLElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The pointer is over the rail or its panel. A focused arrow that loses
  // focus without moving it anywhere (a click on it, its own removal once
  // every prompt is shown) must not close the panel under the pointer.
  const pointerInside = useRef(false);
  // First prompt of the panel page whose ↑ asked for older history; once that
  // history lands the panel shows the page just above it.
  const olderAnchor = useRef<string | null>(null);

  // Hug the visible edge of the chat. The launcher strip, a slide-over pane or
  // a collapsed navigator may be drawn over the viewport at different widths
  // (full-height strip, floating cluster, pinned pane beside the chat), and
  // the navigator collapses/expands, so the inset is measured, never a
  // constant. Every one of those changes resizes the viewport or the chrome.
  // A classic scrollbar is drawn on the scroller's inline-end edge, where the
  // rail would otherwise sit on top of it, so the measured thickness of a
  // visible scrollbar is added for a rail on that same edge only.
  useLayoutEffect(() => {
    const nav = navRef.current;
    const viewport = nav?.parentElement;
    if (!nav || !viewport) return;
    const scroller = containerRef.current;
    const shell = nav.closest(".app-shell") ?? nav.ownerDocument;
    const obstacles = Array.from(shell.querySelectorAll<HTMLElement>(".railbar, .sidebar"))
      .filter((element) => !element.contains(nav));
    const measure = () => {
      const view = nav.ownerDocument.defaultView;
      const style = scroller && view ? view.getComputedStyle(scroller) : null;
      const viewportBox = viewport.getBoundingClientRect();
      const boxes: RailBox[] = obstacles.map((element) => element.getBoundingClientRect());
      const scrollbar = scroller && style
        ? scrollbarRailBox(
          viewportBox,
          scrollbarThickness(
            scroller.offsetWidth,
            scroller.clientWidth,
            Number.parseFloat(style.borderLeftWidth),
            Number.parseFloat(style.borderRightWidth),
          ),
          style.direction,
          side,
          Number.parseFloat(style.borderLeftWidth),
          Number.parseFloat(style.borderRightWidth),
        )
        : null;
      if (scrollbar) boxes.push(scrollbar);
      setInset(promptRailInset(viewportBox, boxes, side));
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(viewport);
    if (scroller) observer?.observe(scroller);
    for (const element of obstacles) observer?.observe(element);
    const view = nav.ownerDocument.defaultView;
    view?.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      view?.removeEventListener("resize", measure);
    };
  }, [side, containerRef]);

  // Scroll-spy: the active turn is the last prompt at/above the viewport
  // midline; at the very bottom the newest rendered prompt always wins (its
  // top may never cross the midline). rAF-throttled; rows hidden by timeline windowing
  // windowing count as "above" (see activePromptIndex).
  useEffect(() => {
    const el = containerRef.current;
    if (el === null) return;
    let raf = 0;
    const promptIds = prompts.map((p) => p.id);
    const measure = () => {
      raf = 0;
      const box = el.getBoundingClientRect();
      const line = box.top + el.clientHeight * 0.5;
      const tops = promptRowTops(el, promptIds);
      let index = activePromptIndex(tops, line);
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 8) {
        for (let i = tops.length - 1; i >= 0; i--) {
          if (tops[i] !== null) { index = i; break; }
        }
      }
      setActive(index);
      // One scroll write, then the prompts glide there: read again until they
      // stand in place.
      if (timelineLiftRunning(el, ".msg.user")) onScroll();
    };
    const onScroll = () => { if (raf === 0) raf = requestAnimationFrame(measure); };
    el.addEventListener("scroll", onScroll, { passive: true });
    measure();
    // Timeline restores the tail in its own effect. Measure once more after
    // that first layout so a long chat gets its initial tick window immediately
    // instead of waiting for the reader to scroll.
    const initialMeasure = requestAnimationFrame(measure);
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (raf !== 0) cancelAnimationFrame(raf);
      cancelAnimationFrame(initialMeasure);
    };
  }, [prompts, containerRef]);
  useEffect(() => () => { if (closeTimer.current !== null) clearTimeout(closeTimer.current); }, []);

  // Older history requested from the panel: once it lands, page up to the
  // prompts it brought. A page holding no prompt (a long tool run) loads the
  // next one, until a prompt arrives or the chat's start is reached.
  useEffect(() => {
    const anchor = olderAnchor.current;
    if (anchor === null || olderBusy) return;
    const at = prompts.findIndex((p) => p.id === anchor);
    if (at > 0) {
      olderAnchor.current = null;
      setPanelStart(Math.max(0, at - RAIL_PANEL_ROWS));
      return;
    }
    if (at === 0 && canLoadOlder) { onLoadOlder(); return; }
    olderAnchor.current = null;
  }, [prompts, olderBusy, canLoadOlder]);

  const reveal = () => {
    if (closeTimer.current !== null) { clearTimeout(closeTimer.current); closeTimer.current = null; }
    // An open panel keeps the page the reader paged to.
    if (!open) setPanelStart(Math.max(0, prompts.length - RAIL_PANEL_ROWS));
    setOpen(true);
  };
  // 160ms leave grace so the pointer can cross the gap into the panel.
  const scheduleClose = () => {
    if (closeTimer.current !== null) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null; olderAnchor.current = null; setOpen(false); setHovered(-1);
    }, 160);
  };

  // Hovering a text row can target a prompt outside the current 30-tick
  // window; center the tape on that same prompt so the two representations
  // always have a visible counterpart.
  const { start, end } = railWindow(prompts.length, hovered >= 0 ? hovered : active);
  const visible = prompts.slice(start, end);
  const hasEarlier = canLoadOlder || start > 0;
  const hasLater = end < prompts.length;
  const earlierPrompt = start > 0 ? prompts[start - 1] : prompts[0];
  const laterPrompt = end < prompts.length ? prompts[end] : undefined;
  const maxPanelStart = Math.max(0, prompts.length - RAIL_PANEL_ROWS);
  const currentPanelStart = Math.min(panelStart, maxPanelStart);
  const panelPrompts = prompts.slice(currentPanelStart, currentPanelStart + RAIL_PANEL_ROWS);
  const jumpTo = (id: string) => { olderAnchor.current = null; onJump(id); setOpen(false); setHovered(-1); };
  const showEarlier = () => {
    if (start > 0 && earlierPrompt) { jumpTo(earlierPrompt.id); return; }
    if (canLoadOlder && !olderBusy) onLoadOlder();
  };
  const panelEarlier = () => {
    if (currentPanelStart > 0) { setPanelStart(Math.max(0, currentPanelStart - RAIL_PANEL_ROWS)); return; }
    if (!canLoadOlder || olderBusy) return;
    olderAnchor.current = prompts[0]?.id ?? null;
    onLoadOlder();
  };
  const showLater = () => {
    if (laterPrompt) jumpTo(laterPrompt.id);
  };

  return (
    <nav
      ref={navRef}
      className="prompt-nav"
      data-side={side}
      style={inset === null ? undefined : { "--prompt-nav-inset": `${inset}px` } as CSSProperties}
      aria-label={PROMPT_NAV_NAME}
      onMouseEnter={() => { pointerInside.current = true; reveal(); }}
      onMouseLeave={() => { pointerInside.current = false; scheduleClose(); }}
      onFocus={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) reveal(); }}
      onBlur={(e) => {
        if (pointerInside.current || e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        scheduleClose();
      }}
    >
      {hasEarlier && (
        <button
          type="button"
          className="prompt-nav-page prompt-nav-edge"
          aria-label={start > 0 ? tr("timeline.showEarlierMessages") : tr("timeline.loadEarlierHistory")}
          title={start > 0 ? tr("timeline.showEarlierMessages") : tr("timeline.loadEarlierHistory")}
          aria-disabled={olderBusy || undefined}
          onClick={showEarlier}
        >↑</button>
      )}
      <div
        className="prompt-nav-tape"
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const local = cursorTickIndex(e.clientY - box.top, visible.length);
          setHovered(local >= 0 ? start + local : -1);
        }}
        onMouseLeave={() => setHovered(-1)}
        data-clip-above={start > 0 || undefined}
        data-clip-below={end < prompts.length || undefined}
      >
        {visible.map((p, i) => {
          const index = start + i;
          return (
            <button
              key={p.id}
              type="button"
              className={index === hovered ? "prompt-nav-tick hovered" : "prompt-nav-tick"}
              aria-label={promptJumpName(index, prompts.length, p.text)}
              aria-current={index === active ? "true" : undefined}
              onMouseEnter={() => setHovered(index)}
              onFocus={() => setHovered(index)}
              onBlur={() => setHovered(-1)}
              onClick={() => jumpTo(p.id)}
            >
              <span
                className="prompt-nav-tick-bar"
                aria-hidden="true"
                style={{ width: `${tickWidth(index, active, hovered)}px` }}
              />
            </button>
          );
        })}
      </div>
      {hasLater && (
        <button
          type="button"
          className="prompt-nav-page prompt-nav-edge"
          aria-label={tr("timeline.showLaterMessages")}
          title={tr("timeline.showLaterMessages")}
          onClick={showLater}
        >↓</button>
      )}
      {open && panelPrompts.length > 0 && (
        <div className="prompt-nav-panel">
          {(currentPanelStart > 0 || canLoadOlder) && (
            <button
              type="button"
              className="prompt-nav-page"
              aria-label={currentPanelStart === 0 && canLoadOlder ? tr("timeline.loadEarlierHistory") : tr("timeline.showEarlierMessages")}
              title={currentPanelStart === 0 && canLoadOlder ? tr("timeline.loadEarlierHistory") : tr("timeline.showEarlierMessages")}
              aria-disabled={(currentPanelStart === 0 && olderBusy) || undefined}
              onClick={panelEarlier}
            >↑</button>
          )}
          {panelPrompts.map((p, i) => {
            const index = currentPanelStart + i;
            return (
              <button
                key={p.id}
                type="button"
                className={index === active
                  ? (index === hovered ? "prompt-nav-row current hovered" : "prompt-nav-row current")
                  : (index === hovered ? "prompt-nav-row hovered" : "prompt-nav-row")}
                aria-current={index === active ? "true" : undefined}
                onMouseEnter={() => setHovered(index)}
                onMouseLeave={() => setHovered(-1)}
                onFocus={() => setHovered(index)}
                onBlur={() => setHovered(-1)}
                onClick={() => jumpTo(p.id)}
              >
                <span className="prompt-nav-row-text" dir="auto">{promptRowLabel(p.preview) || tr("messageActions.emptyPrompt")}</span>
              </button>
            );
          })}
          {currentPanelStart < maxPanelStart && (
            <button
              type="button"
              className="prompt-nav-page"
              aria-label={tr("timeline.showLaterMessages")}
              title={tr("timeline.showLaterMessages")}
              onClick={() => setPanelStart(Math.min(maxPanelStart, currentPanelStart + RAIL_PANEL_ROWS))}
            >↓</button>
          )}
        </div>
      )}
    </nav>
  );
}

/** Live seconds remaining until `target` (ms epoch); ticks once a second and
 *  stops at zero. */
function useRemainingSeconds(target: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (target <= Date.now()) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [target]);
  return Math.max(0, Math.ceil((target - now) / 1000));
}

function formatWait(totalSeconds: number): string {
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Provider capacity stop: countdown to the server's auto-resume, with
 *  cancel-wait and a full harness-qualified model recovery picker. Replaces
 *  the generic "Last turn failed" line while `turn.limit` is set.
 *  A refused model has no wait to run out: the same surface keeps the picker
 *  and drops the countdown, so recovery is one explicit user choice. */
/** A person paused this chat mid-turn (projection.paused): one quiet status
 *  line at the end of the conversation, the paused mark, then Continue (the
 *  work picks up on the same history) and Stop (it ends). Writing to the chat
 *  continues it too. */
function PausedNotice({ sessionId }: { sessionId: string }) {
  const [busy, setBusy] = useState<null | "continue" | "stop">(null);
  const run = (kind: "continue" | "stop", op: () => Promise<unknown>) => {
    setBusy(kind);
    void op().finally(() => setBusy(null));
  };
  return (
    <div className="turn-paused" role="status">
      <span className="turn-paused-mark"><PausedMark /></span>
      <span className="turn-paused-title">{tr("timeline.paused.heading")}</span>
      <span className="turn-paused-actions">
        <Button
          size="sm"
          variant="quiet"
          iconStart={PlayIcon}
          className="turn-paused-continue"
          busy={busy === "continue"}
          disabled={busy !== null}
          onClick={() => run("continue", () => continuePausedSession(sessionId, "timeline"))}
        >{tr("subagentdock.continue")}</Button>
        <IconButton
          icon={StopIcon}
          size="md"
          className="turn-paused-stop"
          label={tr("common.stop")}
          busy={busy === "stop"}
          disabled={busy !== null}
          onClick={() => run("stop", () => api.abort(sessionId, "timeline").catch((error: unknown) =>
            setUiError(friendlyError(tr("common.stop"), error))))}
        />
      </span>
    </div>
  );
}

function RateLimitNotice({ sessionId, limit, turnError }: { sessionId: string; limit: TurnLimitState; turnError?: string }) {
  const session = useStore((s) => s.sessions.find((candidate) => candidate.id === sessionId) ?? null);
  const models = useStore((s) => s.models);
  const agents = useStore((s) => s.agents);
  const spaceId = useSpaces().activeSpaceId ?? undefined;
  const storedHarness = session?.harness;
  const storedHarnessKey = storedHarness?.mode === "pinned"
    ? `pinned:${storedHarness.harnessId}`
    : "auto";
  const [harnessSelection, setHarnessSelection] = useState<HarnessSelection>(
    () => storedHarness ?? { mode: "auto" },
  );
  // A newly selected session gets its canonical route, while a local tab
  // choice remains stable through countdown/projection refreshes.
  useEffect(() => {
    setHarnessSelection(storedHarness ?? { mode: "auto" });
  }, [sessionId, storedHarnessKey]);
  const currentHarnessId = session?.resolvedHarnessId;
  const selectedHarnessId = session?.harnessTransition?.targetHarnessId
    ?? (harnessSelection.mode === "pinned" ? harnessSelection.harnessId : currentHarnessId);
  const routeCatalog = useRuntimeCatalog(session, models, agents, {
    spaceId,
    projectId: session?.projectId,
    harnessId: selectedHarnessId,
  });
  const catalogHarnessId = routeCatalog.harnessId ?? selectedHarnessId;
  const selectedModel = selectedHarnessId === currentHarnessId && session?.model
    ? { ...session.model, ...(currentHarnessId ? { harnessId: currentHarnessId } : {}) }
    : undefined;
  // Another harness's tab opens on the model last chosen there, as in the
  // composer. Only a highlight: nothing resumes until a row is picked.
  const { hiddenProviders, hiddenModels, shownModels } = useModelPrefs();
  const lastHarnessModels = useLastHarnessModels();
  const otherHarness = selectedHarnessId !== currentHarnessId;
  const rememberedModel = otherHarness && catalogHarnessId ? lastHarnessModels[catalogHarnessId] : undefined;
  const lastChosenModel = useMemo(() => lastChosenHarnessModel(
    routeCatalog.models,
    hiddenModelMatcher({ hiddenProviders, hiddenModels, shownModels }),
    catalogHarnessId,
    rememberedModel,
  ), [routeCatalog.models, hiddenProviders, hiddenModels, shownModels, catalogHarnessId, rememberedModel]);
  const recommendedModel = lastChosenModel && catalogHarnessId
    ? { providerID: lastChosenModel.providerID, modelID: lastChosenModel.modelID, harnessId: catalogHarnessId }
    : undefined;
  const unavailable = limit.code === "model-unavailable";
  const quotaExhausted = limit.code === "quota-exhausted";
  const hasAutoResume = !unavailable && !quotaExhausted && (limit.resumeAt ?? 0) > 0;
  // A refused request is auto-retried by the server a bounded number of times:
  // the surface names the retry and shows how much of that budget is spent,
  // instead of a provider limit the person would have to wait out.
  const refusedRequest = limit.scope === "request" && !unavailable;
  const progress = refusedRequest && limit.maxAttempts
    ? Math.min(100, Math.round((limit.attempt / limit.maxAttempts) * 100))
    : 0;
  const remaining = useRemainingSeconds(limit.resumeAt ?? 0);
  const [busy, setBusy] = useState<null | "resume" | "cancel" | "switch">(null);
  // "Compact before proceeding" lives on the server's resume plan, so the
  // auto-resume honours it even with no client open. The local value only
  // bridges the round trip until the projection echoes it back.
  // Every runtime can compact: natively, or through Polyth's own compaction.
  const canCompact = useStore((s) => s.runtimeFeatures[sessionId] !== undefined);
  const storedCompactFirst = session?.resume?.compactFirst === true;
  const [compactFirst, setCompactFirst] = useState(storedCompactFirst);
  const compactHintId = useId();
  useEffect(() => setCompactFirst(storedCompactFirst), [sessionId, storedCompactFirst]);
  const toggleCompactFirst = (next: boolean) => {
    setCompactFirst(next);
    void setResumeCompact(sessionId, next);
  };

  const providerLabel = limit.provider
    ? limit.provider.charAt(0).toUpperCase() + limit.provider.slice(1)
    : undefined;
  const scopeLabel =
    limit.scope === "quota"
      ? tr("timeline.rateLimit.scopeQuota")
      : limit.scope === "overloaded"
        ? tr("timeline.rateLimit.scopeOverloaded")
        : tr("timeline.rateLimit.scopeRate");
  // A refused request names what the provider said in place of "retrying" —
  // the countdown below already says a retry is coming. The error takes the
  // first meta line under the title, so the template splits around it and
  // the title drops the separator that would otherwise dangle at its end.
  const refusalDetail = refusedRequest && turnError ? shortMessage(turnError) : "";
  const refusal = (() => {
    if (!refusalDetail) return null;
    const slot = "\u0000";
    const [before = "", after = ""] = tr(
      providerLabel ? "timeline.rateLimit.headingRequestErrorProvider" : "timeline.rateLimit.headingRequestError",
      { provider: providerLabel, error: slot },
    ).split(slot);
    return { title: before.replace(/[\s:：—–-]+$/u, ""), error: `${refusalDetail}${after}` };
  })();
  const heading: string = unavailable
    ? tr("timeline.modelUnavailable.heading", {
        model: session?.model?.modelID ?? tr("timeline.modelUnavailable.thisModel"),
      })
    : refusedRequest
      ? refusal
        ? refusal.title
        : providerLabel
          ? tr("timeline.rateLimit.headingRequestProvider", { provider: providerLabel })
          : tr("timeline.rateLimit.headingRequest")
      : providerLabel
        ? tr("timeline.rateLimit.headingProvider", { provider: providerLabel, scope: scopeLabel })
        : tr("timeline.rateLimit.heading", { scope: scopeLabel });

  const run = (kind: "resume" | "cancel", op: Promise<unknown>) => {
    setBusy(kind);
    void op.finally(() => setBusy(null));
  };
  const pickModel = (model?: { providerID: string; modelID: string; variant?: string; harnessId?: string }) => {
    if (!model || busy) return;
    const options = resumeOptionsForModel({
      currentHarnessId,
      selectedHarnessId: catalogHarnessId,
      model,
    });
    // ModelPicker closes/fences on a harness change; this final guard keeps a
    // late selection from its previously visible catalog out of the new route.
    if (!options) return;
    if (catalogHarnessId) {
      const descriptor = routeCatalog.models.find((candidate) => candidate.providerID === model.providerID
        && candidate.modelID === model.modelID);
      rememberHarnessModel(catalogHarnessId, {
        providerID: model.providerID,
        modelID: model.modelID,
        ...(descriptor?.name ? { name: descriptor.name } : {}),
      });
    }
    setBusy("switch");
    void resumeNow(sessionId, options)
      .finally(() => setBusy(null));
  };

  const status = (unavailable
    ? tr("timeline.modelUnavailable.body")
    : quotaExhausted
      ? (turnError ? shortMessage(turnError) : tr("timeline.rateLimit.scopeQuota"))
      : remaining > 0
        ? tr("timeline.rateLimit.resumesIn", { time: formatWait(remaining) })
        : tr("timeline.rateLimit.resuming"))
    + (hasAutoResume && limit.maxAttempts !== undefined
      ? ` · ${tr("timeline.rateLimit.attemptOf", { n: String(limit.attempt), m: String(limit.maxAttempts) })}`
      : hasAutoResume && limit.attempt > 1
        ? ` · ${tr("timeline.rateLimit.attempt", { n: String(limit.attempt) })}`
        : "");

  // A dock card like the isolation card it stacks with: one anatomy, so every
  // theme, look and glass setting dresses both alike.
  return (
    <DockCard
      tone="warning"
      className={refusedRequest ? "turn-rate-limit turn-rate-limit--retry" : "turn-rate-limit"}
      role="status"
      aria-live="polite"
      glyph={<UiIcon icon={WarningIcon} size="sm" />}
      title={heading}
      titleKey={heading}
      meta={
        <>
          {refusal && <span className="turn-rate-limit-error">{refusal.error}</span>}
          <span>{status}</span>
          {progress > 0 && (
            <span className="turn-rate-limit-progress" aria-hidden="true">
              <span className="turn-rate-limit-progress-fill" style={{ inlineSize: `${progress}%` }} />
            </span>
          )}
        </>
      }
      actions={
        <>
          {hasAutoResume && (
            <Button
              size="sm"
              busy={busy === "cancel"}
              disabled={busy !== null}
              onClick={() => run("cancel", cancelResume(sessionId))}
            >{tr("timeline.rateLimit.cancelWait")}</Button>
          )}
          <ModelPicker
            models={routeCatalog.models}
            harnessId={catalogHarnessId}
            value={selectedModel}
            recommended={recommendedModel}
            header={
              <SlotHost
                slot="modelPicker.header"
                context={{
                  spaceId,
                  sessionId,
                  projectId: session?.projectId,
                  sessionStatus: session?.status,
                  harnessSelection,
                  resolvedHarnessId: selectedHarnessId,
                  pendingHarnessSelection: harnessSelection,
                  onSelectHarness: setHarnessSelection,
                }}
              />
            }
            direction="up"
            onPick={pickModel}
            triggerStyle="button"
          />
          {hasAutoResume && (
            <Button
              size="sm"
              className="ui-dock-card-lead"
              busy={busy === "resume"}
              disabled={busy !== null}
              onClick={() => run("resume", resumeNow(sessionId))}
            >{tr("timeline.rateLimit.resumeNow")}</Button>
          )}
        </>
      }
    >
      {hasAutoResume && canCompact && (
        // A mode for the coming resume, not a command: a row of the card,
        // and the whole row is the switch target. The hint stays reachable
        // as its description.
        <Tooltip content={tr("timeline.rateLimit.compactFirstHint")} side="up">
          <button
            type="button"
            className="ui-dock-card-row ui-dock-card-well"
            role="switch"
            aria-checked={compactFirst}
            aria-describedby={compactHintId}
            disabled={busy !== null}
            onClick={() => toggleCompactFirst(!compactFirst)}
          >
            <span className="ui-dock-card-row-label">{tr("timeline.rateLimit.compactFirst")}</span>
            <span className="ui-dock-card-row-end">
              <span className="switch" data-checked={compactFirst} aria-hidden="true">
                <span className="switch-track"><i /></span>
              </span>
            </span>
            <span id={compactHintId} className="sr-only">{tr("timeline.rateLimit.compactFirstHint")}</span>
          </button>
        </Tooltip>
      )}
    </DockCard>
  );
}

// Footer under the last message once the turn ended: exactly one terminal
// turn's own start/stop and usage — see turnFooterLine().

/** The next transcript row after `index` is an activity block (timeline
 *  event slots render no row of their own). */
function nextRowIsActivity(entries: ReadonlyArray<{ kind: string; row?: { kind: string } }>, index: number): boolean {
  for (let next = index + 1; next < entries.length; next += 1) {
    const entry = entries[next]!;
    if (entry.kind === "timeline-event") continue;
    return entry.row?.kind === "activity";
  }
  return false;
}

/** A finalized assistant row with only whitespace (no text, no reasoning) is
 *  an invisible no-op — the model emitted blank lines between blocks. It stays
 *  in the log but is dropped from the timeline so it can't open a second gap
 *  between real rows (the 1px ghost bubble sandwiching two timeline gaps).
 *  Also covers a provider limit line: the rate-limit notice replaces it. */
function blankAssistant(m: RenderMessage): boolean {
  return m.kind === "assistant" && m.finalized
    && (m.providerNotice === true || (m.text.trim() === "" && m.reasoning.trim() === ""));
}

/** An open question is answered in place; a rewound branch never offers one. */
function openQuestion(m: RenderMessage): boolean {
  return m.kind === "question" && m.status === "pending";
}

/** `[first hidden row, marker)` for every tail a rewind hid (the active one
 *  and the ones a replacement discarded). Package timeline facts inside a
 *  range belong to that hidden branch, not to the visible conversation. */
function rewoundRanges(messages: readonly RenderMessage[]): Array<[number, number]> {
  const ranges = new Map<number, [number, number]>();
  for (const message of messages) {
    if (!message.undone || message.rewindMarkerSeq === undefined) continue;
    const range = ranges.get(message.rewindMarkerSeq);
    if (!range) ranges.set(message.rewindMarkerSeq, [message.eventSeq, message.rewindMarkerSeq]);
    else if (message.eventSeq < range[0]) range[0] = message.eventSeq;
  }
  return [...ranges.values()];
}

export function timelineAfterSlotContext(input: {
  sessionId: string | null;
  projectId: string | null;
  messageCount: number;
  promptCount: number;
  turnStatus: string | null;
  /** When the person last wrote, on the server's clock; 0 before they have. */
  latestPromptAt?: number;
  /** A chat only its owner reads, in a project someone else really works in. */
  privateAmongOthers?: boolean;
  permissions: ReadonlyArray<{ status: string }>;
  secrets: ReadonlyArray<{ status: string }>;
}): {
  sessionId: string | null;
  projectId: string | null;
  messageCount: number;
  promptCount: number;
  turnStatus: string | null;
  latestPromptAt: number;
  privateAmongOthers: boolean;
  permissions: Array<{ status: string }>;
  secrets: Array<{ status: string }>;
} {
  return {
    sessionId: input.sessionId,
    projectId: input.projectId,
    messageCount: input.messageCount,
    promptCount: input.promptCount,
    turnStatus: input.turnStatus,
    latestPromptAt: input.latestPromptAt ?? 0,
    privateAmongOthers: input.privateAmongOthers === true,
    permissions: input.permissions.filter((permission) => permission.status === "pending"),
    secrets: input.secrets.filter((secret) => secret.status === "pending"),
  };
}

export default function Timeline({
  model,
  latestRevealTarget,
}: {
  model: RenderModel;
  /** An optional dock anchor places the latest-reveal control above the composer. */
  latestRevealTarget?: HTMLElement | null;
}) {
  const spaceId = useSpaces().activeSpaceId ?? undefined;
  const ref = useRef<HTMLDivElement>(null);
  useTimelineStripLane(ref);
  // Whether the view follows the tail. Reader intent, not proximity: one slow
  // wheel tick up leaves the tail even while it is only a pixel away.
  const following = useRef(true);
  const prefs = useUiSettings();
  const sessionId = useTimelineSessionId();
  // A split view's companion pane: a view of a background chat whose controls
  // wait for the pane to be focused, so it publishes nothing shell-wide.
  const companion = useTimelineCompanion();
  const session = useStore((s) => s.sessions.find((candidate) => candidate.id === sessionId) ?? null);
  const conversation = session?.purpose === "conversation";
  const canStartConversationSession = !companion && conversation && !!session && canCollaborateSession(session);
  const selectionState = useConversationSelection(canStartConversationSession ? sessionId : null);
  const selectionMode = selectionState.sessionId !== null;
  const selectedSeqs = selectionState.seqs;
  // A package's prefilled start, over this conversation.
  const startRequest = useConversationStartRequest(canStartConversationSession ? sessionId : null);
  // Leaving the conversation (or losing the right to start) ends the choice.
  useEffect(() => {
    if (companion) return;
    return () => {
      endConversationSelection();
      clearConversationStartRequest();
    };
  }, [companion, sessionId, canStartConversationSession]);
  useEffect(() => {
    if (!selectionMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || conversationSelection().dialogOpen) return;
      event.preventDefault();
      endConversationSelection();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectionMode]);
  const personSelection = useMemo(() => ({
    active: selectionMode,
    selectable: canStartConversationSession,
    selected: new Set(selectedSeqs),
    toggle: toggleConversationMessage,
    enter: (seq: number) => { if (sessionId) beginConversationSelection(sessionId, seq); },
  }), [selectionMode, canStartConversationSession, selectedSeqs, sessionId]);
  // Rows grow in place, so the length stands in for the log's identity.
  const messageCount = model.messages.length;
  const hasPersonMessages = useMemo(
    () => model.messages.some((message) => message.kind === "person-message"),
    [model.messages, messageCount],
  );
  // Everyone who can open the chat, so colours are the same for every reader
  // and do not shift as older messages load.
  const chatPeople = useSessionPeople(hasPersonMessages && sessionId ? sessionId : null);
  const personTones = useMemo(() => {
    if (!hasPersonMessages) return null;
    const ids: string[] = [activeBrowserAccountId(), ...chatPeople.map((person) => person.userId)];
    for (const message of model.messages) {
      if (message.kind !== "person-message") continue;
      if (message.author?.userId) ids.push(message.author.userId);
      for (const mention of message.mentions) ids.push(mention.userId);
    }
    return assignPersonTones(ids);
  }, [hasPersonMessages, chatPeople, model.messages, messageCount]);
  const personNames = useMemo(() => {
    if (!conversation) return true;
    // A group names its voices from the first message on.
    if (chatPeople.length >= 2) return true;
    const self = activeBrowserAccountId();
    let other: string | null = null;
    for (const message of model.messages) {
      if (message.kind !== "person-message") continue;
      const author = message.author?.userId ?? "";
      if (author === self) continue;
      if (other === null) other = author;
      else if (other !== author) return true;
    }
    return false;
  }, [conversation, chatPeople, model.messages, messageCount]);
  const projectId = session?.projectId ?? null;
  const project = useStore((s) => projectId ? s.projectRegistry.projects.find((row) => row.id === projectId) : undefined);
  const fileRoots = useMemo(() => workspaceFileRoots(project, session ?? undefined), [project, session]);
  const resourceContext = projectId ? { projectId, sessionId } : undefined;
  const sessionEvents = useStore((s) => sessionId
    ? s.events[sessionId] ?? EMPTY_SESSION_EVENTS
    : EMPTY_SESSION_EVENTS);
  const latestUserMessage = [...model.messages].reverse()
    .find((message) => message.kind === "user" && !message.undone);
  const pendingSends = usePendingSends(sessionId);
  const pendingPeople = usePendingPersonMessages(sessionId);
  const pendingPersonRowIds = useRef(new Map<string, string>());
  const newestPendingPersonId = pendingPeople[pendingPeople.length - 1]?.id ?? null;
  const observedPendingPerson = useRef<string | null>(null);
  // The message an unsent chat starts from stands at its top already, and its
  // first prompt's echo keeps it there until the chat's own `session/seed`
  // lands (that event comes before the prompt's).
  const newChatSeed = useStore((s) => sessionId === null && s.activeSessionId === null
    && s.newSessionIntent?.projectId === workspaceProjectId(s)
    ? s.newSessionIntent.seedMessage ?? null : null);
  const seedCandidate = pendingSends.find((send) => send.seedMessage)?.seedMessage ?? newChatSeed;
  const draftSeed = seedCandidate && !model.messages.some((message) => message.kind === "seed") ? seedCandidate : null;
  // A starting chat's first prompt waits on the server queue; it reads as the
  // prompt (not a queue chip) here, also after a reload or on another device.
  // The submit-frame echo hands over to it when its queue row lands.
  const startingPrompts = useMemo(() => {
    const rows = startingQueuePrompts(sessionEvents, sessionId);
    return rows.filter((row) => !pendingSends.some((send) => send.text === row.text));
  }, [sessionEvents, sessionId, pendingSends]);
  const echoIds = pendingSends.map((send) => send.id);
  const echoKey = echoIds.join(" ");
  const observedEchoes = useRef<{ sessionId: string | null; ids: readonly string[] }>({ sessionId, ids: [] });
  const slotVersion = useSlotVersion();
  // Timeline windowing: only the last `limit` rows render (see timelineWindow.ts).
  const fullWindow = initialTimelineWindow(
    typeof document !== "undefined" && document.body.dataset.desktopLowResource === "true",
  );
  const initialLimit = openingWindow(fullWindow, getShellMode() === "phone");
  const [limit, setLimit] = useState(initialLimit);
  // A phone's chat still stands on its opening rows, with the rest of its
  // window to follow (fillWindowStep); the ids are that window's first rows.
  const [opening, setOpening] = useState(initialLimit < fullWindow);
  const openingHead = useRef<readonly string[] | null>(null);
  // The last committed window — its first rows, where it started and whether
  // it held history that landed above it — read by the next render
  // (heldWindowStart). A reveal rewrites it and bumps the revision.
  const committedWindow = useRef<{ sessionId: string | null; ids: string[]; start: number; held: boolean } | null>(null);
  const [windowRevision, setWindowRevision] = useState(0);
  // Reveals the next earlier rows once the reader nears the window's first
  // row (assigned each render below, next to the window), one task after the
  // scroll or commit that asked, so a burst of scroll events asks once.
  const revealEarlierStep = useRef<() => void>(() => {});
  // Mounts the next rows of a phone's window after its opening ones (assigned
  // each render below).
  const fillWindowStep = useRef<() => void>(() => {});
  const revealEarlierTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revealEarlierSoon = useCallback(() => {
    if (revealEarlierTimer.current !== null) return;
    revealEarlierTimer.current = setTimeout(() => {
      revealEarlierTimer.current = null;
      revealEarlierStep.current();
    }, 0);
  }, []);
  useEffect(() => {
    // Desktop settings arrive over IPC and can race the first React render.
    // Re-read the DOM marker after subscribing so low-resource startup always
    // releases the extra Markdown/tool subtrees even when IPC resolves late.
    const applyResourceMode = () => {
      if (document.body.dataset.desktopLowResource === "true") {
        setLimit((current) => Math.min(current, LOW_RESOURCE_TIMELINE_WINDOW));
      }
    };
    window.addEventListener("polyth:desktop-performance-changed", applyResourceMode);
    applyResourceMode();
    return () => window.removeEventListener("polyth:desktop-performance-changed", applyResourceMode);
  }, []);
  const anchor = useRef<{ scrollTop: number; scrollHeight: number } | null>(null);
  const pendingJump = useRef<string | null>(null);
  const pendingJumpFocus = useRef(false);
  const pendingJumpStill = useRef(false);
  const lastScrollTop = useRef(0);
  const touchY = useRef<number | null>(null);
  const touchFrom = useRef<number | null>(null);
  // While a finger owns the native overflow gesture — from touchstart until
  // its momentum has come to rest — React must not write scrollTop or resize
  // the blank below the tail. iOS WebKit can otherwise cancel the overflow
  // gesture, stop its glide dead, or leave the transcript layer unresponsive.
  const touchActive = useRef(false);
  // Starts the wait for that rest (armTouchRest), for what is held meanwhile.
  const armRest = useRef<() => void>(() => {});
  // Layout above the reader that changed while a finger owned the scroll, in
  // px (positive: the rows above grew). It is held as a block-start offset of
  // the scroller's top runway (`--timeline-touch-hold`), which keeps every
  // row where the reader sees it without a scroll write, and is folded into
  // scrollTop once the gesture has come to rest (holdUnderTouch).
  const touchHold = useRef(0);
  const touchRestTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The finger's gesture moved the scroll (momentum then keeps owning it).
  const touchScrolled = useRef(false);
  const touchEndCleanup = useRef<(() => void) | null>(null);
  const scrollbarPointer = useRef(false);
  const readerIntent = useRef<{
    direction: "toward-history" | "toward-tail";
    until: number;
  } | null>(null);
  // Following is paused for something that may turn out not to have moved the
  // view: a gesture, a disclosure that unfolds, text being selected.
  const pause = useRef<FollowPause | null>(null);
  const pauseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expectedScrollTop = useRef<number | null>(null);
  // The prompt the reader sent last holds the top of the reading area: its
  // optimistic echo first, then the canonical row that takes the echo's place.
  const pinnedPrompt = useRef<PinnedPrompt | null>(null);
  // Rows kept where they are over something below them that got shorter.
  const tailHold = useRef<TimelineHold | null>(null);
  // The open question whose end the reader asked for (Jump to latest).
  const askPassed = useRef<string | null>(null);
  // What the view last settled on: the same geometry moves nothing.
  const settledGeometry = useRef<SettledGeometry | null>(null);
  // The blank written below the tail, in whole pixels.
  const writtenBlank = useRef<TimelineBlank>({ runway: 0, floor: 0 });
  // Whether a turn currently owns the tail: a prompt submitted locally but not
  // yet admitted, or a working turn. Read from callbacks whose identity must
  // not churn with every pending-send update.
  const turnLive = pendingSends.length > 0 || model.turn?.status === "working";
  const turnLiveRef = useRef(false);
  turnLiveRef.current = turnLive;
  const observedTurn = useRef({ sessionId, live: turnLive });
  const turnEndedAt = useRef(Number.NEGATIVE_INFINITY);
  // What the reader has at the top of the reading area and its layout offset
  // (see captureReaderAnchor / foldLayoutShift).
  const readerAnchor = useRef<ReaderAnchor | null>(null);
  // Layout of the latest view write, and whether this session has painted a
  // frame yet (see notePaintedLayout).
  // `shift` is layout above the rows in view folded in since (foldLayoutShift):
  // a recorded offset stands at `offset + shift` in the current layout.
  const paintedLayout = useRef<{
    scroll: number;
    offsets: WeakMap<Element, number>;
    shift: number;
    /** The optimistic prompts on show then. */
    echoes: HTMLElement[];
  } | null>(null);
  const firstPaint = useRef(false);
  const firstPaintPending = useRef(false);
  const paintEpoch = useRef(0);
  const observedPrompt = useRef({
    sessionId,
    seq: latestUserMessage?.eventSeq ?? 0,
  });
  // Latest-reveal state (§2.4): true while the reader holds a position away
  // from the tail, mounting the reserved Jump to latest region.
  const [showJump, setShowJump] = useState(false);
  // Revert & edit choreography (see the revert layout effects). The ref mirrors
  // the state for timers and the request callback; both change together.
  const [revertExit, setRevertExit] = useState<RevertExit | null>(null);
  const revertExitRef = useRef<RevertExit | null>(null);
  const setRevertChoreography = (next: RevertExit | null) => {
    revertExitRef.current = next;
    setRevertExit(next);
  };
  const revertExitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revertGlideRows = useRef<TimelineLiftRow[] | null>(null);
  // The request's restored draft waits for the glide; the marker owns it.
  const revertDraft = useRef<RewindDraft | null>(null);
  const applyRewindDraftRef = useRef<(draft: RewindDraft) => void>(() => {});
  const bookmarkJumpGeneration = useRef(0);
  const [bookmarkJumpId, setBookmarkJumpId] = useState<string | null>(null);
  const [externalReveal, setExternalReveal] = useState<ConversationRevealRequest | null>(null);
  const externalRevealRef = useRef<ConversationRevealRequest | null>(null);
  const revealLoadInFlight = useRef<ConversationRevealRequest | null>(null);
  const [revealLoadEpoch, setRevealLoadEpoch] = useState(0);
  useEffect(() => {
    setExternalReveal(null);
    if (!sessionId) return;
    const unregister = registerConversationReveal(sessionId, (request) => {
      if (!ref.current) return false;
      if (externalRevealRef.current !== request) externalRevealRef.current?.finish(false);
      externalRevealRef.current = request;
      setExternalReveal(request);
      return true;
    });
    return () => {
      unregister();
      externalRevealRef.current?.finish(false);
      externalRevealRef.current = null;
    };
  }, [sessionId]);
  const bookmarkRequest = useRef<{ generation: number; resolve: () => void; reject: (error: Error) => void } | null>(null);
  const jumpRef = useRef<((id: string, opts?: JumpOptions) => void) | null>(null);
  useEffect(() => {
    bookmarkJumpGeneration.current += 1;
    return () => {
      bookmarkJumpGeneration.current += 1;
      bookmarkRequest.current?.reject(new Error("Prompt navigation cancelled"));
      bookmarkRequest.current = null;
    };
  }, [sessionId]);
  useEffect(() => {
    const releaseScrollbar = () => { scrollbarPointer.current = false; };
    window.addEventListener("pointerup", releaseScrollbar);
    window.addEventListener("pointercancel", releaseScrollbar);
    return () => {
      window.removeEventListener("pointerup", releaseScrollbar);
      window.removeEventListener("pointercancel", releaseScrollbar);
    };
  }, []);
  // Stable anchor: session switches adjust during render so the incoming
  // position is ready before the first paint of the new session. A chat the
  // reader leaves is recorded as following its tail (the cleanup below): coming
  // back to it shows its newest messages. Pane dock/expand/full-screen
  // transitions never remount this tree, so the live scroll position carries
  // itself; a recorded reading position only covers a reload or a remount of
  // the chat that stays open.
  const restoreRef = useRef<TimelineAnchor | null>(null);
  const [anchorSession, setAnchorSession] = useState<string | null | undefined>(undefined);
  if (anchorSession !== sessionId) {
    const el = ref.current;
    pinnedPrompt.current = null;
    tailHold.current = null;
    settledGeometry.current = null;
    writtenBlank.current = { runway: 0, floor: 0 };
    el?.style.removeProperty("--timeline-turn-sheet-space");
    el?.style.removeProperty("--timeline-extent-floor");
    touchHold.current = 0;
    el?.style.removeProperty("--timeline-touch-hold");
    turnEndedAt.current = Number.NEGATIVE_INFINITY;
    pause.current = null;
    readerAnchor.current = null;
    paintedLayout.current = null;
    firstPaint.current = false;
    firstPaintPending.current = false;
    paintEpoch.current += 1;
    setAnchorSession(sessionId);
    setLimit(initialLimit);
    setOpening(initialLimit < fullWindow);
    openingHead.current = null;
    const stored = sessionId !== null ? loadTimelineAnchor(sessionId) : null;
    restoreRef.current = stored !== null && !stored.atBottom ? stored : null;
    following.current = stored?.atBottom ?? true;
    readerIntent.current = null;
    scrollbarPointer.current = false;
    touchActive.current = false;
    if (touchRestTimer.current !== null) {
      clearTimeout(touchRestTimer.current);
      touchRestTimer.current = null;
    }
    touchY.current = null;
    askPassed.current = null;
    expectedScrollTop.current = null;
    lastScrollTop.current = el?.scrollTop ?? 0;
    revertDraft.current = null;
    revertGlideRows.current = null;
    if (revertExitTimer.current !== null) {
      clearTimeout(revertExitTimer.current);
      revertExitTimer.current = null;
    }
    if (revertExitRef.current !== null) setRevertChoreography(null);
    setShowJump(!following.current);
  }

  useLayoutEffect(() => {
    if (sessionId === null) return;
    markSessionPerformance("cached_tail_rendered", sessionId);
  }, [sessionId]);

  const hasMessages = model.messages.length > 0;
  useEffect(() => {
    if (sessionId === null || !hasMessages || typeof requestAnimationFrame !== "function") return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => markSessionPerformance("first_message_painted", sessionId));
    });
    return () => {
      cancelAnimationFrame(first);
      if (second) cancelAnimationFrame(second);
    };
  }, [sessionId, hasMessages]);

  // What the reader sees stays put through layout above it — Markdown, code,
  // images and fonts settling, prepended history, the earlier history host
  // coming or going, and a long session's window unmounting its oldest rows
  // while a turn adds new ones. The anchor is the first row at the top of the
  // reading area and the block of it that stands there, tracked by layout
  // offset (scroll and transforms never change it) and re-baselined by every
  // deliberate position. What the reader opens unfolds from its row instead:
  // its control can be the block below the text it lengthens (Show more).
  const captureReaderAnchor = useCallback((el: HTMLElement) => {
    const line = el.scrollTop + timelineVisibleArea(el).inset;
    const row = timelineReadingTopRow(el, line);
    const unfolding = pauseTimer.current !== null && pause.current?.reason === "disclosure";
    readerAnchor.current = row === null ? null : takeReaderAnchor(el, row, line, unfolding);
  }, []);

  // Where the reader last saw the rows: their layout offsets and the scroll
  // they were painted at, recorded after every view write. A lift that
  // starts after a DOM change (prepended history, late layout above the tail,
  // a browser clamp) travels from there, never from positions nobody saw.
  const notePaintedLayout = useCallback((el: HTMLElement) => {
    const offsets = new WeakMap<Element, number>();
    const echoes: HTMLElement[] = [];
    for (const child of Array.from(el.children)) {
      if (!(child instanceof HTMLElement) || child.offsetHeight <= 0) continue;
      offsets.set(child, child.offsetTop);
      if (child.hasAttribute("data-pending-send")) echoes.push(child);
    }
    // Always the layout of the latest write: a running lift's transform is
    // relative to it, so origins stay consistent across unpainted writes.
    paintedLayout.current = { scroll: el.scrollTop, offsets, shift: 0, echoes };
    captureReaderAnchor(el);
    if (firstPaint.current || firstPaintPending.current) return;
    firstPaintPending.current = true;
    const epoch = paintEpoch.current;
    const shown = () => {
      if (paintEpoch.current !== epoch) return;
      firstPaintPending.current = false;
      firstPaint.current = true;
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(shown, 0));
    else shown();
  }, [captureReaderAnchor]);
  const paintedOrigins = useCallback((el: HTMLElement, rows: readonly TimelineLiftRow[]): TimelineLiftRow[] => {
    const painted = paintedLayout.current;
    // Nothing painted yet (a mount, a session switch): the first position is
    // simply the resting place, never a glide from positions nobody saw.
    if (!painted || !firstPaint.current) return [];
    const scrolled = el.scrollTop - painted.scroll;
    const origins: TimelineLiftRow[] = [];
    const starts = new Map<Element, number>();
    for (const { element, top } of rows) {
      const then = painted.offsets.get(element);
      if (then !== undefined) {
        // Current visual top (running transforms included), corrected by the
        // content and scroll change since it was painted. Layout that moved
        // the whole transcript from above is already folded into the record.
        const start = top + (then + painted.shift - element.offsetTop) + scrolled;
        origins.push({ element, top: start });
        starts.set(element, start);
        continue;
      }
      // A row that arrived after a row the reader saw rises from where it was
      // inserted; one inserted before all of them (prepended history) was
      // never seen.
      let seen = element.previousElementSibling;
      while (seen && !painted.offsets.has(seen)) seen = seen.previousElementSibling;
      if (!(seen instanceof HTMLElement)) continue;
      // Inserted under that row, at their layout distance: when it is still
      // travelling from an earlier lift, the new row travels along with it.
      const above = starts.get(seen);
      origins.push({
        element,
        top: above === undefined ? top + scrolled : above + element.offsetTop - seen.offsetTop,
        under: seen,
      });
    }
    return origins;
  }, []);

  // Layout above the rows in view moved the whole transcript since the reader
  // anchor was taken: a long session's window unmounting its oldest rows as a
  // turn or a send adds new ones, history arriving above, late layout far up.
  // That is neither a fold nor an arrival, so every held content coordinate
  // moves with it and no pixel does. Returns the shift; the caller owns the
  // scroll.
  const absorbLayoutAbove = useCallback((shift: number) => {
    if (ref.current) noteTimelineShift(ref.current, shift);
    const hold = tailHold.current;
    if (hold !== null) tailHold.current = { ...hold, scroll: Math.max(0, hold.scroll + shift) };
    const settled = settledGeometry.current;
    if (settled !== null) {
      settledGeometry.current = {
        ...settled,
        content: settled.content + shift,
        anchor: settled.anchor === null ? null : settled.anchor + shift,
        ask: settled.ask === null ? null : { ...settled.ask, start: settled.ask.start + shift, top: settled.ask.top + shift },
      };
    }
    const paused = pause.current;
    if (paused !== null) {
      paused.scroll += shift;
      if (paused.opened !== null) paused.opened = { from: paused.opened.from + shift, content: paused.opened.content + shift };
    }
    const painted = paintedLayout.current;
    if (painted) {
      painted.scroll += shift;
      painted.shift += shift;
    }
  }, []);
  /** The part of a shift that came from inside the reader's own row: what they
   *  see of it stands that much further down in it, so its recorded place
   *  moves up and a later glide of the row starts from the same pixels. */
  const recordShiftInside = useCallback((row: HTMLElement, inside: number) => {
    const painted = paintedLayout.current;
    const then = painted?.offsets.get(row);
    if (inside !== 0 && painted && then !== undefined) painted.offsets.set(row, then - inside);
  }, []);
  const foldLayoutShift = useCallback((el: HTMLElement): number => {
    const anchor = readerAnchor.current;
    const shift = anchor === null ? null : readerAnchorShift(el, anchor);
    if (anchor === null || shift === null || Math.abs(shift.total) < 0.5) return 0;
    anchor.offset += shift.total - shift.inside;
    anchor.top += shift.total;
    recordShiftInside(anchor.row, shift.inside);
    absorbLayoutAbove(shift.total);
    return shift.total;
  }, [absorbLayoutAbove, recordShiftInside]);

  // A finger owns the scroll (touchActive): touch WebKit scrolls off the main
  // thread, and a scroll write under the gesture stops its glide dead. Layout
  // that moves the transcript from above meanwhile (history revealed above,
  // a row settling, the window sliding) is therefore taken back out at the
  // top runway instead: the reader's row returns to its layout offset, no
  // pixel moves and the scroll position is not touched. False when no row
  // can measure the shift.
  const holdUnderTouch = useCallback((el: HTMLElement): boolean => {
    const anchor = readerAnchor.current;
    const shift = anchor === null ? null : readerAnchorShift(el, anchor);
    if (anchor === null || shift === null) return false;
    if (Math.abs(shift.total) < 0.5) return true;
    touchHold.current += shift.total;
    el.style.setProperty("--timeline-touch-hold", `${-touchHold.current}px`);
    // The block is back at its offset; its row now begins further up.
    anchor.offset -= shift.inside;
    recordShiftInside(anchor.row, shift.inside);
    if (Math.abs(shift.total) >= 16) noteScroll(`hold lay${signedPx(shift.total)} total${signedPx(touchHold.current)}`);
    return true;
  }, [recordShiftInside]);
  // The gesture rested: the held layout becomes scroll position, in one step
  // that changes no pixel, and the view's own coordinates move with it. The
  // anchor says how much that is: something above may have settled since the
  // hold was last written, a picture whose size arrived in this very frame.
  const foldTouchHold = useCallback((el: HTMLElement | null) => {
    const held = touchHold.current;
    if (held === 0) return;
    touchHold.current = 0;
    if (!el) return;
    const top = el.scrollTop;
    el.style.removeProperty("--timeline-touch-hold");
    const measured = foldLayoutShift(el);
    if (measured === 0) absorbLayoutAbove(held);
    const next = top + (measured === 0 ? held : measured);
    noteScroll(`rest: hold folded st${signedPx(next - top)}@${Math.round(next)}`);
    expectedScrollTop.current = next;
    scrollViewTo(el, next);
    lastScrollTop.current = el.scrollTop;
  }, [absorbLayoutAbove, foldLayoutShift]);
  // Between two gestures of a reader who scrolls by touch it is held just the
  // same, until a confirmed rest: a picture that gets its size can keep the
  // page busy while the next swipe begins, and touch WebKit reports neither
  // that finger nor its glide before the page is done. Returns what is left
  // for the caller to scroll by.
  const settleLayoutAbove = useCallback((el: HTMLElement): number => {
    if (!touchReader || !holdUnderTouch(el)) return foldLayoutShift(el);
    if (touchHold.current !== 0 && touchRestTimer.current === null) armRest.current();
    return 0;
  }, [foldLayoutShift, holdUnderTouch]);

  // The blank below the tail: under a prompt at the top (runway), and over
  // something that got shorter (floor). It is written before the scroll that
  // needs it, so the browser never clamps the view in between.
  const writeBlank = useCallback((el: HTMLElement, blank: TimelineBlank) => {
    const runway = Math.ceil(blank.runway);
    const floor = Math.max(0, Math.ceil(blank.runway + blank.floor) - runway);
    const written = writtenBlank.current;
    if (runway === written.runway && floor === written.floor) return;
    writtenBlank.current = { runway, floor };
    if (runway > 0) el.style.setProperty("--timeline-turn-sheet-space", `${runway}px`);
    else el.style.removeProperty("--timeline-turn-sheet-space");
    if (floor > 0) el.style.setProperty("--timeline-extent-floor", `${floor}px`);
    else el.style.removeProperty("--timeline-extent-floor");
  }, []);

  // Write the canonical scroll first, then glide the rows there from where the
  // reader saw them. `from` is the scroll they stood at. `carried` is the part
  // of the way the reader already sees something else travel — the composer or
  // the keyboard moving the line the rows rest on — so they keep to it at once.
  const moveView = useCallback((
    el: HTMLElement,
    to: TimelineBlank & { scroll: number },
    from: number,
    carried = 0,
  ) => {
    const way = to.scroll - from - carried;
    const painted = paintedLayout.current;
    const lifts = firstPaint.current && painted !== null && !timelineLiftMotionDisabled();
    // Rows that arrive while others still travel join them: placed at once,
    // they would wait at the end of the way for the rest to slide over them.
    const joined = lifts && timelineLiftRunning(el)
      && Array.from(el.children).some((child) => child.matches(TIMELINE_LIFT_ROW_SELECTOR) && !painted.offsets.has(child));
    const rows = lifts && (Math.abs(way) >= TIMELINE_LIFT_MIN_PX || joined)
      ? paintedOrigins(el, captureTimelineLiftRows(el))
      : [];
    for (const row of rows) row.top -= carried;
    writeBlank(el, to);
    if (Math.abs(el.scrollTop - to.scroll) >= 0.5) {
      expectedScrollTop.current = to.scroll;
      scrollViewTo(el, to.scroll);
    } else {
      // A no-op assignment emits no scroll event; never leave a stale
      // programmatic target that could swallow the reader's next End/drag.
      expectedScrollTop.current = null;
    }
    lastScrollTop.current = el.scrollTop;
    notePaintedLayout(el);
    if (rows.length === 0) return;
    if (Math.abs(way) > el.clientHeight) playTimelineLeap(el, rows, Math.sign(way) * el.clientHeight);
    else playTimelineLift(rows, undefined, { rising: way >= 0 });
  }, [notePaintedLayout, paintedOrigins, writeBlank]);

  const promptAnchor = useCallback((el: HTMLElement, now: TimelineGeometry): number | null => {
    const pinned = pinnedPrompt.current;
    if (pinned === null) return null;
    const row = pinned.row?.parentElement === el ? pinned.row : promptRowNode(el, pinned.id);
    if (row?.parentElement !== el) {
      // Withdrawn (the send failed), or long gone from the rendered window.
      pinnedPrompt.current = null;
      return null;
    }
    pinned.row = row;
    if (pinned.width !== now.width) {
      pinned.width = now.width;
      pinned.lead = promptLead({ height: row.offsetHeight, gap: now.gap, reading: now.reading });
    }
    return promptAnchorScroll({ top: row.offsetTop, inset: now.inset, gap: now.gap, lead: pinned.lead });
  }, []);

  // The one place that positions the transcript, after every commit, resize,
  // send and gesture. Geometry decides where the view rests, the rows glide
  // there, and unchanged geometry moves nothing: a turn that ends, a hidden
  // resend or a prompt from the queue is no reason to move the reader.
  const settleView = useCallback((force = false) => {
    const el = ref.current;
    if (!el || touchActive.current || el.clientHeight <= 0) return;
    const shift = settleLayoutAbove(el);
    const measured = measureTimeline(el);
    const pinned = pinnedPrompt.current;
    const now: SettledGeometry = { ...measured, anchor: promptAnchor(el, measured), ask: measureAsk(el, measured, askPassed.current) };
    const last = settledGeometry.current;
    if (!following.current) {
      settledGeometry.current = now;
      // A scrollTop under the reader's own that sits on the end of the range
      // is the browser's clamp, not where they were reading.
      const clamped = el.scrollTop < lastScrollTop.current - 0.5
        && Math.abs(el.scrollTop - (el.scrollHeight - el.clientHeight)) < 1;
      const from = (clamped ? lastScrollTop.current : el.scrollTop) + shift;
      if (Math.abs(shift) >= 16) noteScroll(`anchor write st${signedPx(shift)}`);
      const grown = last === null ? 0 : Math.max(0, now.surface - last.surface);
      const paused = pause.current;
      // What they pressed open, for as long as it unfolds.
      const opened = pauseTimer.current === null ? null : paused?.opened ?? null;
      const revealed = opened === null ? 0 : timelineReveal({
        ...now, scroll: from, from: opened.from, end: opened.from + now.content - opened.content,
      });
      const to = timelineReaderPosition({ ...now, scroll: from + revealed, grown });
      moveView(el, to, from, Math.max(to.scroll - from - revealed, -grown));
      if (paused !== null && revealed > 0) paused.scroll = el.scrollTop;
      // Layout can clamp them to the end (no scroll event left to fire) or
      // grow rows past the composer edge without them moving.
      const hidden = timelineHiddenBelow(el) > TIMELINE_TAIL_EPSILON;
      if (!hidden && paused?.reason === "disclosure" && pauseTimer.current === null
        && Math.abs(el.scrollTop - paused.scroll) < 1) {
        // What they had opened over the tail is closed again: they are back.
        pause.current = null;
        following.current = true;
        tailHold.current = { scroll: el.scrollTop, surface: now.surface };
      }
      setShowJump(hidden);
      return;
    }
    const stood = paintedLayout.current?.scroll ?? el.scrollTop;
    // A prompt that never got admitted gives its place back.
    const withdrawn = pinned?.echo === true && pinnedPrompt.current === null;
    if (withdrawn) tailHold.current = null;
    if (!force && last !== null && sameGeometry(now, last) && Math.abs(el.scrollTop - stood) < 0.5) {
      notePaintedLayout(el);
      return;
    }
    settledGeometry.current = now;
    const reflowed = last !== null && Math.abs(now.width - last.width) >= 1;
    if (reflowed) {
      tailHold.current = null;
    } else if (last !== null && !force && !withdrawn) {
      const folded = now.content - now.trailing < last.content - last.trailing - LAYOUT_NOISE_PX;
      const dockLeft = now.port - last.port > now.surface - last.surface + 0.5;
      const turning = turnLiveRef.current || performance.now() - turnEndedAt.current < TURN_END_DOCK_MS;
      if (folded || (dockLeft && turning)) tailHold.current = { scroll: stood, surface: now.surface };
      // Between turns rows that stand on the composer come down with it. Only
      // blank that was already under them is held any longer.
      else if (dockLeft && tailHold.current !== null
        && tailHold.current.scroll <= last.content - last.trailing - last.port + TIMELINE_TAIL_EPSILON) tailHold.current = null;
    }
    const geometry = { ...now, hold: tailHold.current };
    const to = timelineTail(geometry);
    tailHold.current = to.hold;
    to.scroll = timelineAskScroll({ ...now, rest: to.scroll, stood: paintedLayout.current === null ? 0 : stood });
    // The part of the way that comes from the line itself moving.
    const way = to.scroll - stood;
    const carried = last === null || Math.abs(now.port - last.port) < 0.5
      ? 0
      : Math.max(Math.min(0, way), Math.min(Math.max(0, way), to.scroll - timelineTail({ ...geometry, port: last.port }).scroll));
    moveView(el, to, reflowed ? to.scroll : stood, carried);
    setShowJump(now.ask !== null && timelineHiddenBelow(el) > TIMELINE_TAIL_EPSILON);
  }, [moveView, notePaintedLayout, promptAnchor, settleLayoutAbove]);

  // The keyboard's ride carries the transcript to where this engine will put
  // it, before the layout changes (keyboardRide.ts).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    return registerTimelineForecast(el, (portChange) => {
      const settled = settledGeometry.current;
      if (settled === null) return null;
      const port = Math.max(0, settled.port + portChange);
      const geometry = { ...settled, port, reading: Math.max(0, port - settled.inset) };
      return following.current
        ? timelineAskScroll({
            ...geometry,
            rest: timelineTail({ ...geometry, surface: settled.surface + portChange, hold: tailHold.current }).scroll,
            stood: el.scrollTop,
          })
        : timelineReaderPosition({ ...geometry, scroll: el.scrollTop, grown: Math.max(0, portChange) }).scroll;
    });
  }, []);

  // A send, a message to people, Jump to latest: the view follows the tail
  // again, wherever the reader was.
  const takeTail = useCallback(() => {
    readerIntent.current = null;
    scrollbarPointer.current = false;
    pause.current = null;
    setShowJump(false);
    if (following.current) return;
    following.current = true;
    tailHold.current = null;
  }, []);

  // A notification of this chat was pressed: its newest message is shown, even
  // when the chat is on screen already and was scrolled up.
  useEffect(() => onTimelineTailRequest((id) => {
    if (id !== sessionId) return;
    restoreRef.current = null;
    takeTail();
    settleView(true);
  }), [sessionId, settleView, takeTail]);

  // Following goes on after a pause that moved nothing. The view stays where
  // it is; what arrived meanwhile glides in.
  const resumeFollowing = useCallback((reason: FollowPause["reason"]) => {
    const el = ref.current;
    const paused = pause.current;
    if (!el || paused?.reason !== reason || touchActive.current) return;
    const reach = reason === "gesture" ? Infinity : reason === "selection" ? TIMELINE_REJOIN_PX : TIMELINE_TAIL_EPSILON;
    const back = !following.current && !paused.away
      && Math.abs(el.scrollTop - paused.scroll) < 1 && timelineHiddenBelow(el) <= reach;
    // What they opened covers the tail: closing it brings them back (settleView).
    if (back || paused.away || reason !== "disclosure") pause.current = null;
    if (!back) return;
    readerIntent.current = null;
    following.current = true;
    tailHold.current = { scroll: el.scrollTop, surface: surfaceHeight(el) };
    settleView(true);
  }, [settleView]);
  const pauseFollowing = useCallback((reason: FollowPause["reason"], settleMs?: number, opened: FollowPause["opened"] = null) => {
    const el = ref.current;
    if (!el) return;
    if (pause.current?.reason !== reason) {
      pause.current = { reason, scroll: el.scrollTop, away: !following.current && pause.current === null, opened };
    } else pause.current.opened = opened;
    following.current = false;
    if (pauseTimer.current !== null) clearTimeout(pauseTimer.current);
    if (settleMs === undefined) {
      pauseTimer.current = null;
      return;
    }
    const timer = setTimeout(() => {
      // A busy main thread can hold the scroll back longer than this timer;
      // two frames on it has arrived.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (pauseTimer.current !== timer) return;
        pauseTimer.current = null;
        resumeFollowing(reason);
      }));
    }, settleMs);
    pauseTimer.current = timer;
  }, [resumeFollowing]);
  useEffect(() => () => {
    if (pauseTimer.current !== null) clearTimeout(pauseTimer.current);
    pauseTimer.current = null;
  }, [sessionId]);
  // Lines do not slide away under a selection being made.
  useEffect(() => {
    const onSelectionChange = () => {
      const el = ref.current;
      const selection = document.getSelection();
      if (el && selection && !selection.isCollapsed && el.contains(selection.anchorNode)) {
        if (following.current && turnLiveRef.current) pauseFollowing("selection");
      } else {
        resumeFollowing("selection");
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [pauseFollowing, resumeFollowing]);

  // An optimistic echo and its canonical prompt are one visual row: the new
  // element takes over the echo's place, its pin and the glide under way, so
  // admission moves nothing. A prompt with no echo here moves nothing either
  // (history landing above, the queue, another device, an agent): it is a row
  // like any other, and a reader who scrolled away keeps their place.
  useLayoutEffect(() => {
    const latestSeq = latestUserMessage?.eventSeq ?? 0;
    if (observedPrompt.current.sessionId !== sessionId) {
      observedPrompt.current = { sessionId, seq: latestSeq };
      return;
    }
    if (!latestUserMessage || latestSeq <= observedPrompt.current.seq) return;
    observedPrompt.current = { sessionId, seq: latestSeq };
    const painted = paintedLayout.current;
    const echo = painted?.echoes.findLast((row) => !row.isConnected);
    const canonical = promptRowNode(ref.current, latestUserMessage.id);
    if (!painted || !echo || !canonical) return;
    const offset = painted.offsets.get(echo);
    if (offset !== undefined) painted.offsets.set(canonical, offset);
    if (readerAnchor.current?.row === echo) readerAnchor.current.row = canonical;
    const pinned = pinnedPrompt.current;
    if (pinned?.row === echo) pinnedPrompt.current = { ...pinned, id: latestUserMessage.id, echo: false, row: canonical };
    adoptTimelineLift(echo, canonical);
  }, [sessionId, latestUserMessage?.id, latestUserMessage?.eventSeq]);

  // A submitted prompt goes to the top of the reading area on the submit
  // frame, not when admission returns; its answer then fills the view below
  // it. A follow-up into work under way stays at the tail instead: at the top
  // it would push the very work it is about out of view.
  useLayoutEffect(() => {
    const observed = observedEchoes.current;
    observedEchoes.current = { sessionId, ids: echoIds };
    const newest = pendingSends[pendingSends.length - 1];
    // A new chat that has just got its session id shows the same echo anew.
    if (!newest || (observed.sessionId === sessionId && observed.ids.includes(newest.id))) return;
    takeTail();
    const followUp = newest.delivery === "steer" || newest.delivery === "interrupt"
      || model.turn?.status === "working" || pendingSends.length > 1;
    if (!followUp) {
      pinnedPrompt.current = { id: newest.id, echo: true, row: null, lead: 0, width: -1 };
      tailHold.current = null;
    }
    settleView(true);
    // echoKey stands in for the echoes; the turn status is read as it was when
    // the prompt left.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, echoKey, settleView, takeTail]);

  // A message to people returns its author to the tail the moment it is sent,
  // wherever they were reading: the new bubble is what they look at next.
  useLayoutEffect(() => {
    if (observedPendingPerson.current === newestPendingPersonId) return;
    observedPendingPerson.current = newestPendingPersonId;
    if (!newestPendingPersonId) return;
    takeTail();
    settleView(true);
  }, [newestPendingPersonId, settleView, takeTail]);

  useLayoutEffect(() => {
    const before = observedTurn.current;
    observedTurn.current = { sessionId, live: turnLive };
    if (before.sessionId === sessionId && before.live && !turnLive) turnEndedAt.current = performance.now();
  }, [sessionId, turnLive]);

  // Model commits cover durable/streamed rows. Resize observation additionally
  // covers local disclosure animation and streamed text renders, so an open
  // live action cannot grow underneath the composer/status dock.
  useLayoutEffect(() => {
    settleView();
  }, [sessionId, model.version, settleView]);

  // Revert & edit is model-driven. The click only marks the intent: no row
  // moves or fades before the server confirms. The commit that applies the
  // confirmed marker (WS or request, whichever lands first) keeps the cut rows
  // in their slots — same keys, no remount — and lets them fade out together;
  // one commit then removes them while the survivors glide to the composer
  // edge; only then do the marker and the restored draft appear. Motion off:
  // no intent is recorded and the confirming commit is the whole change.
  const revertPhase: "leaving" | "gliding" | null = (() => {
    const exit = revertExit;
    const rewind = model.rewind;
    if (!exit || exit.sessionId !== sessionId || !rewind || rewind.atSeq !== exit.atSeq) return null;
    if (exit.markerSeq !== null && exit.markerSeq !== rewind.markerSeq) return null;
    return exit.phase === "confirming" ? "leaving" : exit.phase;
  })();
  useLayoutEffect(() => {
    // A rewind resolved elsewhere (restore, replacement, another client) ends
    // a started choreography; its rows are already gone from the model.
    const exit = revertExitRef.current;
    if (revertPhase !== null || exit === null || exit.phase === "confirming") return;
    if (revertExitTimer.current !== null) {
      clearTimeout(revertExitTimer.current);
      revertExitTimer.current = null;
    }
    revertGlideRows.current = null;
    revertDraft.current = null;
    setRevertChoreography(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revertPhase]);
  useLayoutEffect(() => {
    const exit = revertExitRef.current;
    const markerSeq = model.rewind?.markerSeq;
    if (revertPhase !== "leaving" || exit?.phase !== "confirming" || markerSeq === undefined) return;
    const leaving: RevertExit = { ...exit, markerSeq, phase: "leaving" };
    setRevertChoreography(leaving);
    revertExitTimer.current = setTimeout(() => {
      revertExitTimer.current = null;
      if (revertExitRef.current !== leaving) return;
      // Capture where the survivors are painted before the removal commit.
      const el = ref.current;
      revertGlideRows.current = el && !timelineLiftMotionDisabled() ? captureTimelineLiftRows(el) : null;
      flushSync(() => setRevertChoreography({ ...leaving, phase: "gliding" }));
    }, REWIND_EXIT_MS);
    // setRevertChoreography only touches a ref and a state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revertPhase, model.rewind?.markerSeq]);
  useLayoutEffect(() => {
    const el = ref.current;
    const exit = revertExitRef.current;
    if (revertPhase !== "gliding" || !el || !exit) return;
    const rows = revertGlideRows.current;
    revertGlideRows.current = null;
    // The cut is the reader's new tail and nothing holds blank below it any
    // more: follow it, and write the canonical scroll before the FLIP.
    takeTail();
    pinnedPrompt.current = null;
    tailHold.current = null;
    const now: SettledGeometry = { ...measureTimeline(el), anchor: null, ask: null };
    settledGeometry.current = now;
    const to = timelineTail({ ...now, hold: null });
    moveView(el, to, to.scroll);
    const finish = () => {
      if (revertExitRef.current !== exit) return;
      setRevertChoreography(null);
      const draft = revertDraft.current;
      revertDraft.current = null;
      if (draft) applyRewindDraftRef.current(draft);
    };
    if (rows !== null && rows.length > 0
      && playTimelineLift(rows, finish, { durationMs: REWIND_GLIDE_MS, easing: TIMELINE_SETTLE_EASE })) return;
    finish();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revertPhase]);
  useEffect(() => () => {
    if (revertExitTimer.current !== null) clearTimeout(revertExitTimer.current);
  }, [sessionId]);
  // Restore and regenerate (rewindMotion.ts): settle in the very commit that
  // renders the new canonical state — after the view itself has settled and
  // before paint — so surviving rows glide from their previous pixels.
  const pendingRewind = pendingRewindMotion();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    settleRewindMotion(el, {
      sessionId,
      rewindAtSeq: model.rewind?.atSeq ?? null,
      echoIds,
    });
    // echoIds is represented by echoKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, model.rewind?.markerSeq, model.rewind?.atSeq, echoKey]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const refresh = () => {
      // Under a finger nothing is written; the touch-end settle below catches
      // up after WebKit releases the gesture.
      if (touchActive.current) {
        holdUnderTouch(el);
        return;
      }
      settleView();
    };
    let frame = 0;
    // Streaming tokens mutate text nodes and nested markdown many times a
    // second: those coalesce into one refresh per frame, still before paint.
    const schedule = () => {
      if (frame || document.visibilityState === "hidden") return;
      frame = requestAnimationFrame(() => { frame = 0; refresh(); });
    };
    // Layout changes are compensated in the frame that produced them. A
    // ResizeObserver callback runs after layout and before paint, so deferring
    // its refresh would move a reader's row for one frame.
    const refreshNow = () => {
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      refresh();
    };
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(refreshNow) : null;
    const observed = new Set<Element>();
    const observeRows = () => {
      const current = new Set<Element>([el, ...el.children]);
      for (const node of observed) {
        if (current.has(node)) continue;
        resize?.unobserve(node);
        observed.delete(node);
      }
      for (const node of current) {
        if (observed.has(node)) continue;
        resize?.observe(node);
        observed.add(node);
      }
    };
    observeRows();
    const mutations = typeof MutationObserver === "function"
      ? new MutationObserver((records) => {
        // Character changes and nested markdown mutations do not change the
        // set of timeline rows. Avoid walking every row on every token.
        const rowsChanged = records.some((record) => record.type === "childList" && record.target === el);
        if (rowsChanged) observeRows();
        // Row insertion/removal and class/open/aria-expanded changes can move
        // layout; only token-level churn is deferred to the frame.
        if (rowsChanged || records.some((record) => record.type === "attributes")) refreshNow();
        else schedule();
      })
      : null;
    mutations?.observe(el, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "open", "aria-expanded"],
    });
    // Composer/status geometry changes outside the scrollport can clamp native
    // scrollTop before its ResizeObserver runs. Refresh in the mutation microtask
    // so the sheet and follow position settle together before the next paint.
    const dock = el.closest(".focus-conversation")?.querySelector(".conversation-composer-dock");
    if (dock) mutations?.observe(dock, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden"],
    });
    document.addEventListener("visibilitychange", schedule);
    return () => {
      document.removeEventListener("visibilitychange", schedule);
      if (frame) cancelAnimationFrame(frame);
      resize?.disconnect();
      mutations?.disconnect();
    };
    // Stable callbacks: turn status reaches them through refs, so a status
    // change never re-subscribes these observers.
  }, [sessionId, settleView, holdUnderTouch]);

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noteReaderIntent = (direction: "toward-history" | "toward-tail") => {
    // One physical gesture can deliver several scroll events (wheel momentum,
    // touch inertia, scrollbar drag). Keep its direction briefly, but never
    // infer intent from geometry alone: reflow emits the same scroll event.
    readerIntent.current = { direction, until: Date.now() + 700 };
    // A saved reading position still waiting for its row (history not loaded
    // yet) is no longer where the reader is: they have moved on by hand, so
    // the row arriving later must not pull the view back to it.
    if (restoreRef.current !== null) {
      restoreRef.current = null;
      noteScroll("restore dropped: reader moved");
    }
  };

  // The reader takes the view: `gesture` for input that has yet to prove it
  // moved the transcript at all, none of it for a jump they asked for.
  const stopFollowing = (gesture = false) => {
    const el = ref.current;
    if (!el || el.scrollHeight - el.clientHeight <= TIMELINE_TAIL_EPSILON) return;
    noteReaderIntent("toward-history");
    expectedScrollTop.current = null;
    if (!gesture) pause.current = null;
    else if (following.current || pause.current?.reason === "gesture") pauseFollowing("gesture", GESTURE_SETTLE_MS);
    following.current = false;
    // With the tail in view the gesture may reveal nothing hidden (input
    // arrives before the browser scrolls); its scroll event decides, so the
    // control does not flash in between.
    if (timelineHiddenBelow(el) > TIMELINE_TAIL_EPSILON) setShowJump(true);
  };

  // What a reader opens unfolds below the control they pressed. The view does
  // not follow the tail meanwhile: it moves only as far as that must be shown
  // (timelineReveal), and following goes on by itself when the tail is still
  // in view afterwards.
  const holdForDisclosure = (target: EventTarget) => {
    const el = ref.current;
    const control = target instanceof Element
      ? target.closest("[aria-expanded=\"false\"]:not([aria-haspopup]), summary")
      : null;
    const row = control && el ? timelineRowOf(el, control) : null;
    if (!el || !control || !row) return;
    // Its place in the layout: a glide under way never counts.
    const from = row.offsetTop + control.getBoundingClientRect().bottom - row.getBoundingClientRect().top;
    pauseFollowing("disclosure", DISCLOSURE_SETTLE_MS, { from, content: timelineContentEnd(el) });
    captureReaderAnchor(el);
  };

  /** How many screens of rows stand above the view, with those a gesture
   *  still holds (foldTouchHold). */
  const screensAbove = (el: HTMLElement): number => (el.scrollTop + touchHold.current) / el.clientHeight;

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    // Momentum after the finger lifted: the gesture still owns the scroll.
    if (touchActive.current) {
      touchScrolled.current = true;
      if (touchRestTimer.current !== null) armTouchRest();
      // Layout that moved from above since the last scroll step is held
      // before the reader anchor below is taken again.
      holdUnderTouch(el);
    }
    const delta = el.scrollTop - lastScrollTop.current;
    if (scrollbarPointer.current && delta < -0.25) stopFollowing();
    else if (scrollbarPointer.current && delta > 0.25) noteReaderIntent("toward-tail");
    const lease = readerIntent.current;
    const intent = lease !== null && lease.until >= Date.now() ? lease.direction : null;
    if (lease !== null && intent === null) readerIntent.current = null;
    // Momentum after the finger or wheel stops is still the same gesture:
    // scrolling on in its direction keeps the lease, so inertia that carries
    // a reader into the tail reconnects instead of stranding the control.
    if (intent === "toward-tail" && delta > 0.25) noteReaderIntent("toward-tail");
    else if (intent === "toward-history" && delta < -0.25) noteReaderIntent("toward-history");
    // The view is where it was last put: this is the echo of that write, or of
    // the browser's own clamp once a shorter range had been settled in. Nobody
    // chose this place, so nothing is held at it.
    const programmatic = intent === null && (Math.abs(delta) < 0.5
      || (expectedScrollTop.current !== null && Math.abs(el.scrollTop - expectedScrollTop.current) < 1));
    expectedScrollTop.current = null;
    // A followed transcript whose extent shrank under the view is clamped by
    // the browser to the new end, not moved by the reader. Put the view back
    // in this same scroll step, before the clamp can be painted.
    const clamped = !programmatic && intent === null && following.current && !touchActive.current
      && el.scrollTop < lastScrollTop.current - 0.5
      && Math.abs(el.scrollTop - (el.scrollHeight - el.clientHeight)) < 1;
    if (clamped) {
      settleView();
      return;
    }
    if (!programmatic) {
      const hiddenBelow = timelineHiddenBelow(el);
      // Find in page, a focused link, a screen reader: the view went back up
      // with no wheel, finger or key. A browser clamp never hides the tail.
      const strayed = intent === null && delta < -1 && hiddenBelow > TIMELINE_REJOIN_PX;
      if (Math.abs(delta) >= 1) pause.current = null;
      following.current = timelineFollows({
        scrollTop: el.scrollTop,
        previousScrollTop: lastScrollTop.current,
        hiddenBelow,
        following: following.current,
        readerIntent: strayed ? "toward-history" : intent,
      });
      // Detached with the whole tail visible: nothing to jump to. A question
      // can reach past the edge of a view that follows.
      setShowJump((!following.current || settledGeometry.current?.ask != null) && hiddenBelow > TIMELINE_TAIL_EPSILON);
      // The reader moved: the row they now read is the new anchor, and what
      // they see now is the layout a later lift starts from. Layout above it
      // that changed since the last frame was never painted (a picture loads
      // between two frames): the view goes along with it before the anchor is
      // taken again. Under a finger it was held above.
      const moved = readerAnchor.current && readerAnchorShift(el, readerAnchor.current);
      if (moved && Math.abs(moved.total) >= 0.5 && !following.current) settleView();
      foldLayoutShift(el);
      captureReaderAnchor(el);
      if (paintedLayout.current) paintedLayout.current.scroll = el.scrollTop;
      else notePaintedLayout(el);
      // Following from the place they chose: rows fill the blank below it.
      tailHold.current = following.current ? { scroll: el.scrollTop, surface: surfaceHeight(el) } : null;
    }
    lastScrollTop.current = el.scrollTop;
    // Scroll-up lazy loading: nearing the window's first row reveals the rows
    // held above it; with every cached row rendered, the next page of older
    // history is pulled before the reader gets there and lands held, to be
    // revealed the same way.
    if (start > 0) revealEarlierSoon();
    else if (canLoadOlder && !olderBusy && Date.now() >= olderRetryAt.current
      && (following.current ? el.scrollTop < 160 : screensAbove(el) < TIMELINE_AHEAD_SCREENS)) {
      void loadOlder(false).catch(() => undefined);
    }
    if (sessionId === null) return;
    if (saveTimer.current !== null) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      const now = ref.current;
      if (now) saveTimelineAnchor(sessionId, captureTimelineAnchor(now, following.current));
      // Blank the reader scrolled away from is given back once they rest: it
      // is below the view, so nothing moves.
      if (!following.current) settleView();
    }, 200);
  };

  // A finger owns the scroll until it has come to rest, not until it lifts:
  // touch WebKit keeps gliding on its own (momentum), and a scroll write in
  // that glide stops it dead. Each momentum scroll re-arms the rest timer;
  // only then does the view catch up.
  const releaseTouch = useCallback(() => {
    touchRestTimer.current = null;
    touchActive.current = false;
    foldTouchHold(ref.current);
    // A tap that trembled scrolled nothing: following never stopped.
    resumeFollowing("gesture");
    settleView();
    // Earlier rows the gesture scrolled toward are revealed at its rest.
    revealEarlierSoon();
  }, [foldTouchHold, resumeFollowing, revealEarlierSoon, settleView]);
  const armTouchRest = useCallback(() => {
    if (touchRestTimer.current !== null) clearTimeout(touchRestTimer.current);
    const timer = setTimeout(() => {
      // A busy main thread (history landing, a long render) holds back the
      // glide's scroll events but not this timer, which then fires first:
      // touch WebKit scrolls off the main thread, so the transcript can still
      // be gliding. Rest is confirmed against the scroll itself, two frames
      // later; a scroll event or a moved position in between re-arms it.
      const el = ref.current;
      const rested = el?.scrollTop ?? 0;
      let frames = typeof requestAnimationFrame === "function" ? 2 : 0;
      const confirm = () => {
        if (touchRestTimer.current !== timer) return;
        if (ref.current !== el) {
          releaseTouch();
        } else if (el && Math.abs(el.scrollTop - rested) >= 0.5) {
          noteScroll(`rest early: still gliding st${signedPx(el.scrollTop - rested)}`);
          armTouchRest();
        } else if (frames > 0) {
          frames -= 1;
          requestAnimationFrame(confirm);
        } else {
          releaseTouch();
        }
      };
      confirm();
    }, TOUCH_SCROLL_REST_MS);
    touchRestTimer.current = timer;
  }, [releaseTouch]);
  armRest.current = armTouchRest;
  const finishTouchScroll = useCallback((lifted?: { clientY: number }) => {
    touchY.current = null;
    touchEndCleanup.current?.();
    touchEndCleanup.current = null;
    if (!touchActive.current || touchRestTimer.current !== null) return;
    // A tap moved nothing: its own layout change (a card answered under the
    // finger) must go through the ordinary refresh at once. A whole flick can
    // pass while the page is busy, though: its touches then arrive together,
    // before the first scroll event, and its glide is still under way.
    const flicked = lifted !== undefined && touchFrom.current !== null
      && Math.abs(lifted.clientY - touchFrom.current) >= TOUCH_SLOP_PX;
    if (!touchScrolled.current && !flicked) {
      touchActive.current = false;
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => { if (!touchActive.current) releaseTouch(); });
      else releaseTouch();
      return;
    }
    armTouchRest();
  }, [armTouchRest, releaseTouch]);
  useEffect(() => () => {
    if (touchRestTimer.current !== null) clearTimeout(touchRestTimer.current);
    touchRestTimer.current = null;
    touchEndCleanup.current?.();
    touchEndCleanup.current = null;
  }, [sessionId]);

  // Debounce safety: a reload flushes the stable anchor immediately. The
  // cleanup must not capture: on a switch it runs after the commit, when the
  // scroller and the follow state already belong to the next chat. A chat that
  // is no longer the open one was left, whether this tree stayed mounted or a
  // new-chat or loading surface replaced it.
  useEffect(() => {
    if (sessionId === null) return;
    const flush = () => {
      if (saveTimer.current !== null) clearTimeout(saveTimer.current);
      saveTimer.current = null;
      const el = ref.current;
      if (el) saveTimelineAnchor(sessionId, captureTimelineAnchor(el, following.current));
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      if (saveTimer.current !== null) clearTimeout(saveTimer.current);
      saveTimer.current = null;
      if (getState().activeSessionId !== sessionId) {
        saveTimelineAnchor(sessionId, { id: null, offset: 0, atBottom: true });
      }
    };
  }, [sessionId]);

  // One timeline live region: copy results and mutation outcomes are announced
  // as text while the invoking icon supplies the visual confirmation. Identical
  // repeats get an invisible nudge so assistive tech re-announces them.
  const [liveText, setLiveText] = useState("");
  const liveRef = useRef("");
  const liveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const announce = useCallback((text: string, _anchor?: ActionAnnounceAnchor) => {
    liveRef.current = text === liveRef.current ? `${text}\u00a0` : text;
    setLiveText(liveRef.current);
    clearTimeout(liveTimer.current);
    // The live text is cleared after the announcement has been delivered; the
    // region itself stays mounted so the next announcement still fires.
    liveTimer.current = setTimeout(() => setLiveText(""), 4000);
  }, []);
  useEffect(() => () => clearTimeout(liveTimer.current), []);
  applyRewindDraftRef.current = (draft) => {
    const seed = {
      text: draft.text,
      ...(draft.attachments && draft.attachments.length > 0 ? { attachments: draft.attachments } : {}),
    };
    applyComposerSeed(draft.sessionId, rewindSeedKey(draft.markerSeq), seed);
    // The live composer, announcement and focus belong to the open session.
    if (draft.sessionId !== sessionId) return;
    requestComposerReplace(draft.text);
    announce(tr("timeline.rewindReady"));
    requestAnimationFrame(() => {
      if (typeof matchMedia === "function" && matchMedia("(pointer: fine)").matches) {
        focusComposer();
        return;
      }
      const control = ref.current?.querySelector<HTMLElement>(".rewind-marker-peek")
        ?? ref.current?.querySelector<HTMLElement>(".rewind-marker-restore");
      control?.focus({ preventScroll: true });
    });
  };

  // Truthful eligibility: guards derive from the live render
  // model plus the authoritative queue; the server re-validates inside the
  // per-session lock, so a raced action returns a typed conflict, not a lie.
  const archived = session?.status === "archived";
  // The assistant identity panel is a completed-turn artifact: while the
  // runtime is actively generating (or paused mid-turn on a request) no
  // answer shows any metadata row, and the panel appears once the turn
  // completes. A turn stranded by an unclear session state (unknown /
  // reconciling / idle without a stop) still counts as completed and shows
  // the panel.
  const sessionStatus = session?.status;
  const isolated = session?.isolation?.kind === "git-worktree";
  // A prompt in flight already ends the previous turn's "completed" state: its
  // answer loses the identity panel at send (inside the send motion) instead
  // of flashing it between an interrupt's abort and the replacement's start.
  const sessionActive = sessionStatus === "working" || sessionStatus === "waiting" || pendingSends.length > 0;
  // Paginated hydration caches only the newest window; true while the server
  // still holds events OLDER than the cached window (primitive selector, so
  // streamed appends don't re-render the shell through this subscription).
  const canLoadOlder = useStore((s) => {
    if (sessionId === null) return false;
    const list = s.events[sessionId];
    return list !== undefined && list.length > 0 && list[0]!.seq > 1;
  });
  const pendingQuestion = model.questions.some((question) => question.status === "pending");
  const pendingPermission = model.permissions.some((permission) => permission.status === "pending");
  const pendingSecret = model.secrets.some((secret) => secret.status === "pending");
  const emptyCopy = archived
    ? tr("timeline.archivedSessionNoMessages")
    : pendingQuestion
      ? tr("timeline.answerPendingQuestion")
      : tr("timeline.noMessagesYet");
  const [queuedCount, setQueuedCount] = useState(0);
  const revertPendingRef = useRef<string | null>(null);
  const [revertPendingSession, setRevertPendingSession] = useState<string | null>(null);
  useEffect(() => {
    if (revertPendingRef.current !== null && revertPendingRef.current !== sessionId) {
      revertPendingRef.current = null;
      setRevertPendingSession(null);
    }
  }, [sessionId]);
  // model.queueVersion bumps only on queue-affecting events, so this REST
  // read runs per session switch / queue change — not per streamed chunk.
  useEffect(() => {
    if (!sessionId) { setQueuedCount(0); return; }
    let cancelled = false;
    void api.queueList(sessionId).then((items) => { if (!cancelled) setQueuedCount(items.length); });
    return () => { cancelled = true; };
  }, [sessionId, model.queueVersion]);
  const sessionBlocked = sessionStatus === "unknown"
    || sessionStatus === "reconciling"
    || sessionStatus === "epoch-pending";
  const guards: MutationGuards = guardsFromModel(model, { queuedCount, archived, sessionBlocked });
  const revertPending = sessionId !== null && revertPendingSession === sessionId;
  const revertOk = revertPending
    ? { enabled: false as const, reason: "Revert unavailable while another revert is being applied" }
    : revertAvailability(guards);
  const forkOk = isolated
    ? { enabled: false as const, reason: "Fork is unavailable while this session is isolated" }
    : forkAvailability(guards);

  const turn = model.turn;
  const turnWorking = turn?.status === "working";
  const deriveRows = useRef(createTimelineDerivation());
  const canonicalRows = useMemo(() => deriveRows.current(model, prefs.thinkingDisplayMode, prefs.actionGrouping,
    (message) => !message.undone && !blankAssistant(message)), [model, prefs.thinkingDisplayMode, prefs.actionGrouping]);
  // A message to people stands in the transcript from the moment it is sent;
  // its canonical row then keeps the stand-in's id (`pendingPersonRows.ts`).
  rememberPendingPersonRows(pendingPersonRowIds.current, pendingPeople);
  const derived = useMemo(() => {
    const messages = withPendingPersonRows(canonicalRows.messages, pendingPeople, pendingPersonRowIds.current);
    const rows = withPendingPersonRows(canonicalRows.rows, pendingPeople, pendingPersonRowIds.current);
    return messages === canonicalRows.messages && rows === canonicalRows.rows
      ? canonicalRows
      : { ...canonicalRows, messages: messages as typeof canonicalRows.messages, rows: rows as typeof canonicalRows.rows };
  }, [canonicalRows, pendingPeople]);
  const visibleMessages = derived.messages;
  // Between admission and `turn/started` the newest prompt already owns a
  // turn in progress, so no completed-turn panel may flash on the answer
  // above it while the session status catches up.
  const newestVisible = visibleMessages.at(-1);
  const promptAwaitingTurn = newestVisible?.kind === "user"
    && (turn?.startedAt === undefined || turn.startedAt < newestVisible.time);
  const turnInProgress = sessionActive || promptAwaitingTurn;
  // Only what the ACTIVE marker hid is reversible. Tails of earlier,
  // already-replaced rewinds stay on disk but are never offered again.
  const rewoundMessages = useMemo(() => {
    const markerSeq = model.rewind?.markerSeq;
    if (markerSeq === undefined) return [];
    return model.messages.filter((message) =>
      message.undone && message.rewindMarkerSeq === markerSeq && !blankAssistant(message) && !openQuestion(message));
  }, [derived.epoch]);
  const visibleRows = derived.rows;
  const rewoundRows = useMemo(
    () => groupActivity(mergeThinking(rewoundMessages), prefs.thinkingDisplayMode, prefs.actionGrouping),
    [prefs.actionGrouping, prefs.thinkingDisplayMode, rewoundMessages],
  );
  // While a confirmed revert's rows fade out they stay in the rendered list
  // exactly as before the confirmation. The cut is a user-prompt boundary, so
  // the two groupings meet without merging: ids and keys are unchanged,
  // nothing remounts, nothing moves.
  const leavingAtSeq = revertPhase === "leaving" && rewoundRows.length > 0 ? model.rewind?.atSeq ?? null : null;
  const renderedMessages = useMemo(
    () => leavingAtSeq !== null ? [...visibleMessages, ...rewoundMessages] : visibleMessages,
    [leavingAtSeq, rewoundMessages, visibleMessages],
  );
  // A package block may stand for the person message that announced it and
  // the link to the chat it started (`meta.covers`); those rows are not drawn
  // a second time. The set keeps its identity while its content does.
  const coveredSeqsRef = useRef<ReadonlySet<number>>(new Set());
  const coveredSeqs = useMemo(() => {
    const next = coveredTimelineSeqs(listSlots("session.timeline.event"), sessionEvents);
    const last = coveredSeqsRef.current;
    if (next.size !== last.size || [...next].some((seq) => !last.has(seq))) coveredSeqsRef.current = next;
    return coveredSeqsRef.current;
  }, [sessionEvents, slotVersion]);
  const rows = useMemo(
    () => withoutCoveredRows(leavingAtSeq !== null ? [...visibleRows, ...rewoundRows] : visibleRows, coveredSeqs),
    [coveredSeqs, leavingAtSeq, rewoundRows, visibleRows],
  );
  // The words an open request or a question is about read like an answer.
  const requestWaiting = model.permissions.some((request) => request.status === "pending")
    || model.secrets.some((request) => request.status === "pending");
  const askedTexts = useMemo(() => textsBeforeAsk(rows, requestWaiting), [rows, requestWaiting]);
  const hiddenRanges = useMemo(() => rewoundRanges(model.messages), [derived.epoch]);
  // Package timeline facts of the leaving cut leave with its rows.
  const renderedHiddenRanges = leavingAtSeq !== null
    ? hiddenRanges.filter(([, markerSeq]) => markerSeq !== model.rewind?.markerSeq)
    : hiddenRanges;
  const suppressRewindMarker = (pendingRewind?.kind === "regenerate" && pendingRewind.sessionId === sessionId)
    || revertPhase !== null;
  const renderRewindRow = (row: ActivityGroup | RenderMessage) => row.kind === "activity"
    ? <ActivityRow
        key={row.id}
        rev={activityRev(row)}
        g={row}
        subagents={model.subagents}
        livePresentation={false}
        sessionId={sessionId}
        resourceContext={resourceContext}
      />
    : <MessageRow
        key={row.id}
        rev={row.rev ?? 0}
        m={row}
        announce={announce}
        sessionId={sessionId}
        resourceContext={resourceContext}
      />;
  // A soft rewind never stops the turn it hid. The marker says so, and the
  // activity dock above the composer keeps showing that work with its Stop,
  // so the transcript itself stays calm while the prompt is being edited.
  const rewindRunning = model.rewind !== null && turnWorking;
  // Files each turn edited or created, keyed to every assistant answer of
  // that turn. The chat uses them to resolve bare file names in the answer
  // without any agent instruction.
  const turnFilesBySeq = useMemo(() => {
    const map = new Map<number, string[]>();
    let files = new Set<string>();
    let answers: number[] = [];
    const flush = () => {
      if (files.size > 0 && answers.length > 0) {
        const list = [...files];
        for (const seq of answers) map.set(seq, list);
      }
      files = new Set();
      answers = [];
    };
    for (const message of renderedMessages) {
      if (message.kind === "user" || message.kind === "notice" || message.kind === "github-conflict") { flush(); continue; }
      if (message.kind === "tool" && message.changedFiles?.length) {
        for (const raw of message.changedFiles) {
          const loc = parseFileLinkHref(raw, { roots: fileRoots });
          if (loc && !files.has(loc.path)) files.add(loc.path);
        }
      }
      if (message.kind === "assistant") answers.push(message.eventSeq);
    }
    flush();
    return map;
  }, [renderedMessages, fileRoots, derived.epoch, model.version]);

  // Each answer's turn-opening time, keyed by the turn's terminal answer (the
  // last one with text before the next prompt or the log tail), so its
  // footer's duration covers the whole turn.
  const terminalAnswers = useMemo(() => {
    const terminal = new Map<number, { answer: AssistantMsg; openAt: number; from: number; until: number }>();
    let openAt = 0;
    let from = renderedMessages[0]?.eventSeq ?? 0;
    let lastAssistant: AssistantMsg | null = null;
    const close = (until: number) => {
      if (lastAssistant !== null) terminal.set(lastAssistant.eventSeq, { answer: lastAssistant, openAt, from, until });
      from = until;
    };
    for (const message of renderedMessages) {
      if (message.kind === "user" || message.kind === "github-conflict" || message.kind === "notice") {
        close(message.eventSeq);
        lastAssistant = null;
        openAt = message.time;
      } else if (message.kind === "assistant") {
        // A prompt the chat does not draw (an agent's wake) opened a new turn.
        if (message.hiddenPromptAt !== undefined && message.hiddenPromptAt > openAt) {
          close(message.eventSeq);
          openAt = message.hiddenPromptAt;
        }
        // A thought the turn was stopped in is no answer.
        if (message.text.trim() !== "") lastAssistant = message;
      }
    }
    close(Infinity);
    return terminal;
  }, [derived.epoch, leavingAtSeq, rewoundMessages.length, visibleMessages.length]);
  // What the chat made is read once its answer is done: the server knows the
  // whole history, this page only the tail.
  const newestAnswer = [...terminalAnswers.keys()].at(-1);
  const artifactProject = resourceContext?.projectId;
  useEffect(() => {
    if (artifactProject && sessionId && newestAnswer !== undefined && !turnWorking) void refreshSessionArtifacts(artifactProject, sessionId);
  }, [artifactProject, sessionId, newestAnswer, turnWorking]);
  const prompts = useMemo(() => promptIndex(visibleMessages), [derived.epoch]);
  const latestPending = pendingSends[pendingSends.length - 1];
  const latestPrompt: PromptBookmarkTarget | null = latestPending
    ? {
        id: latestPending.id,
        preview: promptBookmarkPreview(latestPending.text),
      }
    : (() => {
        const prompt = prompts[prompts.length - 1];
        if (!prompt) return null;
        const preview = promptBookmarkPreview(prompt.text);
        return {
          id: prompt.id,
          preview,
        };
      })();
  const latestPromptId = latestPrompt?.id ?? null;
  // The following bookmark stands in for whichever of these left the top.
  const bookmarkSections = useMemo<PromptBookmarkTarget[]>(() => [
    ...prompts.map((prompt) => ({ id: prompt.id, preview: promptBookmarkPreview(prompt.text) })),
    ...pendingSends.map((send) => ({ id: send.id, preview: promptBookmarkPreview(send.text) })),
  ], [prompts, pendingSends]);

  // An unloaded older tail is enough reason to mount the navigator: the rail's
  // load arrow is the only discoverable way to reach prompts outside the
  // initial event page when fewer than three prompts are cached.
  // When the bookmark is on for narrow windows only, the rail is its wide-window
  // form, so it keeps that history reachable there even before the third prompt.
  // A package tab with content for this chat shows the icon though its setting is off.
  const promptTabsHaveContent = usePromptTabContent(sessionId ?? null) !== "";
  const showBookmark = prefs.pinLatestPrompt || prefs.promptBookmarkDesktop || promptTabsHaveContent;
  const showNav = prefs.promptNavigator === "on"
    || (prefs.promptNavigator === "auto" && (prompts.length >= 3 || canLoadOlder
      || (prefs.pinLatestPrompt && !prefs.promptBookmarkDesktop && prompts.length > 0)));
  // Regenerate replaces the turn from the user prompt that produced each answer. One forward
  // pass — never a reverse scan per assistant row per streaming render.
  const regenerateSources = useMemo(() => {
    const bySeq = new Map<number, { eventSeq: number; text: string; attachments?: UserMsg["attachments"] }>();
    let lastUserMessage: UserMsg | undefined;
    for (const message of renderedMessages) {
      if (message.kind === "user") lastUserMessage = message;
      else if (message.kind === "github-conflict") lastUserMessage = undefined;
      else if (message.kind === "assistant" && lastUserMessage) {
        bySeq.set(message.eventSeq, {
          eventSeq: lastUserMessage.eventSeq,
          text: lastUserMessage.raw ?? lastUserMessage.text,
          ...(lastUserMessage.attachments?.length ? { attachments: lastUserMessage.attachments } : {}),
        });
      }
    }
    return bySeq;
  }, [derived.epoch, leavingAtSeq, rewoundMessages.length, visibleMessages.length]);
  const turnBroken = turn && (turn.status === "failed" || turn.status === "aborted");
  // A pending switch already points at its target, so the notice goes the
  // moment the user picks another harness, not only once the handoff lands.
  const currentHarnessId = useStore((s) => {
    const session = sessionId ? s.sessions.find((candidate) => candidate.id === sessionId) : undefined;
    return session?.harnessTransition?.targetHarnessId ?? session?.resolvedHarnessId ?? null;
  });
  const transientTurnKey = transientTurnNoticeKey(sessionId, turn ?? null, currentHarnessId);
  const shownTurnKey = useRef<string | null>(null);
  // A rewound prompt is not the one a failed turn would retry.
  const lastPromptBoundary = useMemo(() => model.messages.findLast((message) => !message.undone
    && (message.kind === "user" || message.kind === "github-conflict")), [derived.epoch]);
  const lastUser = lastPromptBoundary?.kind === "user" ? lastPromptBoundary : undefined;
  // Package fences in an answer read the user message that followed it
  // (MarkdownFenceContext.reply). Rows read the store during this render;
  // the effect reaches memoized rows that did not re-render.
  const [fenceReplies] = useState(createConversationReplies);
  // The epoch alone misses appended messages and rewinds; one O(n) pass.
  const replyMap = useMemo(() => followingReplies(model.messages), [derived.epoch, model.messages.length, rewoundMessages.length]);
  fenceReplies.replace(replyMap);
  useLayoutEffect(() => { fenceReplies.notify(); }, [fenceReplies, replyMap]);
  // Ordinary turn failures use the one host-owned transient surface. User
  // aborts are intentional and stay silent (one by another agent chat has its
  // own row, turn-stopped-by-chat); rate limits remain inline because
  // their resume/cancel state outlives a toast.
  useEffect(() => {
    if (companion || !transientTurnKey || !turn || turn.status !== "failed") return;
    const detail = turn.error ? shortMessage(turn.error) : "";
    const message = detail
      ? `${tr("timeline.lastTurnFailed")}: ${detail}`
      : tr("timeline.lastTurnFailed");
    setUiError(
      message,
      lastUser && sessionId ? {
        label: tr("common.retry"),
        run: () => {
          void sendMessage(lastUser.raw ?? lastUser.text, undefined, undefined, {
            targetSessionId: sessionId,
            hiddenUserMessage: true,
            ...(lastUser.attachments?.length ? { attachments: lastUser.attachments } : {}),
          });
        },
      } : null,
      transientTurnKey,
    );
  }, [companion, transientTurnKey, turn, lastUser, sessionId]);
  // Withdraw this session's visible notice once it stops applying (harness
  // switch, new turn). Leaving the session keeps it, as before.
  useEffect(() => {
    const previous = shownTurnKey.current;
    shownTurnKey.current = transientTurnKey;
    if (previous && previous !== transientTurnKey && previous.startsWith(`${sessionId}:`)) dismissUiError(previous);
  }, [transientTurnKey, sessionId]);
  useLayoutEffect(() => {
    // The prompt bookmark follows the focused chat only.
    if (companion) return;
    const el = ref.current;
    // Resolved once and kept while the row stays mounted: this runs on every
    // scroll event, and the lookup walks the whole transcript.
    let cached: HTMLElement | null = null;
    const update = () => {
      if (latestPromptId && !cached?.isConnected) cached = promptRowNode(el, latestPromptId);
      const prompt = latestPromptId ? cached : null;
      if (!el || !prompt) {
        publishPromptVisibility(false);
        return;
      }
      const visibleArea = timelineVisibleArea(el);
      const row = prompt.getBoundingClientRect();
      const visible = row.bottom > visibleArea.top && row.top < visibleArea.bottom;
      publishPromptVisibility(visible);
    };
    update();
    el?.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    const observer = typeof ResizeObserver === "function" && el
      ? new ResizeObserver(update)
      : null;
    if (el && observer) observer.observe(el);
    const chrome = el?.closest<HTMLElement>(".app")?.querySelector<HTMLElement>(".mobile-session-floats");
    if (chrome && observer) observer.observe(chrome);
    const prompt = latestPrompt ? promptRowNode(el, latestPrompt.id) : null;
    if (prompt && observer) observer.observe(prompt);
    return () => {
      el?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      observer?.disconnect();
      publishPromptVisibility(false);
    };
  }, [companion, sessionId, latestPromptId, limit, windowRevision]);

  // Timeline windowing: rows render as a suffix; revealing earlier rows keeps the
  // viewport anchored (scrollTop compensates for the height that appeared
  // above), and a jump to a hidden prompt grows the window first. History that
  // lands above the window — the background backfill after an open on the
  // newest events, a page loaded from the server — is held there: the window
  // keeps its first row, and those rows mount a chunk at a time as the reader
  // scrolls up to them (revealEarlierStep).
  const naturalStart = windowStart(rows.length, limit);
  const committedHead = committedWindow.current?.sessionId === sessionId ? committedWindow.current : null;
  const start = committedHead === null ? naturalStart : heldWindowStart({
    naturalStart,
    // Streaming renders find the head where it stood; only a change above it
    // scans the rows.
    headIndex: rows[committedHead.start]?.id === committedHead.ids[0]
      ? committedHead.start
      : locateWindowHead(rows.map((row) => row.id), committedHead.ids),
    committedStart: committedHead.start,
    held: committedHead.held,
  });
  const windowHeld = start > naturalStart;
  // The window as rendered, held or not: growth and jumps measure from it.
  const windowLimit = rows.length - start;
  const shownRows = start > 0 ? rows.slice(start) : rows;
  useLayoutEffect(() => {
    const before = committedWindow.current;
    if (before !== null && before.sessionId === sessionId) {
      // Diagnostic only (scrollJournal.ts): history landed above the window,
      // or a hold was lost and its rows mounted by themselves.
      if (windowHeld && start > before.start + 1) noteScroll(`history +${start - before.start} rows above, held${touchActive.current ? " under touch" : ""}`);
      else if (before.held && !windowHeld && start < before.start) noteScroll(`hold lost: ${before.start - start} rows mounted above${touchActive.current ? " under touch" : ""}`);
    }
    committedWindow.current = {
      sessionId,
      ids: shownRows.slice(0, TIMELINE_HEAD_KEYS).map((row) => row.id),
      start,
      held: windowHeld,
    };
    if (opening && openingHead.current === null && rows.length > 0) {
      const head = windowStart(rows.length, fullWindow);
      openingHead.current = rows.slice(head, head + TIMELINE_HEAD_KEYS).map((row) => row.id);
    }
  });
  const timelineEventTypes = new Set(listSlots("session.timeline.event").flatMap((item) => {
    const value = item.meta?.eventTypes;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  }));
  // A projected activity group spans many seqs, so a timeline fact inside its
  // range (compaction, harness switch) would otherwise sort after the whole
  // block and pile up at the bottom. Split such groups at the visible facts
  // first; ungrouped mode has no spanning rows and is untouched.
  const visibleTimelineEvents = sessionEvents.filter((event) =>
    timelineEventTypes.has(event.type)
    && !renderedHiddenRanges.some(([from, to]) => event.seq >= from && event.seq < to));
  const spanningRows: Array<SpanningRow<ActivityGroup | RenderMessage>> = shownRows.map((row) =>
    row.kind === "activity"
      ? {
          id: row.id,
          seq: Math.min(...row.items.map((item) => item.eventSeq)),
          endSeq: Math.max(...row.items.map((item) => item.eventSeq)),
          row,
        }
      : { id: row.id, seq: row.eventSeq, row });
  const splitRows = splitRowsAtEvents(
    spanningRows,
    visibleTimelineEvents.map((event) => event.seq),
    (row) => row.kind === "activity" ? row.items : [],
    (item) => item.eventSeq,
    (row, items, index) => row.kind === "activity" ? activityGroup(row.id, items, index) : row,
  );
  const firstShownSeq = splitRows[0]?.seq ?? 0;
  const chronologicalRows = mergeTimelineEntries(
    splitRows.map((entry) => ({
      id: entry.row.kind === "activity" ? entry.row.id : entry.id,
      seq: entry.seq,
      row: entry.row,
    })),
    sessionEvents,
    timelineEventTypes,
    start === 0 ? 0 : firstShownSeq,
    renderedHiddenRanges,
  );
  // Split segments keep the original row id in `entry.id`, so the last one for
  // a given original id holds that row's newest items. Live presentation must
  // target the rendered segment, not the pre-split id.
  const lastSplitId = new Map<string, string>();
  for (const entry of splitRows) {
    const renderedId = entry.row.kind === "activity" ? entry.row.id : entry.id;
    lastSplitId.set(entry.id, renderedId);
  }
  const liveId = (id: string | undefined) => id === undefined ? undefined : lastSplitId.get(id) ?? id;
  const latestRowId = liveId(shownRows[shownRows.length - 1]?.id);
  const latestAssistantId = liveId([...shownRows].reverse().find((row) => row.kind === "assistant")?.id);
  const latestActivity = shownRows.findLast((row) => row.kind === "activity");
  // Every loaded row belongs to a turn that began before them.
  const turnStartSeq = turn?.beforeWindow
    ? 0
    : sessionEvents.findLast((event) => event.type === "turn/started")?.seq;
  // Earlier turns' answers keep their footers while a new turn works.
  const inWorkingTurn = (eventSeq: number) => turnWorking && eventSeq > (turnStartSeq ?? Infinity);
  // A finished turn's footer is its last line: under its last answer, or a row
  // of its own when other rows of the turn follow. An open question keeps the
  // tail, and a package fact logged after the turn's stop is not part of it.
  const inlineFooters = new Set<number>();
  const footerAfter = new Map<string, number>();
  const turnStops = sessionEvents.filter((event) => event.type === "turn/stopped").map((event) => event.seq);
  let footerScan = chronologicalRows.length - 1;
  let stopScan = turnStops.length - 1;
  for (const [seq, { from, until: segmentEnd }] of [...terminalAnswers].reverse()) {
    if (inWorkingTurn(seq)) continue;
    // A turn that began without a prompt works below this one's footer.
    const until = turnWorking ? Math.min(segmentEnd, turnStartSeq ?? segmentEnd) : segmentEnd;
    while (stopScan >= 0 && turnStops[stopScan]! >= until) stopScan -= 1;
    const stoppedAt = (turnStops[stopScan] ?? -1) > seq ? turnStops[stopScan]! : until;
    for (; footerScan >= 0; footerScan -= 1) {
      const entry = chronologicalRows[footerScan]!;
      if (entry.kind === "timeline-event" ? entry.seq < stoppedAt : entry.seq < until && !(entry.row.kind !== "activity" && openQuestion(entry.row))) break;
    }
    const last = chronologicalRows[footerScan];
    if (last === undefined) break;
    if (last.seq < from) continue;
    if (last.kind === "timeline-row" && last.row.kind === "assistant" && last.row.eventSeq === seq) inlineFooters.add(seq);
    else footerAfter.set(last.id, seq);
  }
  // A new turn must not reactivate the previous turn's last block. Use event
  // order, not wall-clock timestamps, which can tie or move backwards.
  const currentActivityId = latestActivity?.kind === "activity"
    && latestActivity.items.some((item) => item.eventSeq > (turnStartSeq ?? Infinity))
      ? latestActivity.id : undefined;
  const currentActivityState: RunSummaryState | undefined = turnWorking
    ? pendingQuestion || pendingPermission || pendingSecret ? "waiting" : "active"
    : turn?.status === "failed" ? "failed"
      : turn?.status === "aborted" ? "cancelled"
        : turn?.status === "stopped" ? "completed" : undefined;
  const renderedCurrentActivityId = liveId(currentActivityId);
  // A reveal activated from the keyboard can unmount its own control (the
  // final Show earlier chunk): focus must then hand off to the
  // named timeline region — never fall to BODY (a11y criteria 6–7).
  const revealHadFocus = useRef(false);
  // The first row before a reveal: rows mounted above it are the prepend.
  const revealFirstRow = useRef<Element | null>(null);
  // This reveal fills a phone's window (fillWindowStep).
  const fillReveal = useRef(false);
  // Render the last `next` rows (never fewer than now): the window's new first
  // row is held, so history that lands later cannot pull more rows in.
  const growWindow = (next: number) => {
    const nextStart = Math.max(0, Math.min(start, rows.length - next));
    committedWindow.current = {
      sessionId,
      ids: rows.slice(nextStart, nextStart + TIMELINE_HEAD_KEYS).map((row) => row.id),
      start: nextStart,
      held: true,
    };
    setLimit((current) => Math.max(current, rows.length - nextStart));
    setWindowRevision((revision) => revision + 1);
  };
  // How many rows must render to show row `index`. One the opening rows leave
  // out brings the whole window with it: it stands among what led to it.
  const limitToShow = (index: number): number => {
    const next = limitToInclude(rows.length, windowLimit, index);
    return opening && next !== windowLimit ? Math.max(next, Math.min(rows.length, fullWindow)) : next;
  };
  // Where a jump lands. A prompt goes where a sent one does: to the top of the
  // reading area, its answer below it, gliding there like any other move. Any
  // other row stands in the middle, with what led to it above; so does one
  // that something else is about to place (`still`).
  const landOn = (el: HTMLElement, node: HTMLElement, still: boolean) => {
    // Rows still held above the view are out of its reach (holdUnderTouch).
    foldTouchHold(el);
    if (still || node.parentElement !== el || !node.matches(".msg.user")) {
      node.scrollIntoView({ block: "center", behavior: "auto" });
      return;
    }
    if (el.scrollHeight - el.clientHeight <= TIMELINE_TAIL_EPSILON) return;
    const from = el.scrollTop + foldLayoutShift(el);
    const now = measureTimeline(el);
    const lead = promptLead({ height: node.offsetHeight, gap: now.gap, reading: now.reading });
    const scroll = promptAnchorScroll({ top: node.offsetTop, inset: now.inset, gap: now.gap, lead });
    moveView(el, timelineReaderPosition({ ...now, anchor: promptAnchor(el, now), scroll }), from);
    setShowJump(timelineHiddenBelow(el) > TIMELINE_TAIL_EPSILON);
  };
  const reveal = (next: number) => {
    const el = ref.current;
    if (el) anchor.current = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight };
    revealFirstRow.current = el?.querySelector(`:scope > :is(${TIMELINE_LIFT_ROW_SELECTOR})`) ?? null;
    const active = document.activeElement;
    revealHadFocus.current = active instanceof Element && active.closest(".timeline-earlier") !== null;
    growWindow(next);
  };
  useLayoutEffect(() => {
    const el = ref.current;
    const a = anchor.current;
    anchor.current = null;
    const byTouch = touchActive.current || touchReader || fillReveal.current;
    fillReveal.current = false;
    if (el && a) {
      // The rows above the reader grew by what was revealed. The reader's
      // anchor row measures it (the extent, when there is none, may include
      // a row that arrived at the tail in the same commit); the follow
      // engine's held geometry moves with it, so a later lift starts from the
      // pixels the reader saw rather than from this unpainted layout.
      //
      // For a reader who scrolls by touch, and on a phone that fills its
      // window before any touch, the rows mount held instead
      // (holdUnderTouch), with or without a finger down right now: this
      // commit can take long enough for the next swipe to have begun,
      // and touch WebKit, which scrolls off the main thread, reports neither
      // that finger nor its scroll until the commit is over. The scroll write
      // would then land in the new gesture and stop it. The hold is folded at
      // a confirmed rest (armTouchRest). For a reader away from the tail the
      // gesture state is re-entered until then; a view that follows goes on
      // following, since the hold leaves every row at its layout offset: with
      // the engine off, a live turn would slide under the composer for as long
      // as each chunk is held, and spring back after it.
      if (byTouch && holdUnderTouch(el)) {
        noteScroll(`reveal rows=${el.childElementCount} held${signedPx(touchHold.current)}${touchActive.current ? " under touch" : ""}`);
        if (!touchActive.current) {
          if (!following.current) {
            touchActive.current = true;
            touchScrolled.current = true;
          }
          armTouchRest();
        }
      } else {
        const folded = foldLayoutShift(el);
        const grown = folded !== 0 ? folded : el.scrollHeight - a.scrollHeight;
        if (folded === 0) absorbLayoutAbove(grown);
        // From where the view is by now: the reader may have scrolled on
        // since the rows were asked for.
        const top = el.scrollTop;
        noteScroll(`reveal rows=${el.childElementCount} lay${signedPx(grown)} st${Math.round(top)}>${Math.round(top + grown)}`
          + `${Math.abs(top - a.scrollTop) >= 1 ? ` moved${signedPx(top - a.scrollTop)}` : ""}`);
        scrollViewTo(el, top + grown);
        expectedScrollTop.current = el.scrollTop;
        lastScrollTop.current = el.scrollTop;
      }
    }
    // Visible rows never move on a prepend; the revealed rows that land in
    // view fade in together, opacity only.
    const firstBefore = revealFirstRow.current;
    revealFirstRow.current = null;
    if (el && a && firstBefore?.parentElement === el && !timelineLiftMotionDisabled()) {
      const area = timelineVisibleArea(el);
      for (let row = firstBefore.previousElementSibling; row; row = row.previousElementSibling) {
        if (!(row instanceof HTMLElement) || typeof row.animate !== "function") continue;
        const rect = row.getBoundingClientRect();
        if (rect.bottom <= area.top) break;
        if (rect.height <= 0 || rect.top >= area.bottom) continue;
        claimTimelineMotion(row);
        row.animate([{ opacity: 0 }, { opacity: 1 }], { duration: PREPEND_FADE_MS, easing: "ease-out" });
      }
    }
    const target = pendingJump.current;
    const still = pendingJumpStill.current;
    pendingJump.current = null;
    pendingJumpStill.current = false;
    if (target) {
      const node = conversationRowNode(el, rows, target);
      if (el && node) landOn(el, node, still);
      if (pendingJumpFocus.current && node) {
        node.tabIndex = -1;
        node.focus({ preventScroll: true });
      }
    }
    pendingJumpFocus.current = false;
    if (revealHadFocus.current) {
      revealHadFocus.current = false;
      // The bar survives a partial reveal and keeps focus itself; only its
      // unmount hands focus to the region (preserving the anchored position).
      if (el && el.querySelector(".timeline-earlier") === null) {
        el.focus({ preventScroll: true });
      }
    }
    if (el) captureReaderAnchor(el);
    // captureReaderAnchor, foldLayoutShift, absorbLayoutAbove, holdUnderTouch
    // and armTouchRest are stable; landOn reads nothing but refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limit, windowRevision]);

  // Scroll-up lazy loading: once every cached row is rendered (start === 0)
  // but older history remains on the server, fetch the next page backward.
  // The prepended events land WITHOUT changing the rendered rows (the window
  // holds its first row); an explicit load then grows the window over all of
  // them via reveal(), whose anchor keeps the viewport pinned to the
  // previously-visible content, while scrolling up reveals them a chunk at a
  // time.
  const [olderBusy, setOlderBusy] = useState(false);
  // A page that failed, or brought nothing, is not asked for again by every
  // scroll step.
  const olderRetryAt = useRef(0);
  const revealAfterLoad = useRef(false);
  useEffect(() => {
    if (!revealAfterLoad.current || start === 0) return;
    revealAfterLoad.current = false;
    reveal(rows.length);
  });
  const loadOlder = useCallback(async (revealAll = true) => {
    if (sessionId === null) return;
    setOlderBusy(true);
    let loaded = false;
    try {
      revealAfterLoad.current = revealAll;
      loaded = await loadOlderEvents(sessionId);
      if (!loaded) revealAfterLoad.current = false;
    } finally {
      if (!loaded) olderRetryAt.current = Date.now() + OLDER_RETRY_MS;
      setOlderBusy(false);
    }
  }, [sessionId]);
  // Scrolling up toward the window's first row reveals the rows held above
  // it a chunk at a time, some screens before the reader reaches them (a page
  // the server sent lands held too, see onScroll). A finger and its glide are
  // left alone, and the gesture's rest runs it (releaseTouch). Only a glide
  // about to run into the first row gets its next rows at once: they mount
  // held, out of its reach, and stand there the moment it has stopped. A
  // phone's window that is still filling brings its own (fillWindowStep).
  revealEarlierStep.current = () => {
    const el = ref.current;
    if (!el || start === 0 || el.clientHeight <= 0 || anchor.current !== null) return;
    if (screensAbove(el) > (following.current || opening ? 1 : TIMELINE_AHEAD_SCREENS)) return;
    if (touchActive.current && (touchY.current !== null || el.scrollTop > el.clientHeight * 2)) return;
    reveal(grownLimit(rows.length, windowLimit, TIMELINE_AUTO_CHUNK));
  };
  useEffect(() => {
    if (start > 0) revealEarlierSoon();
  });
  // The rest of a phone's window, a chunk at a time, once the chat is on
  // screen: never behind the launch veil, under a finger or a running lift.
  // It ends on the row the whole window would have opened on, so history that
  // landed above since stays held as in any window.
  fillWindowStep.current = () => {
    const el = ref.current;
    if (!el || el.clientHeight <= 0 || document.documentElement.hasAttribute("data-launch")) return;
    if (touchActive.current || touchHold.current !== 0 || anchor.current !== null || timelineLiftRunning(el)) return;
    const head = locateWindowHead(rows.map((row) => row.id), openingHead.current ?? []) ?? start;
    const target = Math.max(head, windowStart(rows.length, fullWindow));
    const next = Math.max(target, start - TIMELINE_AUTO_CHUNK);
    if (next < start) {
      fillReveal.current = true;
      reveal(rows.length - next);
    }
    if (next > target) return;
    setOpening(false);
    setLimit((current) => Math.max(current, fullWindow));
  };
  const filling = opening && rows.length > 0;
  useEffect(() => {
    if (!filling) return;
    const timer = setInterval(() => fillWindowStep.current(), TIMELINE_FILL_MS);
    return () => clearInterval(timer);
  }, [filling, sessionId]);
  useEffect(() => () => {
    if (revealEarlierTimer.current !== null) clearTimeout(revealEarlierTimer.current);
  }, []);

  // Reapply the stored stable anchor once its row exists: grow the window to
  // include it if needed, then align the row to the remembered usable-edge
  // offset (timelineAnchor.ts owns the inset invariant). Runs every commit
  // but is a no-op unless a restore is pending.
  useLayoutEffect(() => {
    const a = restoreRef.current;
    const el = ref.current;
    if (a === null || a.id === null || el === null) return;
    const node = el.querySelector(`[data-msg-id="${a.id}"]`);
    if (node === null) {
      const index = rows.findIndex((r) => r.kind !== "activity" && r.id === a.id);
      if (index >= 0) {
        const next = limitToShow(index);
        if (next !== windowLimit) {
          growWindow(next);
          return; // retry after the window grows
        }
      }
      // Initial hydration is a newest-first window. An older saved anchor can
      // be absent until background backfill lands, so retain it while the
      // server still advertises earlier canonical events. Once its row is
      // known to be gone there is no reading position left: the chat rests on
      // its newest messages instead of wherever the scroller happened to be.
      if (rows.length > 0 && !canLoadOlder) {
        restoreRef.current = null;
        takeTail();
        settleView(true);
      }
      return;
    }
    // Rows still held above the view are out of its reach (holdUnderTouch).
    foldTouchHold(el);
    const restoreDelta = restoreScrollDelta(el, node, a);
    // Too little above it on a phone's opening rows: it could not stand where
    // it stood, or the next rows would be asked for at once.
    if (opening && start > 0 && el.scrollTop + restoreDelta <= el.clientHeight) {
      const next = limitToShow(Math.max(0, rows.length - fullWindow));
      if (next !== windowLimit) {
        growWindow(next);
        return; // retry after the window grows
      }
    }
    restoreRef.current = null;
    if (Math.abs(restoreDelta) >= 16) noteScroll(`restore saved row st${signedPx(restoreDelta)}${touchActive.current ? " under touch" : ""}`);
    scrollViewTo(el, el.scrollTop + restoreDelta);
    captureReaderAnchor(el);
  });
  const jump = (id: string, opts?: JumpOptions) => {
    stopFollowing();
    const index = rows.findIndex((r) => r.kind !== "activity" && r.id === id);
    const next = limitToShow(index);
    if (next !== windowLimit) {
      pendingJump.current = id;
      pendingJumpFocus.current = opts?.focus === true;
      pendingJumpStill.current = opts?.still === true;
      growWindow(next);
      return;
    }
    const node = conversationRowNode(ref.current, rows, id);
    if (ref.current && node) landOn(ref.current, node, opts?.still === true);
    if (ref.current) captureReaderAnchor(ref.current);
    if (opts?.focus && node) {
      node.tabIndex = -1;
      node.focus({ preventScroll: true });
    }
  };
  jumpRef.current = jump;
  const revealTargetIndex = externalReveal === null ? -1 : rows.findIndex((row) =>
    row.kind !== "activity" && row.eventSeq === externalReveal.eventSeq);
  // A chat just opened has no events yet: that is not "the message is gone". The
  // request's own timeout ends the wait if its history never arrives.
  const revealHistoryLoaded = useStore((s) => sessionId !== null && s.events[sessionId] !== undefined);
  useLayoutEffect(() => {
    const request = externalReveal;
    if (!request) return;
    if (!request.current() || request.sessionId !== sessionId) {
      request.finish(false);
      setExternalReveal(null);
      return;
    }
    if (revealTargetIndex < 0) {
      if (revealHistoryLoaded && !canLoadOlder) { request.finish(false); setExternalReveal(null); }
      return;
    }
    const next = limitToShow(revealTargetIndex);
    if (next !== windowLimit) { growWindow(next); return; }
    const target = rows[revealTargetIndex]!;
    const node = conversationRowNode(ref.current, rows, target.id);
    if (!node) { request.finish(false); setExternalReveal(null); return; }
    jumpRef.current?.(target.id, { focus: request.focus, still: request.passage !== undefined });
    if (request.passage) landOnPassage(node, request.passage);
    request.finish(true);
    setExternalReveal(null);
    // growWindow reads this render's window; the deps above change with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalReveal, revealTargetIndex, canLoadOlder, revealHistoryLoaded, sessionId, rows.length, windowLimit]);
  useEffect(() => {
    const request = externalReveal;
    if (!request || !request.current() || request.sessionId !== sessionId
      || revealTargetIndex >= 0 || !canLoadOlder || revealLoadInFlight.current) return;
    revealLoadInFlight.current = request;
    void loadOlderEvents(sessionId, 2000)
      .then(async (loaded) => {
        // Background backfill can already own a page. Wait briefly before
        // retrying, rather than polling that shared lock in a tight loop.
        if (!loaded && request.current()) await new Promise<void>((resolve) => setTimeout(resolve, 50));
      })
      .catch(() => { request.finish(false); })
      .finally(() => {
        if (revealLoadInFlight.current === request) revealLoadInFlight.current = null;
        if (externalRevealRef.current?.current()) setRevealLoadEpoch((epoch) => epoch + 1);
      });
  }, [externalReveal, revealTargetIndex, canLoadOlder, sessionId, rows.length, revealLoadEpoch]);
  const bookmarkRows = useRef(rows);
  bookmarkRows.current = rows;
  const requestBookmarkJump = async (target: PromptBookmarkTarget) => {
    const generation = ++bookmarkJumpGeneration.current;
    stopFollowing();
    const cached = () => bookmarkRows.current.some((row) => row.kind !== "activity" && row.id === target.id)
      || promptRowNode(ref.current, target.id) !== null;
    const stored = () => sessionId !== null && getState().events[sessionId]?.some((event) => event.id === target.id);
    while (!cached() && !stored()) {
      if (!sessionId || generation !== bookmarkJumpGeneration.current || oldestSeq(sessionId) <= 1) {
        throw new Error("Prompt is no longer available");
      }
      // Preserve a contiguous canonical tail. Fetch only back to the selected
      // sequence, in bounded chunks, instead of hydrating the whole session.
      const distance = target.seq === undefined ? 2000 : oldestSeq(sessionId) - target.seq;
      if (distance <= 0 || !await loadOlderEvents(sessionId, Math.min(2000, distance))) {
        throw new Error("Prompt history could not be loaded");
      }
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    if (generation !== bookmarkJumpGeneration.current) throw new Error("Prompt navigation cancelled");
    if (sessionId && stored() && !reduceSessionModel(sessionId, getState().events[sessionId]!).messages
      .some((message) => message.kind === "user" && message.id === target.id && !message.undone)) {
      throw new Error("Prompt is no longer available");
    }
    await new Promise<void>((resolve, reject) => {
      bookmarkRequest.current = { generation, resolve, reject };
      setBookmarkJumpId(target.id);
    });
  };
  // Hydration and React painting have different clocks. Hand off the jump
  // only after the selected row belongs to the committed timeline model.
  useLayoutEffect(() => {
    const request = bookmarkRequest.current;
    if (!request || !bookmarkJumpId) return;
    if (request.generation !== bookmarkJumpGeneration.current) {
      request.reject(new Error("Prompt navigation cancelled"));
    } else if (bookmarkRows.current.some((row) => row.kind !== "activity" && row.id === bookmarkJumpId)
      || promptRowNode(ref.current, bookmarkJumpId)) {
      jumpRef.current?.(bookmarkJumpId, { focus: true });
      request.resolve();
    } else return;
    bookmarkRequest.current = null;
    setBookmarkJumpId(null);
  });

  // Jump to latest (§2.4): scroll to the true final surface (error/retry and
  // turn footer included — they precede the tail clearance), mark follow mode
  // active, and hand focus to the latest message container since this control
  // unmounts. Appends no event.
  const jumpToLatest = () => {
    const el = ref.current;
    if (!el) return;
    askPassed.current = el.querySelector<HTMLElement>(":scope > .question-open")?.dataset.msgId ?? null;
    takeTail();
    settleView(true);
    const msgs = el.querySelectorAll<HTMLElement>(":scope > .msg");
    const target = msgs[msgs.length - 1] ?? el;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  };
  // An open question is a row of the conversation, so the jump is the way
  // back to it; permission and secret cards pin themselves to the tail.
  const latestReveal = showJump && !pendingPermission && !pendingSecret ? (
    <div className="timeline-reveal">
      <button className={`jump-latest${model.turn?.status === "working" ? " agent-working" : ""}`} aria-label={JUMP_TO_LATEST_NAME} title={JUMP_TO_LATEST_NAME} onClick={jumpToLatest}>
        ↓
      </button>
    </div>
  ) : null;
  // Revert and edit: only the clicked control shows pending; nothing moves or
  // fades before the server confirms. With motion on, the confirmation plays
  // the choreography (see the revert layout effects) and the draft waits for
  // its glide; motion off applies both in the confirming commit.
  // `files`: "restore" also puts back what the cut turns changed on disk,
  // "keep" records the person chose the conversation only. `quiet` lets the
  // files dialog own a failure instead of the timeline notice.
  const performRewind = useCallback((
    message: UserMsg | QuestionMsg,
    atSeq: number,
    files?: "restore" | "keep",
    quiet = false,
  ): Promise<SessionEvent | null> => {
    if (!sessionId) return Promise.resolve(null);
    revertPendingRef.current = sessionId;
    setRevertPendingSession(sessionId);
    revertDraft.current = null;
    if (!timelineLiftMotionDisabled()) {
      setRevertChoreography({ sessionId, atSeq, markerSeq: null, phase: "confirming" });
    }
    return api.rewind(sessionId, atSeq, files ? { files } : undefined).then((marker) => {
      const draft: RewindDraft = message.kind === "question"
        ? {
            sessionId,
            markerSeq: marker.seq,
            atSeq,
            text: questionAnswerDraft(normalizeQuestions(message.questions), (message.answers ?? {}) as AnswerMap),
          }
        : {
            sessionId,
            markerSeq: marker.seq,
            atSeq,
            text: message.raw ?? message.text,
            ...(message.attachments && message.attachments.length > 0
              ? { attachments: message.attachments }
              : {}),
          };
      const exit = revertExitRef.current;
      const choreographed = exit !== null && exit.sessionId === sessionId && exit.atSeq === atSeq;
      if (choreographed) revertDraft.current = draft;
      applyEvent(marker); // WS re-delivery dedupes by seq
      if (!choreographed) applyRewindDraftRef.current(draft);
      return marker;
    }).catch((err) => {
      const exit = revertExitRef.current;
      if (exit?.phase === "confirming" && exit.sessionId === sessionId && exit.atSeq === atSeq) {
        setRevertChoreography(null);
      }
      revertDraft.current = null;
      if (quiet) throw err;
      const text = mutationErrorMessage("revert", err);
      announce(text, { role: "user", eventSeq: atSeq });
      setUiError(text);
      return null;
    }).finally(() => {
      if (revertPendingRef.current === sessionId) {
        revertPendingRef.current = null;
        setRevertPendingSession(null);
      }
    });
    // setRevertChoreography only touches a ref and a state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, announce]);
  // The files dialog: open only when a rollback would change files on disk.
  const [filesDialog, setFilesDialog] = useState<{
    sessionId: string;
    message: UserMsg;
    atSeq: number;
    preview: RewindFilesPreview;
    phase: RewindFilesPhase;
    error: string | null;
  } | null>(null);
  const filesInvokerRef = useRef<HTMLElement | null>(null);
  const revert = useCallback((message: UserMsg | QuestionMsg) => {
    if (!sessionId) return;
    if (revertPendingRef.current === sessionId) return;
    // A question keeps its place; the cut starts at the person's answer.
    const atSeq = message.kind === "question" ? message.answeredSeq : message.eventSeq;
    if (atSeq === undefined) return;
    // An answer sits inside the turn that asked: its files cannot be split.
    if (message.kind === "question") { void performRewind(message, atSeq); return; }
    const source = sessionId;
    filesInvokerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    revertPendingRef.current = source;
    setRevertPendingSession(source);
    // An older server (or a failed preview) keeps the conversation-only
    // rollback it always had.
    const previewing: Promise<RewindFilesPreview | null> = typeof api.previewRewindFiles === "function"
      ? api.previewRewindFiles(source, atSeq).catch(() => null)
      : Promise.resolve(null);
    void previewing.then((preview) => {
      if (revertPendingRef.current === source) {
        revertPendingRef.current = null;
        setRevertPendingSession(null);
      }
      if (preview?.available && preview.restore.length > 0) {
        setFilesDialog({ sessionId: source, message, atSeq, preview, phase: "idle", error: null });
        return;
      }
      // Nothing on disk would change: the instant rollback it always was. A
      // rollback that leaves changed files behind still records why.
      const recordWhy = preview !== null && !preview.turnRunning
        && (preview.keep.length > 0 || preview.reason === "branch-changed");
      void performRewind(message, atSeq, recordWhy ? "restore" : undefined);
    });
  }, [sessionId, performRewind]);
  const runFilesRollback = (dialog: NonNullable<typeof filesDialog>, attempt = 0) => {
    setFilesDialog({ ...dialog, phase: "applying", error: null });
    void performRewind(dialog.message, dialog.atSeq, "restore", true).then((marker) => {
      setFilesDialog(null);
      const files = (marker?.data as { files?: RewindFilesOutcome } | undefined)?.files;
      if (files?.mode === "restored") announce(tr("timeline.rewindFiles.done", { count: files.restored }));
    }).catch((err: unknown) => {
      // The stop the person asked for may still be settling on the server.
      if (attempt < 3 && (err as { code?: unknown } | null)?.code === "conflict" && dialog.preview.turnRunning) {
        window.setTimeout(() => runFilesRollback(dialog, attempt + 1), 500);
        return;
      }
      setFilesDialog((current) => current && { ...current, phase: "idle", error: tr("timeline.rewindFiles.error") });
    });
  };
  const confirmFilesRollback = () => {
    const dialog = filesDialog;
    if (!dialog || dialog.phase !== "idle") return;
    if (dialog.preview.turnRunning && turnWorking) {
      // Files are written only after the turn has really stopped.
      setFilesDialog({ ...dialog, phase: "stopping", error: null });
      void api.abort(dialog.sessionId, "timeline").catch(() => undefined);
      return;
    }
    runFilesRollback(dialog);
  };
  const conversationOnlyRollback = () => {
    const dialog = filesDialog;
    if (!dialog || dialog.phase !== "idle") return;
    setFilesDialog({ ...dialog, phase: "applying", error: null });
    void performRewind(dialog.message, dialog.atSeq, "keep", true).then(() => setFilesDialog(null)).catch(() => {
      setFilesDialog((current) => current && { ...current, phase: "idle", error: tr("timeline.rewindFiles.error") });
    });
  };
  const filesDialogRef = useRef(filesDialog);
  filesDialogRef.current = filesDialog;
  const filesDialogStopping = filesDialog?.phase === "stopping";
  useEffect(() => {
    if (!filesDialogStopping) return;
    if (!turnWorking) {
      const current = filesDialogRef.current;
      if (current?.phase === "stopping") runFilesRollback(current);
      return;
    }
    const timer = window.setTimeout(() => {
      setFilesDialog((current) => current?.phase === "stopping"
        ? { ...current, phase: "idle", error: tr("timeline.rewindFiles.stopTimeout") }
        : current);
    }, 30_000);
    return () => window.clearTimeout(timer);
    // runFilesRollback reads only setters and the dialog it is given.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filesDialogStopping, turnWorking]);
  // A dialog belongs to the chat it was opened for.
  useEffect(() => {
    setFilesDialog((current) => current && current.sessionId !== sessionId ? null : current);
  }, [sessionId]);
  // Fork and edit: navigation happens only after the child is published; a
  // failure keeps the source selected with a bounded explanation (spec).
  const fork = useCallback((message: UserMsg) => {
    if (!sessionId) return;
    void forkSession(sessionId, message.eventSeq).catch((err) => {
      const text = mutationErrorMessage("fork", err);
      announce(text, { role: "user", eventSeq: message.eventSeq });
      setUiError(text);
    });
  }, [sessionId, announce]);
  // Restore original timeline. An untouched seed is cleared silently; an
  // edited draft asks first, inline in the marker (both outcomes named).
  // Focus lands on the invoking control when it survives, otherwise on the
  // restored target's Revert action — never on BODY.
  const [confirmRestore, setConfirmRestore] = useState(false);
  // Restored files edited since the rollback: restore asks before leaving them.
  const [filesRestoreAsk, setFilesRestoreAsk] = useState<number | null>(null);
  const rewindMarkerSeq = model.rewind?.markerSeq;
  const rewindMarkerSeqRef = useRef(rewindMarkerSeq);
  rewindMarkerSeqRef.current = rewindMarkerSeq;
  const markerFiles = model.rewind?.files ? rewindMarkerFilesLabel(model.rewind.files) : undefined;
  // A confirmation belongs to one marker; a new or resolved rewind drops it.
  useEffect(() => { setConfirmRestore(false); setFilesRestoreAsk(null); }, [rewindMarkerSeq]);
  const restore = (opts?: { confirmed?: boolean; filesConfirmed?: boolean; invoker?: HTMLElement | null }) => {
    if (!sessionId || !model.rewind) return;
    const draftState = draftStateOf(loadSeedRecord(sessionId), loadDraft(sessionId));
    if (draftState === "edited" && !opts?.confirmed) {
      setConfirmRestore(true);
      return;
    }
    // One question at a time: the draft first, then files changed since.
    const rolledFiles = model.rewind.files;
    if (rolledFiles?.mode === "restored" && rolledFiles.restored > 0 && !opts?.filesConfirmed) {
      const markerSeq = model.rewind.markerSeq;
      const previewing = typeof api.previewRewindRestore === "function"
        ? api.previewRewindRestore(sessionId).catch(() => null)
        : Promise.resolve(null);
      void previewing.then((preview) => {
        // The marker may have been resolved (or replaced) meanwhile.
        if (markerSeq !== rewindMarkerSeqRef.current) return;
        if (preview && preview.keep.length > 0) {
          setConfirmRestore(false);
          setFilesRestoreAsk(preview.keep.length);
          return;
        }
        restore({ ...opts, confirmed: true, filesConfirmed: true });
      });
      return;
    }
    const atSeq = model.rewind.atSeq;
    const invoker = opts?.invoker ?? null;
    if (ref.current) beginRestoreMotion(sessionId, atSeq, ref.current);
    void api.clearRewind(sessionId).then((cleared) => {
      applyEvent(cleared);
      discardComposerSeed(sessionId);
      requestComposerReplace("");
      setConfirmRestore(false);
      setFilesRestoreAsk(null);
      const restoredFiles = (cleared.data as { files?: { restored?: number } } | undefined)?.files?.restored;
      announce(restoredFiles
        ? tr("timeline.restoreFilesDone", { count: restoredFiles })
        : tr("timeline.originalTimelineRestored"));
      requestAnimationFrame(() => {
        if (invoker && document.contains(invoker)) { invoker.focus({ preventScroll: true }); return; }
        const el = ref.current;
        // The restored prompt itself takes focus: it is announced as the
        // message it is, and no action tooltip pops up over the transcript.
        const row = el?.querySelector<HTMLElement>(`:scope > .msg.user[data-message-seq="${atSeq}"]`);
        if (row) {
          row.tabIndex = -1;
          row.focus({ preventScroll: true });
          return;
        }
        const target = el?.querySelector<HTMLElement>(`[data-revert-seq="${atSeq}"]`)
          ?? el?.querySelector<HTMLElement>(`[data-actions-seq="${atSeq}"]`);
        if (target) { target.focus({ preventScroll: true }); return; }
        if (el) { el.focus({ preventScroll: true }); }
      });
    }).catch((err) => {
      cancelRewindMotion(sessionId, atSeq);
      const text = mutationErrorMessage("restore", err);
      announce(text);
      setUiError(text);
    });
  };

  // Bounded, already-reduced summary for the timeline before/after hosts —
  // contributions never receive live events or a mutable model reference.
  // Pending approvals/secrets belong here: permissions and secure-safe render
  // in `session.timeline.after` from this context, not from a live store.
  const slotSummary = timelineAfterSlotContext({
    sessionId,
    projectId,
    messageCount: model.messages.length,
    promptCount: prompts.length,
    turnStatus: turn?.status ?? null,
    latestPromptAt: lastUser?.time ?? 0,
    privateAmongOthers: !!session && chatAmongOthers(session) && session.sharing?.shared !== true,
    permissions: model.permissions,
    secrets: model.secrets,
  });

  // One timeline, one scroll root (§2.1): the shell stacks the reserved
  // utility region, the single `.timeline` scrollport, and the reserved
  // latest-reveal region as normal-flow siblings. Absolute siblings of the
  // scroller live in `.timeline-viewport`: the prompt rail in the right
  // gutter, and the clipped live-action layer so flight cannot grow
  // scrollHeight.
  return (
    <PersonSelection.Provider value={personSelection}>
    <PersonNames.Provider value={personNames}>
    <PersonTones.Provider value={personTones}>
    <ConversationRepliesContext.Provider value={fenceReplies}>
    <div className="timeline-shell">
      <div className="timeline-viewport" data-private="">
      <div
        className="timeline"
        role="region"
        aria-label={tr("timeline.conversationTimeline")}
        tabIndex={-1}
        ref={ref}
        onScroll={onScroll}
        onWheelCapture={(event) => {
          // Trackpad pinch zoom and a predominantly horizontal gesture are
          // viewport/content actions, not a request to leave tail follow.
          if (event.ctrlKey || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
          if (event.deltaY < 0) stopFollowing(true);
          else if (event.deltaY > 0) noteReaderIntent("toward-tail");
        }}
        onKeyDownCapture={(event) => {
          const target = event.target as HTMLElement;
          if (target.matches("input, textarea, select, [contenteditable=true]")) return;
          const towardHistory = event.key === "ArrowUp"
            || event.key === "PageUp"
            || event.key === "Home"
            || ((event.key === " " || event.key === "Spacebar") && event.shiftKey)
            || (event.metaKey && event.key === "ArrowUp");
          const towardTail = event.key === "ArrowDown"
            || event.key === "PageDown"
            || event.key === "End"
            || ((event.key === " " || event.key === "Spacebar") && !event.shiftKey)
            || (event.metaKey && event.key === "ArrowDown");
          if (towardHistory) stopFollowing(true);
          else if (towardTail) noteReaderIntent("toward-tail");
        }}
        onPointerDownCapture={(event) => {
          const el = event.currentTarget;
          const rect = el.getBoundingClientRect();
          const direction = getComputedStyle(el).direction;
          const gutter = Math.max(12, el.offsetWidth - el.clientWidth);
          const inScrollbar = direction === "rtl"
            ? event.clientX <= rect.left + gutter
            : event.clientX >= rect.right - gutter;
          scrollbarPointer.current = event.button === 1
            || (event.button === 0 && inScrollbar && el.scrollHeight > el.clientHeight);
        }}
        onPointerUpCapture={() => { scrollbarPointer.current = false; }}
        onClickCapture={(event) => holdForDisclosure(event.target)}
        onPointerCancelCapture={() => { scrollbarPointer.current = false; }}
        onTouchStartCapture={(event) => {
          touchActive.current = true;
          if (touchRestTimer.current !== null) {
            clearTimeout(touchRestTimer.current);
            touchRestTimer.current = null;
          }
          touchScrolled.current = false;
          touchY.current = event.touches[0]?.clientY ?? null;
          touchFrom.current = touchY.current;
          // The touched node can unmount mid-gesture (a live line re-keys
          // under the finger); its end events then never reach the
          // timeline, so the document hears them too.
          if (touchEndCleanup.current === null && typeof document !== "undefined") {
            const end = (touchEvent: TouchEvent) => { if (touchEvent.touches.length === 0) finishTouchScroll(touchEvent.changedTouches?.[0]); };
            document.addEventListener("touchend", end, true);
            document.addEventListener("touchcancel", end, true);
            touchEndCleanup.current = () => {
              document.removeEventListener("touchend", end, true);
              document.removeEventListener("touchcancel", end, true);
            };
          }
        }}
        onTouchMoveCapture={(event) => {
          const y = event.touches[0]?.clientY;
          if (touchY.current !== null && y !== undefined) {
            const deltaY = y - touchY.current;
            // Ignore tap jitter, but accumulate it against the last accepted
            // sample so a slow deliberate drag still wins after a few pixels.
            if (deltaY > 2) {
              stopFollowing(true);
              touchY.current = y;
            } else if (deltaY < -2) {
              noteReaderIntent("toward-tail");
              touchY.current = y;
            }
          }
        }}
        onTouchEndCapture={(event) => { if (event.touches.length === 0) finishTouchScroll(event.changedTouches?.[0]); }}
        onTouchCancelCapture={(event) => { if (event.touches.length === 0) finishTouchScroll(event.changedTouches?.[0]); }}
      >
        <SlotHost slot="session.timeline.before" context={slotSummary} customizable />
        {model.messages.length === 0 && !model.workflowRun && pendingSends.length === 0 && pendingPeople.length === 0 && startingPrompts.length === 0 && !model.startFailure && !draftSeed && (
          <div className="empty">
            <div>{emptyCopy}</div>
          </div>
        )}
        {/* One stable host while earlier history exists: its button swaps
            between Show earlier / Load earlier / busy in place (same element,
            focus kept), and its arrival or removal moves no visible row. */}
        {(start > 0 || canLoadOlder) && (
          <div className="timeline-earlier">
            {start > 0 ? (
              <Button size="sm" onClick={() => reveal(grownLimit(rows.length, windowLimit))}>
                {tr("timeline.show")}{" "}{Math.min(TIMELINE_CHUNK, start)} {tr("timeline.earlier")}</Button>
            ) : (
              <Button size="sm" busy={olderBusy} onClick={() => void loadOlder()}>
                {olderBusy ? tr("timeline.loadingEarlierHistory") : tr("timeline.loadEarlierHistory")}</Button>
            )}
          </div>
        )}
        {draftSeed && (
          <SessionSeedPreview key="draft-seed" role={draftSeed.role} text={draftSeed.text} id="draft-seed" />
        )}
        {chronologicalRows.flatMap((entry, index) => {
          const footerSeq = footerAfter.get(entry.id);
          const closed = footerSeq === undefined ? undefined : terminalAnswers.get(footerSeq);
          const footer = closed && (
            <TurnFooterRow
              key={`turn-footer-${closed.answer.id}`}
              rev={closed.answer.rev ?? 0}
              m={closed.answer}
              leaving={leavingAtSeq !== null && entry.seq >= leavingAtSeq}
              announce={announce}
              turn={closed.until === Infinity && turn?.status !== "working" ? turn : undefined}
              segmentStartedAt={closed.openAt}
              regeneratePrompt={regenerateSources.get(closed.answer.eventSeq)}
              turnFrom={closed.from}
              turnUntil={closed.until}
            />
          );
          const withFooter = (row: ReactNode) => footer ? [row, footer] : [row];
          if (entry.kind === "timeline-event") {
            return withFooter(<SlotHost
              key={entry.id}
              slot="session.timeline.event"
              context={{ ...slotSummary, event: entry.event }}
            />);
          }
          const r = entry.row;
          // A confirmed revert's cut fades out in place: same key, same DOM.
          const leaving = leavingAtSeq !== null && entry.seq >= leavingAtSeq;
          return withFooter(r.kind === "activity"
            ? <ActivityRow
                key={r.id}
                rev={activityRev(r)}
                g={r}
                subagents={model.subagents}
                state={r.id === renderedCurrentActivityId ? currentActivityState : undefined}
                entering={r.id === latestRowId}
                leaving={leaving}
                livePresentation={turnWorking && r.id === renderedCurrentActivityId}
                // The live block names its step in progress while nothing
                // follows it; every row renders the moment it arrives.
                ticking={turnWorking && r.id === renderedCurrentActivityId && r.id === latestRowId}
                sessionId={sessionId}
                resourceContext={resourceContext}
              />
            : (
              <MessageRow
                key={r.id}
                rev={r.rev ?? 0}
                m={r}
                leaving={leaving}
                answerLeaving={leavingAtSeq !== null && r.kind === "question" && r.answeredSeq !== undefined
                  && r.answeredSeq >= leavingAtSeq}
                plan={r.kind === "assistant" && r.id === latestAssistantId && model.tasks ? model.tasks : undefined}
                regeneratePrompt={r.kind === "assistant" ? regenerateSources.get(r.eventSeq) : undefined}
                turn={r.kind === "assistant" && r.id === latestAssistantId && turn?.status !== "working" ? turn : undefined}
                // The latest assistant row of a working turn owns the live
                // thinking state; every row displays the received text directly.
                // A new turn must not revive a partial answer an earlier one left.
                live={r.kind === "assistant" && turnWorking && r.id === latestAssistantId
                  && (r.finalized || r.eventSeq > (turnStartSeq ?? -1))}
                entering={r.id === latestRowId}
                terminal={r.kind === "assistant" && inlineFooters.has(r.eventSeq)}
                progress={r.kind === "assistant" && !askedTexts.has(r.id) && nextRowIsActivity(chronologicalRows, index)}
                 segmentStartedAt={r.kind === "assistant" ? terminalAnswers.get(r.eventSeq)?.openAt : undefined}
                turnFrom={r.kind === "assistant" ? terminalAnswers.get(r.eventSeq)?.from : undefined}
                turnUntil={r.kind === "assistant" ? terminalAnswers.get(r.eventSeq)?.until : undefined}
                 announce={announce}
                 onRevert={revert}
                canContinue={r.kind === "notice" && (r.topic === "turn-incomplete" || r.topic === "turn-stopped-by-chat") && r.id === latestRowId
                  && !turnInProgress && pendingSends.length === 0}

                onFork={fork}
                revert={revertOk}
                fork={forkOk}
                sessionId={sessionId}
                resourceContext={resourceContext}
                turnFiles={r.kind === "assistant" ? turnFilesBySeq.get(r.eventSeq) : undefined}
              />
            ));
        })}
        {/* The cut point of an active rewind sits at the end of the retained
            prefix. The confirmed exit/glide owns marker timing; a replacement
            prompt still removes it in the same commit as its optimistic echo. */}
        {model.rewind && pendingSends.length === 0 && !suppressRewindMarker && (
          <RewindMarker
            key={model.rewind.markerSeq}
            running={rewindRunning}
            confirming={confirmRestore}
            canPeek={rewoundRows.length > 0}
            {...(markerFiles ? { files: markerFiles } : {})}
            filesConfirm={filesRestoreAsk}
            onRestore={(invoker) => restore({ invoker })}
            onConfirmRestore={(invoker) => restore({ confirmed: true, invoker })}
            onKeepEditing={() => {
              setConfirmRestore(false);
              focusComposer();
            }}
            onConfirmFilesRestore={(invoker) => restore({ confirmed: true, filesConfirmed: true, invoker })}
            onCancelFilesRestore={() => setFilesRestoreAsk(null)}
            renderRewound={() => rewoundRows.map(renderRewindRow)}
          />
        )}
        {startingPrompts.map((send) => <PendingPrompt key={send.id} send={send} />)}
        {pendingSends.map((send) => <PendingPrompt key={send.id} send={send} />)}
        {model.startFailure && pendingSends.length === 0 && (
          <Notice tone="error" className="timeline-start-failed" role="alert" heading={tr("timeline.startFailed")}>
            {startFailureText(model.startFailure)}
          </Notice>
        )}
        {turnBroken && turn.status === "failed" && turn.limit && sessionId && (
          <RateLimitNotice sessionId={sessionId} limit={turn.limit} turnError={turn.error} />
        )}
        {session?.paused && sessionId && !companion && pendingSends.length === 0 && (
          <PausedNotice sessionId={sessionId} />
        )}
        <div className="msg-live sr-only" role="status" aria-live="polite">{liveText}</div>
        <SlotHost slot="session.timeline.after" context={slotSummary} customizable />
        <div className="timeline-extent-floor" aria-hidden="true" />
      </div>
      {showBookmark && sessionId && (latestPrompt || canLoadOlder) && (
        <PromptBookmark
          key={`${spaceId ?? "none"}:${sessionId}`}
          sessionId={sessionId}
          spaceId={spaceId}
          revision={`${latestPromptId ?? "none"}:${model.rewind?.markerSeq ?? "none"}`}
          prompt={latestPrompt}
          mode={prefs.promptBookmarkMovable ? "movable" : "island"}
          sections={bookmarkSections}
          scrollerRef={ref}
          narrow={prefs.pinLatestPrompt || promptTabsHaveContent}
          wide={prefs.promptBookmarkDesktop || promptTabsHaveContent}
          onJump={requestBookmarkJump}
          readingPosition={() => (ref.current ? readingPositionIn(ref.current, timelineVisibleArea(ref.current)) : null)}
          onCancelJump={() => {
            bookmarkJumpGeneration.current += 1;
            bookmarkRequest.current?.reject(new Error("Prompt navigation cancelled"));
            bookmarkRequest.current = null;
            setBookmarkJumpId(null);
          }}
        />
      )}
      {showNav && (
        <PromptNavigator
          prompts={prompts}
          side={prefs.promptNavigatorSide}
          onJump={jump}
          containerRef={ref}
          canLoadOlder={canLoadOlder}
          olderBusy={olderBusy}
          onLoadOlder={() => void loadOlder()}
        />
      )}
      {latestReveal && (latestRevealTarget ? createPortal(latestReveal, latestRevealTarget) : latestReveal)}
      <RewindFilesDialog
        preview={filesDialog?.preview ?? null}
        phase={filesDialog?.phase ?? "idle"}
        error={filesDialog?.error ?? null}
        onRestore={confirmFilesRollback}
        onConversationOnly={conversationOnlyRollback}
        onClose={() => setFilesDialog(null)}
        restoreFocusRef={filesInvokerRef}
      />
      </div>
      <SelectionMenu container={ref} />
      {sessionId && selectionState.dialogOpen && (
        <ConversationStartDialog
          open
          sessionId={sessionId}
          sourceSeqs={[...selectedSeqs]}
          defaultTitle={session?.title ?? ""}
          sources={model.messages.flatMap((message) => message.kind === "person-message" && selectedSeqs.includes(message.eventSeq)
            ? [{ seq: message.eventSeq, author: message.author?.name?.trim() || tr("timeline.anotherPerson"), text: message.text }]
            : [])}
          onClose={closeConversationStart}
          onStarted={endConversationSelection}
        />
      )}
      {startRequest && (
        <ConversationStartDialog
          open
          sessionId={startRequest.sessionId}
          sourceSeqs={startRequest.sourceSeqs}
          defaultTitle={startRequest.title ?? session?.title ?? ""}
          defaultPrompt={startRequest.prompt}
          defaultProjectId={startRequest.projectId}
          startingParticipants={startRequest.participants}
          clientOperationId={startRequest.clientOperationId}
          sources={model.messages.flatMap((message) => message.kind === "person-message" && startRequest.sourceSeqs.includes(message.eventSeq)
            ? [{ seq: message.eventSeq, author: message.author?.name?.trim() || tr("timeline.anotherPerson"), text: message.text }]
            : [])}
          onClose={clearConversationStartRequest}
          onStarted={startRequest.onStarted}
        />
      )}
    </div>
    </ConversationRepliesContext.Provider>
    </PersonTones.Provider>
    </PersonNames.Provider>
    </PersonSelection.Provider>
  );
}
