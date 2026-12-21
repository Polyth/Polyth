// The person's composer on an agent's page. It is Chat's composer — the same
// card, editor, file row, rail and Send/Stop controls, from the same host
// parts — with what a conversation with an agent needs in the rail's middle:
// where the message goes (on in the current conversation, a new one, or set
// aside for the agent's next wake). Queueing behind a run that works, Stop, a
// kept draft and recall of the last message behave as in Chat.
import {
  useEffect, useLayoutEffect, useRef, useState,
  type ClipboardEvent, type KeyboardEvent, type RefObject,
} from "react";
import type { AttachmentRef } from "@polyth/contracts";
import type { AgentContinuationDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { useStore, setUiError } from "../../../apps/web/src/store.ts";
import { useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import { matchesSendShortcut } from "../../../apps/web/src/settings.ts";
import { getUiSettings } from "../../../apps/web/src/uiPrefs.ts";
import { isLargeTextPaste, MAX_PENDING_ATTACHMENTS, PASTED_TEXT_NAME, uploadInboxFile } from "../../../apps/web/src/attachments.ts";
import { joinComposerInsert } from "../../../apps/web/src/composerInsert.ts";
import ImageSizePrompt, { useImageSizeChoice } from "../../../apps/web/src/components/ImageSizePrompt.tsx";
import type { WebPackageHost } from "@polyth/web-sdk";
import AgentModelChip from "./AgentModelChip.tsx";
import AdaptiveTextInput, { type TextInputHandle } from "../../../apps/web/src/components/input/AdaptiveTextInput.tsx";
import AttachmentTray from "../../../apps/web/src/components/composer/AttachmentTray.tsx";
import { useAttachmentTray } from "../../../apps/web/src/composer/attachmentTray.ts";
import { applyComposerEditorHeight, measureComposerEditor } from "../../../apps/web/src/composerAutoGrow.ts";
import { Icon as Glyph } from "../../../apps/web/src/icons.tsx";
import {
  AssistIcon, ChevronDownIcon, ClockIcon, GlassDock, HistoryIcon, Icon, Menu, NewChatIcon, NotebookIcon, PlusIcon, QueueSendIcon,
  ReplyIcon, Spinner, StopIcon, type MenuEntry,
} from "../../../apps/web/src/components/ui/index.ts";
// The box takes no more than the agent keeps, so what was sent is what the
// run shows.
import { AGENT_INPUT_LIMIT } from "../src/agentThread.ts";
import { agentConversations, continuesInto } from "./agentThreads.ts";
import { daySpan } from "./agentDates.ts";

// ---- the kept draft ----------------------------------------------------------
// Presentation only: the unsent words for each agent, on this device.

const DRAFTS_KEY = "polyth.agents.drafts.v1";

function readDrafts(): Record<string, string> {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(DRAFTS_KEY);
    const value: unknown = raw ? JSON.parse(raw) : {};
    return value && typeof value === "object" ? value as Record<string, string> : {};
  } catch {
    return {};
  }
}

export function readAgentDraft(agentId: string): string {
  const text = readDrafts()[agentId];
  return typeof text === "string" ? text : "";
}

function writeAgentDraft(agentId: string, text: string): void {
  const drafts = readDrafts();
  if (text.trim()) drafts[agentId] = text.slice(0, AGENT_INPUT_LIMIT);
  else delete drafts[agentId];
  try { localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts)); } catch { /* private mode keeps the field only */ }
}

// ---- where the message goes ------------------------------------------------------

/** "13:40" today, "Yesterday 13:40", else "Mon 13:40". */
function exchangeLabel(at: number, now = Date.now()): string {
  const locale = getLocale();
  const time = new Date(at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  if (at >= today.getTime()) return time;
  const days = Math.ceil((today.getTime() - at) / (24 * 60 * 60_000));
  if (days <= 1) {
    const yesterday = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-1, "day");
    return `${yesterday} ${time}`;
  }
  return `${new Date(at).toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" })} ${time}`;
}

interface ThreadChoice {
  /** Where the message lands as things stand. */
  target: "continue" | "new";
  /** The person may choose the other way. */
  canContinue: boolean;
  /** When the conversation it continues last moved. */
  at?: number;
  reason?: string;
}

/** What the composer says about where a message goes, from the agent's
 *  `followUp` and the person's choice. */
export function threadChoice(
  agent: Pick<ScheduleTaskDto, "followUp" | "target">,
  continuation: AgentContinuationDto,
  now = Date.now(),
): ThreadChoice {
  const followUp = agent.followUp;
  const into = continuesInto(followUp, now);
  // A conversation that only went quiet may still be continued on request.
  const lapsed = !into && !!followUp?.sessionId;
  const canContinue = !!into || lapsed || followUp?.reason === "idle";
  const at = followUp?.at;
  if (continuation === "new") return { target: "new", canContinue, ...(at ? { at } : {}) };
  if (into || (continuation === "continue" && canContinue)) return { target: "continue", canContinue, ...(at ? { at } : {}) };
  return {
    target: "new",
    canContinue,
    ...(at ? { at } : {}),
    reason: lapsed ? "idle" : followUp?.reason ?? "none",
  };
}

const REASON_KEYS: Partial<Record<string, Parameters<typeof tr>[0]>> = {
  idle: "agents.freshIdle",
  "instructions-changed": "agents.freshInstructions",
  "context-full": "agents.freshContextFull",
  compacted: "agents.freshCompacted",
  unavailable: "agents.freshUnavailable",
  asked: "agents.freshAsked",
  closed: "agents.freshClosed",
  "topic-changed": "agents.freshTopicChanged",
};

/** A conversation's name on the chip and in the menu, kept short. */
const clip = (text: string, max = 32): string => text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/** An older conversation the person chose to go back to. */
export interface ChosenConversation { sessionId: string; label: string }

/** The quiet chip under the editor: where the message goes, and the menu to
 *  send it elsewhere: on in the current conversation, a new one, closing the
 *  current one first (the agent sums it up into its notebook), the agent's
 *  next wake, or back into an older conversation. */
function ThreadChip({ agent, continuation, chosen, later, files, running, onChange, onChoose, onLater }: {
  agent: ScheduleTaskDto;
  continuation: AgentContinuationDto;
  /** An older conversation the message goes back to. */
  chosen: ChosenConversation | null;
  /** The message is set aside for the next wake instead of sent now. */
  later: boolean;
  /** Files are attached: they go with a message now, never later. */
  files: boolean;
  /** A run works now: closing waits for nothing, so it is not offered. */
  running: boolean;
  onChange: (next: AgentContinuationDto) => void;
  onChoose: (conversation: ChosenConversation) => void;
  onLater: () => void;
}) {
  // The chip changes by itself only when the follow-up window lapses.
  const until = agent.followUp?.until;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (typeof until !== "number") return;
    const wait = until - Date.now();
    if (wait <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(wait + 50, 2_147_000_000));
    return () => clearTimeout(timer);
  }, [until, agent.followUp?.sessionId]);
  const choice = threadChoice(agent, continuation, now);
  const rolling = agent.target?.mode === "dedicated-session";
  // An agent that works in one chosen chat has nowhere else to go now, and
  // one with automatic conversations never asks where a message goes.
  const automatic = agent.conversations === "auto" && agent.target?.mode !== "existing-session";
  const fixed = automatic || agent.target?.mode === "existing-session";
  const when = choice.at ? exchangeLabel(choice.at, now) : "";
  const conversations = agentConversations(agent, 50);
  const currentId = agent.followUp?.sessionId;
  const current = conversations.find((conversation) => conversation.sessionId === currentId);
  const currentName = current?.topic ? clip(current.topic) : "";
  const older = conversations.filter((conversation) => conversation.sessionId !== currentId && !conversation.live);
  const closing = !later && !chosen && continuation === "close";
  const label = later ? tr("agents.threadNextWake")
    : automatic ? tr("agents.threadAuto")
    : fixed ? tr("agents.threadNow")
      : chosen ? tr("agents.threadIntoValue", { name: clip(chosen.label, 24) })
        : closing ? tr("agents.threadClosing")
          : choice.target === "continue"
            ? (currentName ? tr("agents.threadIntoValue", { name: clip(currentName, 24) })
              : rolling || !when ? tr("agents.threadContinues") : tr("agents.threadContinuesValue", { time: when }))
            : tr("agents.threadNew");
  const why = !later && !fixed && !chosen && !closing && choice.target === "new" && choice.reason && REASON_KEYS[choice.reason] ? tr(REASON_KEYS[choice.reason]!) : "";
  const nextWake: MenuEntry = {
    id: "next-wake",
    kind: "radio",
    checked: later,
    disabled: files,
    icon: ClockIcon,
    label: tr("agents.threadNextWakeAction"),
    detail: files ? tr("agents.threadNextWakeNoFiles") : tr("agents.threadNextWakeDetail"),
    onSelect: onLater,
  };
  const olderEntry = (conversation: (typeof older)[number]): MenuEntry => {
    const name = conversation.topic ? clip(conversation.topic, 40) : daySpan(conversation.startedAt, conversation.lastAt);
    return {
      id: `older-${conversation.sessionId}`,
      kind: "radio",
      checked: !later && chosen?.sessionId === conversation.sessionId,
      label: name,
      detail: daySpan(conversation.startedAt, conversation.lastAt),
      onSelect: () => onChoose({ sessionId: conversation.sessionId, label: conversation.topic ?? name }),
    };
  };
  const entries: MenuEntry[] = fixed ? [
    {
      id: "now",
      kind: "radio",
      checked: !later,
      icon: ReplyIcon,
      label: tr("agents.threadNowAction"),
      detail: automatic ? tr("agents.threadAutoDetail") : tr("agents.threadNowDetail"),
      onSelect: () => onChange("auto"),
    },
    nextWake,
  ] : [
    { heading: tr("agents.threadMenu") },
    {
      id: "continue",
      kind: "radio",
      checked: !later && !chosen && !closing && choice.target === "continue",
      disabled: !choice.canContinue,
      icon: ReplyIcon,
      label: currentName ? tr("agents.threadContinueNamedValue", { name: currentName })
        : rolling || !when ? tr("agents.threadContinueAction") : tr("agents.threadContinueActionValue", { time: when }),
      detail: choice.canContinue ? tr("agents.threadContinueDetail") : why || tr("agents.threadNothingToContinue"),
      onSelect: () => onChange("continue"),
    },
    {
      id: "new",
      kind: "radio",
      checked: !later && !chosen && !closing && choice.target === "new",
      icon: NewChatIcon,
      label: tr("agents.threadNewAction"),
      detail: tr("agents.threadNewDetail"),
      onSelect: () => onChange("new"),
    },
    ...(currentId ? [{
      id: "close",
      kind: "radio",
      checked: closing,
      disabled: running,
      icon: NotebookIcon,
      label: currentName ? tr("agents.threadCloseNamedValue", { name: currentName }) : tr("agents.threadCloseAction"),
      detail: running ? tr("agents.threadCloseBusy") : tr("agents.threadCloseDetail"),
      onSelect: () => onChange("close"),
    } satisfies MenuEntry] : []),
    nextWake,
    ...(older.length ? [
      "separator" as const,
      { heading: tr("agents.threadBackTo") },
      ...older.slice(0, 3).map(olderEntry),
      ...(older.length > 3 ? [{
        id: "older-all",
        icon: HistoryIcon,
        label: tr("agents.threadAllConversations"),
        entries: older.slice(3).map(olderEntry),
        onSelect: () => {},
      } satisfies MenuEntry] : []),
    ] : []),
  ];
  const icon = later ? ClockIcon : automatic ? AssistIcon : closing ? NotebookIcon : fixed || chosen || choice.target === "continue" ? ReplyIcon : NewChatIcon;
  return (
    <Menu label={tr("agents.threadMenu")} title={tr("agents.threadMenu")} align="start" entries={entries}>
      {(trigger) => (
        <button
          {...trigger}
          type="button"
          className="config-chip agent-thread-chip"
          data-target={later ? "next-wake" : automatic ? "auto" : fixed || chosen ? "continue" : closing ? "close" : choice.target}
          title={why ? `${label} · ${why}` : label}
        >
          <span className="config-chip-icon" aria-hidden="true">
            <Icon icon={icon} size="sm" />
          </span>
          <span className="config-chip-text">{label}</span>
          <span className="config-chip-caret" aria-hidden="true"><Icon icon={ChevronDownIcon} size="sm" /></span>
        </button>
      )}
    </Menu>
  );
}

// ---- the composer --------------------------------------------------------------

export interface AgentMessage {
  text: string;
  attachments: AttachmentRef[];
  continuation: AgentContinuationDto;
  /** With `continue`: the older conversation the person chose. */
  sessionId?: string;
  /** Set aside for the agent's next wake: nothing runs now. */
  later?: boolean;
}

/** What the conversation asks of its composer from outside the box. */
export interface AgentComposerControl {
  /** Text selected in the conversation goes into the draft as a Markdown
   *  quote of its own and the box takes focus, as "Quote in reply" does in
   *  Chat. `fresh` also sends the message to a new conversation: the quote
   *  looks the same, and the chip under it says where it goes. */
  quote(quote: string, fresh: boolean): void;
}

/** Files dropped on the conversation, for the agent they were dropped on. */
export interface DroppedFiles { batch: number; agentId: string; files: File[] }

/** One agent's composer. The page keys it by agent, so nothing typed,
 *  attached or in flight carries over to another agent. */
export default function AgentComposer({ host, agent, name, placeholder, disabled, running, onSend, onStop, files, pick, control }: {
  /** The package host, for the picker's harness header when it can offer one. */
  host?: WebPackageHost;
  agent: ScheduleTaskDto;
  name: string;
  placeholder: string;
  /** The agent cannot take messages (its version waits for review). */
  disabled: boolean;
  /** A run works now: a message waits for it; Stop ends it. */
  running: boolean;
  onSend: (message: AgentMessage) => Promise<boolean>;
  onStop: () => Promise<void>;
  /** Files dropped on the conversation, handed in by the page. */
  files?: DroppedFiles | null;
  /** "Continue here" on a conversation in the stream: the next message goes there. */
  pick?: ChosenConversation & { nonce: number };
  /** Filled while the composer is mounted, so a tap in the conversation
   *  reaches the box inside the same gesture (a phone raises its keyboard). */
  control?: RefObject<AgentComposerControl | null>;
}) {
  const phone = useShellMode() === "phone";
  const settings = useStore((state) => state.settings);
  // The editor is Chat's uncontrolled one: `text` mirrors what it holds, and
  // every programmatic change goes through `put`.
  const [initialText] = useState(() => readAgentDraft(agent.id));
  const [text, setText] = useState(initialText);
  // A phone keyboard composes whole words: Send follows what the field shows.
  const [composing, setComposing] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<AttachmentRef[]>([]);
  const [uploading, setUploading] = useState(0);
  const [continuation, setContinuation] = useState<AgentContinuationDto>("auto");
  const [chosen, setChosen] = useState<ChosenConversation | null>(null);
  const [later, setLater] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const mounted = useRef(true);
  const fileInput = useRef<HTMLInputElement>(null);
  const field = useRef<TextInputHandle>(null);
  const root = useRef<HTMLFormElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { writeAgentDraft(agent.id, text); }, [agent.id, text]);
  // The box takes no more than the agent keeps.
  useEffect(() => {
    const element = field.current?.element();
    if (element) element.maxLength = AGENT_INPUT_LIMIT;
  }, []);

  const put = (next: string): void => {
    field.current?.replaceText(next, undefined, { silent: true });
    setText(next);
  };

  // Chat's growth: three resting rows on a wide screen, one on a phone, up to
  // the shared five-line cap (CSS) or 42% of the viewport, then it scrolls.
  useLayoutEffect(() => {
    const element = field.current?.element();
    if (!element) return;
    const natural = measureComposerEditor(element, phone);
    applyComposerEditorHeight(element, Math.min(natural + 2, Math.max(44, window.innerHeight * 0.42)));
  }, [text, composing, phone, attachments.length]);

  const imageChoice = useImageSizeChoice({
    scopeKey: agent.id,
    onScopeChanged: () => setUiError(tr("composer.attachmentContextChanged")),
  });
  const attach = (picked: readonly File[]): void => {
    const room = MAX_PENDING_ATTACHMENTS - attachments.length - uploading;
    const batch = picked.slice(0, Math.max(0, room));
    if (picked.length > batch.length) {
      setUiError(tr("agents.tooManyFilesValue", { count: MAX_PENDING_ATTACHMENTS }), null, undefined, "info");
    }
    imageChoice.offer(batch.map((file) => ({
      file,
      commit: (chosen) => {
        setUploading((count) => count + 1);
        return uploadInboxFile(agent.projectId, null, chosen).then((result) => {
          if (!result.ok) {
            setUiError(tr("agents.couldNotAttachValue", { name: file.name || "file", reason: result.reason }));
            return;
          }
          // An upload that finishes after the person left this agent is dropped.
          if (mounted.current) setAttachments((current) => [...current, result.ref].slice(0, MAX_PENDING_ATTACHMENTS));
        }).finally(() => { if (mounted.current) setUploading((count) => Math.max(0, count - 1)); });
      },
    })));
  };
  // The file row is Chat's: a removed file keeps its place for a moment as a
  // restore slot, and the row opens and closes with Chat's motion.
  const tray = useAttachmentTray(attachments, `agent:${agent.id}`, true);
  const removedSlots = new Map(tray.slots.flatMap((slot) => (slot.removed ? [[slot.attachment.id, slot.removed] as const] : [])));
  const trayAttachments = tray.slots.map((slot) => slot.attachment);

  // A batch dropped before this composer existed (on another agent) is not
  // taken: only a new drop on this agent is.
  const handedIn = useRef<number | null>(files?.batch ?? null);
  useEffect(() => {
    if (!files || handedIn.current === files.batch) return;
    handedIn.current = files.batch;
    if (files.agentId === agent.id) attach(files.files);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files]);

  const picked = useRef<number | null>(pick?.nonce ?? null);
  useEffect(() => {
    if (!pick || picked.current === pick.nonce) return;
    picked.current = pick.nonce;
    setLater(false);
    setContinuation("continue");
    setChosen({ sessionId: pick.sessionId, label: pick.label });
    field.current?.focus();
  }, [pick]);

  // A quote from the conversation. The box holds no more than the agent
  // keeps, so a quote that does not fit after the draft is cut at the end.
  const quote = (quoted: string, fresh: boolean): void => {
    if (!quoted) return;
    if (field.current?.isComposing()) field.current.finishComposition();
    put(joinComposerInsert(field.current?.getText() ?? text, quoted).slice(0, AGENT_INPUT_LIMIT));
    if (fresh) {
      setLater(false);
      setChosen(null);
      setContinuation("new");
    }
    // An agent that cannot take messages now keeps the quote in its draft.
    const element = field.current?.element();
    if (disabled || !element || element.getClientRects().length === 0) return;
    field.current?.focus();
    element.scrollTop = element.scrollHeight;
  };
  const quoteNow = useRef(quote);
  quoteNow.current = quote;
  useEffect(() => {
    if (!control) return;
    const api: AgentComposerControl = { quote: (quoted, fresh) => quoteNow.current(quoted, fresh) };
    control.current = api;
    return () => { if (control.current === api) control.current = null; };
  }, [control]);

  const shown = composing ?? text;
  // What waits for the next wake is words only: files go with a message now.
  const empty = later ? !shown.trim() : !shown.trim() && attachments.length === 0;
  const submit = async (): Promise<void> => {
    // A Send tap while a phone keyboard still holds the last word sends it.
    if (field.current?.isComposing()) field.current.finishComposition();
    const words = field.current?.getText() ?? text;
    const nothing = later ? !words.trim() : !words.trim() && attachments.length === 0;
    if (nothing || sending || disabled || uploading > 0) return;
    if (later && attachments.length) return;
    const message: AgentMessage = {
      text: words.trim().slice(0, AGENT_INPUT_LIMIT).trimEnd(),
      attachments,
      continuation: chosen ? "continue" : continuation,
      ...(chosen && !later ? { sessionId: chosen.sessionId } : {}),
      ...(later ? { later: true } : {}),
    };
    const chosenBefore = chosen;
    const target = agent.id;
    // The feed shows the words from this moment while the server admits the
    // run, so the box empties now. A refused message comes back ahead of
    // anything typed since, to the agent it was written to: into the box, or
    // into that agent's kept draft when the person has moved on.
    put("");
    setAttachments([]);
    setContinuation("auto");
    setChosen(null);
    setLater(false);
    setSending(true);
    const ahead = (current: string) => current.trim() ? `${message.text}\n\n${current}` : message.text;
    try {
      if (await onSend(message)) return;
      if (mounted.current) {
        put(ahead(field.current?.getText() ?? ""));
        setAttachments((current) => [...message.attachments, ...current].slice(0, MAX_PENDING_ATTACHMENTS));
        setContinuation(message.continuation);
        setChosen(chosenBefore);
        setLater(!!message.later);
      } else if (message.text) {
        writeAgentDraft(target, ahead(readAgentDraft(target)));
      }
    } finally {
      if (mounted.current) {
        setSending(false);
        keepFocus();
      }
    }
  };
  const stop = async (): Promise<void> => {
    setStopping(true);
    try { await onStop(); } finally {
      if (mounted.current) {
        setStopping(false);
        keepFocus();
      }
    }
  };
  /** A busy Send or a Stop that goes away drops keyboard focus to the page;
   *  it comes back to the box (not on a phone, where it would raise the
   *  keyboard unasked). */
  const keepFocus = (): void => {
    if (phone) return;
    const active = document.activeElement;
    const form = root.current;
    if (!active || active === document.body || (form && form.contains(active))) {
      requestAnimationFrame(() => field.current?.element()?.focus({ preventScroll: true }));
    }
  };

  /** The last thing the person said to this agent, for ↑ in an empty box. */
  const lastSaid = (): string | undefined =>
    [...(agent.history ?? [])].sort((a, b) => b.startedAt - a.startedAt).find((run) => run.input?.trim())?.input;

  const onKeyIntercept = (event: KeyboardEvent<HTMLTextAreaElement>, imeComposing: boolean): boolean => {
    // Enter that commits an IME candidate never sends.
    if (imeComposing) return false;
    const current = field.current?.getText() ?? text;
    if (event.key === "ArrowUp" && !current && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
      const last = lastSaid();
      if (!last) return false;
      put(last.slice(0, AGENT_INPUT_LIMIT));
      return true;
    }
    if (event.key !== "Enter") return false;
    const shortcut = phone ? settings.mobileSendShortcut : settings.desktopSendShortcut;
    if (event.metaKey || event.ctrlKey || matchesSendShortcut(shortcut, event.shiftKey)) {
      void submit();
      return true;
    }
    return false;
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...(event.clipboardData?.files ?? [])];
    if (pasted.length) {
      event.preventDefault();
      attach(pasted);
      return;
    }
    // A long log or document goes as a file, as in Chat (unless the person
    // keeps long pastes inline); the box itself holds what the agent keeps.
    const words = event.clipboardData?.getData("text/plain") ?? "";
    if (isLargeTextPaste(words) && getUiSettings().largeTextPasteBehavior !== "inline") {
      event.preventDefault();
      attach([new File([words], PASTED_TEXT_NAME, { type: "text/plain" })]);
    }
  };

  const sendLabel = later ? tr("agents.setAsideSend") : running ? tr("agents.sendAfterRun") : tr("agents.talkSend");
  const sendDisabled = disabled || sending || empty || uploading > 0 || (later && attachments.length > 0);
  // Chat's primary control: Send; while a run works and there are words,
  // Send queues them and its menu holds Stop; with nothing to send, Stop.
  const primary = running && !later && empty ? (
    <button
      type="button"
      className="stop composer-stop-primary agent-composer-stop"
      title={tr("agents.stop")}
      aria-label={tr("agents.stop")}
      aria-busy={stopping || undefined}
      disabled={stopping}
      onClick={() => void stop()}
    >
      <Glyph.stop /><span className="composer-action-label">{tr("agents.stop")}</span>
    </button>
  ) : running && !later ? (
    <div className="composer-send-split">
      <button
        type="submit"
        className="send composer-delivery composer-running-send agent-composer-send"
        title={sendLabel}
        aria-label={sendLabel}
        aria-busy={sending || undefined}
        disabled={sendDisabled}
      >
        <QueueSendIcon aria-hidden="true" />
        <span className="composer-action-label">{sendLabel}</span>
      </button>
      <Menu
        label={tr("composer.moreActiveRunActions")}
        align="end"
        className="composer-send-menu"
        entries={[{
          id: "stop",
          label: tr("agents.stop"),
          icon: StopIcon,
          disabled: stopping,
          onSelect: () => void stop(),
        }]}
      >
        {(trigger) => (
          <button {...trigger} type="button" className="composer-send-options" aria-label={tr("composer.moreActiveRunActions")}>
            <ChevronDownIcon />
          </button>
        )}
      </Menu>
    </div>
  ) : (
    <button
      type="submit"
      className="send agent-composer-send"
      title={sendLabel}
      aria-label={sendLabel}
      aria-busy={sending || undefined}
      disabled={sendDisabled}
    >
      <span className="send-plane" aria-hidden="true">{later ? <Icon icon={ClockIcon} /> : <Glyph.send />}</span>
    </button>
  );

  return (
    <form
      ref={root}
      className="composer composer-simple composer-focus-light agent-composer"
      data-running={running || undefined}
      data-keep-keyboard=""
      aria-label={tr("agents.composerLabelValue", { name })}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
    >
      <GlassDock className="composer-card">
        <ImageSizePrompt choice={imageChoice} />
        {/* The route this message and every later run take, on the quiet line
            above the editor where Chat keeps its own model chip. An agent
            defined by a repository file takes its model from that file. */}
        {agent.source !== "loop-file" && (
          <div className="composer-config composer-config-row">
            <AgentModelChip {...(host ? { host } : {})} agent={agent} />
          </div>
        )}
        {tray.slots.length > 0 && (
          <AttachmentTray
            tray={tray}
            attachments={trayAttachments}
            removed={removedSlots}
            onRemove={(id, width) => {
              const attachment = attachments.find((candidate) => candidate.id === id);
              if (!attachment) return;
              tray.remove(attachment, width);
              setAttachments((current) => current.filter((item) => item.id !== id));
            }}
            onRestore={(id) => {
              tray.restore(id, (attachment, index) => {
                if (attachments.length + uploading >= MAX_PENDING_ATTACHMENTS) {
                  setUiError(tr("agents.tooManyFilesValue", { count: MAX_PENDING_ATTACHMENTS }), null, undefined, "info");
                  return false;
                }
                setAttachments((current) => [...current.slice(0, index), attachment, ...current.slice(index)]);
                return true;
              });
            }}
          />
        )}
        {uploading > 0 && (
          <div className="composer-attach-note ui-meta agent-composer-uploading" role="status">
            <Spinner size="sm" />
            {tr("agents.uploadingValue", { count: uploading })}
          </div>
        )}
        <div className="composer-input" data-private="">
          <AdaptiveTextInput
            ref={field}
            initialText={initialText}
            rows={3}
            className="composer-editor"
            disabled={disabled}
            ariaLabel={tr("agents.talkPlaceholderValue", { name })}
            placeholder={placeholder}
            onTextChange={(next) => {
              const kept = next.length > AGENT_INPUT_LIMIT ? next.slice(0, AGENT_INPUT_LIMIT) : next;
              if (kept !== next) field.current?.replaceText(kept, undefined, { silent: true });
              setText(kept);
            }}
            onComposingText={setComposing}
            onKeyIntercept={onKeyIntercept}
            onPaste={onPaste}
            quoteMirror
          />
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const picked = [...(event.currentTarget.files ?? [])];
            event.currentTarget.value = "";
            if (picked.length) attach(picked);
          }}
        />
        <div className="composer-rail">
          <span className="composer-leading-zone">
            <span className="composer-add">
              <button
                type="button"
                className="chip composer-add-trigger agent-composer-attach"
                aria-label={tr("agents.attachFiles")}
                title={tr("agents.attachFiles")}
                disabled={disabled || later || attachments.length + uploading >= MAX_PENDING_ATTACHMENTS}
                onClick={() => fileInput.current?.click()}
              >
                <span aria-hidden="true" className="composer-add-icon"><PlusIcon /></span>
              </button>
            </span>
          </span>
          <span className="composer-execution">
            <ThreadChip
              agent={agent}
              continuation={continuation}
              chosen={chosen}
              later={later}
              files={attachments.length + uploading > 0}
              running={running}
              onChange={(next) => { setLater(false); setChosen(null); setContinuation(next); }}
              onChoose={(conversation) => { setLater(false); setContinuation("continue"); setChosen(conversation); }}
              onLater={() => { setChosen(null); setLater(true); }}
            />
          </span>
          <div className="composer-actions">
            <span className="composer-primary">{primary}</span>
          </div>
        </div>
      </GlassDock>
    </form>
  );
}
