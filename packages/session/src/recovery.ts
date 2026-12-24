// Structured, bounded runtime-epoch recoveryContext.
// The default is 40 messages / 16k characters; a harness may ask for more
// (HarnessProvider.recoveryLimits), up to a fixed ceiling. Budget is character
// length: this repo has no tokenizer, and we do not add one (≈ chars/4 tokens).

import { redactContinuity, type ContinuityWorkspace } from "./continuity.ts";
import { extractChangedFiles, isFileMutatingTool } from "@polyth/contracts/tool-edits";
import type { HarnessRecoveryLimits, JsonObject, ModelMessage, SessionEvent } from "@polyth/contracts";

/** The default budget. Do not raise it. */
export const EPOCH_RECOVERY_MAX_MESSAGES = 40;
export const EPOCH_RECOVERY_MAX_CHARS = 16_000;
/** No harness gets more than this, whatever it asks for. */
export const EPOCH_RECOVERY_CEILING: HarnessRecoveryLimits = { maxMessages: 250, maxChars: 100_000 };
/** The block's largest part of the model's context window. */
const RECOVERY_WINDOW_SHARE = 0.15;
/** Fewer characters per token than the usual 4: Cyrillic and code cost more. */
const RECOVERY_WINDOW_CHARS_PER_TOKEN = 3;

const DEFAULT_LIMITS: HarnessRecoveryLimits = {
  maxMessages: EPOCH_RECOVERY_MAX_MESSAGES,
  maxChars: EPOCH_RECOVERY_MAX_CHARS,
};

/** A harness's wish, bounded. Anything missing or malformed is the default. */
const boundedLimits = (wanted: HarnessRecoveryLimits | undefined): HarnessRecoveryLimits =>
  wanted && Number.isFinite(wanted.maxMessages) && Number.isFinite(wanted.maxChars)
    && wanted.maxChars > EPOCH_RECOVERY_MAX_CHARS
    ? {
        maxMessages: Math.max(EPOCH_RECOVERY_MAX_MESSAGES, Math.min(Math.floor(wanted.maxMessages), EPOCH_RECOVERY_CEILING.maxMessages)),
        maxChars: Math.min(Math.floor(wanted.maxChars), EPOCH_RECOVERY_CEILING.maxChars),
      }
    : { ...DEFAULT_LIMITS };

/** What a harness gets on a model whose window holds `contextTokens`. A window
 *  nobody knows gets the default, and no window gets less than it. */
export function resolveEpochRecoveryLimits(
  wanted: HarnessRecoveryLimits | undefined,
  contextTokens: number | undefined,
): HarnessRecoveryLimits {
  if (!wanted || contextTokens === undefined || !Number.isFinite(contextTokens) || contextTokens <= 0) return { ...DEFAULT_LIMITS };
  return boundedLimits({
    ...wanted,
    maxChars: Math.min(wanted.maxChars, Math.floor(contextTokens * RECOVERY_WINDOW_SHARE * RECOVERY_WINDOW_CHARS_PER_TOKEN)),
  });
}

export const EPOCH_RECOVERY_NOTE_LINES = [
  "The execution runtime was replaced.",
  "Conversation context was reconstructed from confirmed Polyth history.",
  "Do not assume unconfirmed operations from the previous runtime completed.",
] as const;

/** Why the runtime was replaced, in words fixed here. The recorded reason only
 *  selects one: its own text never reaches the model. */
const REPLACED_BECAUSE = {
  "working-copy": "The chat moved to another working copy.",
  project: "The chat moved to another project.",
  switched: "The harness or account was changed.",
  "private-ended": "The previous agent process ended, and its private native session is not kept.",
  "process-ended": "The previous agent process ended, and its native session could not be continued.",
  unverified: "The previous agent process ended, and its native history could not be verified.",
  "state-unknown": "The state of the previous native session was unknown.",
  confirmed: "The person confirmed replacing the external runtime.",
} as const;
export type RuntimeEpochReplacedBecause = keyof typeof REPLACED_BECAUSE;

const RECORDED_REASONS: ReadonlyMap<string, RuntimeEpochReplacedBecause> = new Map([
  ["session workspace rebound", "working-copy"],
  ["session moved to another project", "project"],
  ["private session ended with its process", "private-ended"],
  ["owned runtime authority changed", "process-ended"],
  ["unknown backend session replaced", "state-unknown"],
  ["user confirmed replacement of an external runtime", "confirmed"],
]);

/** Where a "harness-switch" marker led, from the `harness/switched` event that
 *  follows it. */
const switchRoute = (after: readonly SessionEvent[]) =>
  after.find((event) => event.type === "harness/switched")?.data as { from?: unknown; to?: unknown } | undefined;

/** A "harness-switch" that stayed on the same harness: a rewind or a manual
 *  restart. An account is a harness of its own, and an unclear route counts as
 *  a real switch. */
export function replacedOnSameHarness(marker: SessionEvent, after: readonly SessionEvent[]): boolean {
  if ((marker.data as { reason?: unknown }).reason !== "harness-switch") return false;
  const route = switchRoute(after);
  return typeof route?.from === "string" && route.from !== "" && route.from === route.to;
}

/** Undefined for a reason that is not on the list. `after` holds the events
 *  that follow the marker: a "harness-switch" also restarts, rewinds and
 *  compacts on the same harness, and only `harness/switched` tells them apart. */
export function replacedBecause(marker: SessionEvent, after: readonly SessionEvent[]): RuntimeEpochReplacedBecause | undefined {
  const data = marker.data as { reason?: unknown; old?: { authorityId?: unknown }; new?: { authorityId?: unknown } };
  if (typeof data.reason !== "string") return undefined;
  if (data.reason === "harness-switch") {
    const route = switchRoute(after);
    return route?.from && route.to && route.from !== route.to ? "switched" : undefined;
  }
  const because = RECORDED_REASONS.get(data.reason.split(";", 1)[0]!.trim());
  // The same authority in a new process: only the check of its native session
  // stood between it and continuing.
  return because === "process-ended" && data.old?.authorityId !== undefined && data.old.authorityId === data.new?.authorityId
    ? "unverified"
    : because;
}

/** How the agent reads what the block leaves out. The tool authorizes a chat's
 *  own project without asking; the caller proves it reaches this chat. */
const omittedHistoryLine = (sessionId: string): string =>
  `Omitted messages can be read with the \`polyth\` tool (your harness may prefix its name or offer it through \`polyth_more_tools\`), action "session.messages" with parameters {"sessionId":${JSON.stringify(sessionId)}} and a \`query\` or \`beforeSeq\`; look there before saying something was not decided or making a decision again (answers given on question cards are not listed there).`;

/** Reserved shares of the remaining content budget after the fixed wrapper. */
export const EPOCH_RECOVERY_BUDGET_SHARE = {
  intent: 0.14,
  durable: 0.18,
  summaries: 0.1,
  work: 0.18,
  dialogue: 0.4,
} as const;

/** With more than the default room the person's own words come first: they hold
 *  the decisions, and there is room for all the rest beside them. */
const LARGE_RECOVERY_BUDGET_SHARE = {
  intent: 0.08,
  durable: 0.14,
  summaries: 0.08,
  work: 0.1,
  dialogue: 0.6,
} as const;

/** After a Polyth compaction the summary stands in for the older dialogue, so
 *  it takes the largest share and only a short verbatim tail follows it. */
export const COMPACTION_RECOVERY_BUDGET_SHARE = {
  intent: 0.1,
  durable: 0.14,
  summaries: 0.44,
  work: 0.12,
  dialogue: 0.2,
} as const;

export const COMPACTION_RECOVERY_NOTE_LINES = [
  "The conversation was compacted to free context.",
  "The summary replaces the earlier history; the most recent messages follow it verbatim.",
] as const;

/** Read only what the next step needs: a fresh runtime that re-reads everything
 *  repeats work the state above already records, and pays for it in context. */
const WORKSPACE_AUTHORITY_NOTE = "The workspace is authoritative. Check a file before relying on it, and read only what the next step needs; the work state above says where to look.";
const HARNESS_SWITCH_NOTE = "This conversation continues from another agent harness; tool names in its history may differ from yours.";

export interface RuntimeEpochRecoveryAttachment {
  name: string;
  mime?: string;
}

export interface RuntimeEpochRecoveryDialogueLine {
  role: "user" | "assistant";
  text: string;
  attachments?: readonly RuntimeEpochRecoveryAttachment[];
  /** Written by a person, not by an automation, a wake or a package. Only a
   *  budget above the default looks at it. */
  person?: boolean;
}

export interface RuntimeEpochRecoveryPin {
  sourceEventSeq: number;
  role: "user" | "assistant";
  text: string;
}

export interface RuntimeEpochRecoveryKnowledge {
  title: string;
  body?: string;
}

/** What the session did, beyond what was said. Facts from confirmed history;
 *  no file contents and no tool output except a failure's own message. */
interface RuntimeEpochRecoveryWork {
  /** The session's first request, kept when it has left the recent dialogue. */
  firstRequest?: string;
  plan?: ReadonlyArray<{ text: string; status: string }>;
  /** Newest first, with how many older ones did not fit. */
  changedFiles?: readonly string[];
  omittedChangedFiles?: number;
  readFiles?: readonly string[];
  commands?: ReadonlyArray<{ command: string; error?: string }>;
  failures?: ReadonlyArray<{ tool: string; error: string }>;
  subagents?: ReadonlyArray<{ label: string; status: string }>;
  /** How the last turn ended, when it did not simply complete. */
  lastTurn?: { outcome: "stopped" | "failed" | "unfinished"; reason?: string; unresolvedTools?: readonly string[] };
}

export interface RuntimeEpochRecoveryInput {
  /** "harness-restart": a replacement on the same harness (a rewind, a manual restart). */
  reason?: "harness-switch" | "harness-restart" | "snapshot" | "fork" | "compaction";
  workspace?: ContinuityWorkspace;
  epoch: number;
  markerSeq: number;
  /** Confirmed, effective, rewind-respecting user/assistant lines, oldest first. */
  dialogue: readonly RuntimeEpochRecoveryDialogueLine[];
  objective?: string;
  pinned?: readonly RuntimeEpochRecoveryPin[];
  behavior?: string;
  agent?: string;
  knowledge?: readonly RuntimeEpochRecoveryKnowledge[];
  /** Confirmed summary text only — never invented from a compaction marker. */
  summaries?: readonly string[];
  work?: RuntimeEpochRecoveryWork;
  replacedBecause?: RuntimeEpochReplacedBecause;
  /** This chat's id, given only when its agent can read its own history with
   *  the `polyth` tool and no approval. */
  historySessionId?: string;
}

interface RuntimeEpochRecoveryOptions {
  /** Above the default only for a runtime recovery; bounded again here. */
  limits?: HarnessRecoveryLimits;
  /** Removes secrets the host knows about, applied to all that can reach the
   *  output. Runs here, on the small selected input, not on the whole log. */
  sanitize?: (text: string) => string;
}

export interface RuntimeEpochRecoverySectionChars {
  intent: number;
  durable: number;
  summaries: number;
  work: number;
  dialogue: number;
}

export interface RuntimeEpochRecoveryBuild {
  recoveryContext: string;
  omittedMessages: number;
  /** Long messages kept with their middle cut out. */
  shortenedMessages: number;
  omittedPins: number;
  omittedKnowledge: number;
  omittedSummaries: number;
  sectionsCapped: string[];
  sectionChars: RuntimeEpochRecoverySectionChars;
  goalRestored: boolean;
  pinnedSourceSeqs: number[];
}

interface BudgetItem {
  text: string;
  /** Optional durable pin source, used only when the item is kept. */
  sourceEventSeq?: number;
  /** Place in the dialogue, and whose words it is, for the larger budget. */
  order?: number;
  person?: boolean;
  shortened?: boolean;
}

const RECOVERY_CLOSE = "</polyth-runtime-epoch-recovery>";

/** User-controlled text must not emit a second valid closing wrapper. */
export function escapeRecoveryText(text: string): string {
  return redactContinuity(text).split(RECOVERY_CLOSE).join("</ polyth-runtime-epoch-recovery>");
}

const SECTION_INTENT = "Session intent / active instructions";
const SECTION_DURABLE = "Important durable context";
const SECTION_SUMMARIES = "Relevant summaries";
const SECTION_WORK = "Work state (from confirmed history; verify before relying on it)";
const SECTION_DIALOGUE = "Recent confirmed conversation";
const SECTION_LARGE_DIALOGUE = "Confirmed conversation, oldest first (the person's messages are kept before agent replies)";

const ROOMY_NEWEST_LINES = 2;
const ROOMY_LINE_SHARE = 0.35;
const PLAIN_LINE_SHARE = 0.14;
const MIN_LINE_CHARS = 300;
/** Larger budget: the newest lines come first whoever wrote them, then the
 *  person's at the longest length that leaves agent replies their part. */
const LARGE_TAIL_LINES = 6;
const LARGE_ROOMY_LINE_SHARE = 0.1;
const LARGE_REPLY_LINE_SHARE = 0.03;
const LARGE_PERSON_SHARE = 0.7;
const LARGE_PERSON_LINE_CHARS = [4_000, 2_000, 1_000, 600, MIN_LINE_CHARS] as const;
const CARD_QUESTION_CHARS = 600;
const WORK_MAX_CHANGED_FILES = 40;
const WORK_MAX_READ_FILES = 15;
const WORK_MAX_COMMANDS = 8;
const WORK_MAX_FAILURES = 3;
const WORK_MAX_PLAN = 20;
const WORK_MAX_SUBAGENTS = 8;
const WORK_COMMAND_CHARS = 200;
const WORK_ERROR_CHARS = 240;
const WORK_REQUEST_CHARS = 1_500;
const READ_TOOL = /(?:^|[._:-])(?:read|view|open|cat)(?:[._:-]|$)|^read/i;
const READ_PATH_KEYS = ["file_path", "filePath", "path", "target_file", "targetFile", "absolute_path", "absolutePath"];

/** Keep both ends: a long message opens with its point and ends with its result.
 *  Runs after redaction, so a cut cannot leave part of a credential behind. */
function shortenMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = Math.max(0, max - 40);
  const head = Math.ceil(room * 0.65);
  const tail = room - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head).trimEnd()}\n[… ${omitted} characters omitted …]\n${tail > 0 ? text.slice(-tail).trimStart() : ""}`;
}

const shortLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
};

const stringField = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

const commandOf = (input: JsonObject): string | undefined => {
  const command = input.command ?? input.cmd;
  if (Array.isArray(command)) {
    const words = command.filter((word): word is string => typeof word === "string");
    return words.length > 0 ? words.join(" ") : undefined;
  }
  return stringField(command);
};

const pushNewest = (list: string[], value: string): void => {
  const existing = list.indexOf(value);
  if (existing >= 0) list.splice(existing, 1);
  list.push(value);
};

/** Reads confirmed, effective events only (the caller's selection), oldest
 *  first. Text stays unredacted here; the builder redacts before it clips. */
export function workStateFromEvents(events: readonly SessionEvent[]): RuntimeEpochRecoveryWork {
  const calls = new Map<string, { tool: string; input: JsonObject }>();
  const changed: string[] = [];
  const read: string[] = [];
  const commands: Array<{ callId: string; command: string; error?: string }> = [];
  const failures: Array<{ tool: string; error: string }> = [];
  let firstRequest: string | undefined;
  let lastTurnEvent: SessionEvent | undefined;
  let turnOpen = false;
  let lastPrompt = 0;
  let plan: RuntimeEpochRecoveryWork["plan"];
  let subagents: RuntimeEpochRecoveryWork["subagents"];
  const running = new Map<string, { tool: string; seq: number }>();

  for (const event of events) {
    const data = event.data as JsonObject;
    switch (event.type) {
      case "user/message":
        if (data.hiddenUserMessage !== true) firstRequest ??= stringField(data.text);
        lastPrompt = event.seq;
        break;
      case "turn/started":
        turnOpen = true;
        lastTurnEvent = event;
        break;
      case "turn/stopped":
        turnOpen = false;
        lastTurnEvent = event;
        running.clear();
        break;
      case "tool/call":
      case "tool/started": {
        const callId = stringField(data.callId);
        const tool = stringField(data.tool);
        if (!callId || !tool) break;
        const input = data.input && typeof data.input === "object" && !Array.isArray(data.input) ? data.input as JsonObject : {};
        calls.set(callId, { tool, input });
        running.set(callId, { tool, seq: event.seq });
        break;
      }
      case "tool/result":
      case "tool/error": {
        const callId = stringField(data.callId) ?? "";
        running.delete(callId);
        const known = calls.get(callId);
        // The call names the tool: some adapters (Claude) report results as "tool".
        const tool = known?.tool ?? stringField(data.tool) ?? "tool";
        const input = data.input && typeof data.input === "object" && !Array.isArray(data.input)
          ? data.input as JsonObject
          : known?.input ?? {};
        const error = event.type === "tool/error" ? stringField(data.error) ?? "failed" : undefined;
        const command = commandOf(input);
        if (command && !isFileMutatingTool(tool)) {
          commands.push({ callId, command, ...(error ? { error } : {}) });
          if (commands.length > WORK_MAX_COMMANDS) commands.shift();
        } else if (error) {
          failures.push({ tool, error });
          if (failures.length > WORK_MAX_FAILURES) failures.shift();
        }
        if (event.type === "tool/result") {
          const metadata = data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
            ? data.metadata as JsonObject
            : undefined;
          for (const path of extractChangedFiles(tool, input, metadata)) pushNewest(changed, path);
          if (READ_TOOL.test(tool) && !isFileMutatingTool(tool)) {
            const path = READ_PATH_KEYS.map((key) => stringField(input[key])).find(Boolean);
            if (path) {
              pushNewest(read, path);
              if (read.length > WORK_MAX_READ_FILES) read.shift();
            }
          }
        }
        break;
      }
      case "task/snapshot":
        plan = Array.isArray(data.items)
          ? (data.items as JsonObject[]).flatMap((item) => {
            const text = stringField(item?.text);
            return text ? [{ text, status: stringField(item.status) ?? "pending" }] : [];
          })
          : undefined;
        break;
      case "subagent/snapshot":
        subagents = Array.isArray(data.agents)
          ? (data.agents as JsonObject[]).flatMap((agent) => {
            const label = stringField(agent?.label);
            const status = stringField(agent?.status) ?? "";
            return label && !/^(?:done|completed|failed|cancell?ed)$/i.test(status) ? [{ label, status }] : [];
          })
          : undefined;
        break;
      default:
        break;
    }
  }

  const stop = lastTurnEvent?.type === "turn/stopped" ? lastTurnEvent.data as JsonObject : undefined;
  const stopReason = stringField(stop?.reason);
  const unresolvedTools = [...running.values()]
    .filter((call) => call.seq > lastPrompt)
    .map((call) => call.tool);
  const lastTurn: RuntimeEpochRecoveryWork["lastTurn"] = turnOpen
    ? { outcome: "unfinished", ...(unresolvedTools.length ? { unresolvedTools } : {}) }
    : stopReason === "aborted"
      ? { outcome: "stopped", ...(stringField(stop?.error) ? { reason: stringField(stop?.error)! } : {}) }
      : stopReason === "error"
        ? { outcome: "failed", ...(stringField(stop?.error) ? { reason: stringField(stop?.error)! } : {}) }
        : undefined;
  const openPlan = plan?.filter((item) => !/^(?:done|completed|cancell?ed)$/i.test(item.status));
  const recentChanged = changed.slice(-WORK_MAX_CHANGED_FILES).reverse();
  return {
    ...(firstRequest ? { firstRequest } : {}),
    ...(openPlan?.length ? { plan: openPlan.slice(0, WORK_MAX_PLAN) } : {}),
    ...(recentChanged.length ? { changedFiles: recentChanged } : {}),
    ...(changed.length > recentChanged.length ? { omittedChangedFiles: changed.length - recentChanged.length } : {}),
    ...(read.length ? { readFiles: read.toReversed() } : {}),
    ...(commands.length ? { commands: commands.map(({ command, error }) => ({ command, ...(error ? { error } : {}) })) } : {}),
    ...(failures.length ? { failures } : {}),
    ...(subagents?.length ? { subagents: subagents.slice(0, WORK_MAX_SUBAGENTS) } : {}),
    ...(lastTurn ? { lastTurn } : {}),
  };
}

function workSectionItems(input: RuntimeEpochRecoveryInput, dialogueKeepsFirstRequest: boolean): BudgetItem[] {
  const work = input.work;
  if (!work) return [];
  const items: BudgetItem[] = [];
  const turn = work.lastTurn;
  if (turn) {
    const said = turn.outcome === "unfinished"
      ? "Last turn: the previous runtime ended before this turn finished."
      : turn.outcome === "failed"
        ? `Last turn: failed${turn.reason ? ` (${shortLine(turn.reason, WORK_ERROR_CHARS)})` : ""}.`
        : `Last turn: stopped before it finished${turn.reason ? ` (${shortLine(turn.reason, WORK_ERROR_CHARS)})` : ""}.`;
    const tools = turn.unresolvedTools?.length
      ? ` Outcome unknown for: ${[...new Set(turn.unresolvedTools)].map((tool) => shortLine(tool, 80)).join(", ")}.`
      : "";
    items.push({ text: said + tools });
  }
  if (work.plan?.length) {
    items.push({ text: `Open plan:\n${work.plan.map((item) => `- [${shortLine(item.status, 20)}] ${shortLine(item.text, 200)}`).join("\n")}` });
  }
  if (work.subagents?.length) {
    items.push({ text: `Subagents not finished:\n${work.subagents.map((agent) => `- ${shortLine(agent.label, 120)}${agent.status ? ` (${shortLine(agent.status, 20)})` : ""}`).join("\n")}` });
  }
  if (work.failures?.length) {
    items.push({ text: `Recent tool failures:\n${work.failures.map((failure) => `- ${shortLine(failure.tool, 80)}: ${shortLine(failure.error, WORK_ERROR_CHARS)}`).join("\n")}` });
  }
  if (work.commands?.length) {
    items.push({ text: `Recent commands, oldest first:\n${work.commands.map((item) => `- ${shortLine(item.command, WORK_COMMAND_CHARS)}${item.error ? ` → failed: ${shortLine(item.error, WORK_ERROR_CHARS)}` : ""}`).join("\n")}` });
  }
  if (work.changedFiles?.length) {
    const more = work.omittedChangedFiles ? `\n(and ${work.omittedChangedFiles} older)` : "";
    items.push({ text: `Files changed in this session, newest first:\n${work.changedFiles.join("\n")}${more}` });
  }
  if (work.readFiles?.length) {
    items.push({ text: `Files read recently, newest first:\n${work.readFiles.join("\n")}` });
  }
  if (work.firstRequest && !dialogueKeepsFirstRequest) {
    items.push({ text: `The session's first request:\n${shortenMiddle(work.firstRequest.trim(), WORK_REQUEST_CHARS)}` });
  }
  return items;
}

/** Answered question cards as the person's messages, in place, for the larger
 *  budget. Dismissed cards and a subagent's mirrored ones are left out; a
 *  secret request is another event and never gets here. */
export function withQuestionCards(events: readonly SessionEvent[]): SessionEvent[] {
  const asked = new Map<string, readonly JsonObject[]>();
  return events.flatMap((event): SessionEvent[] => {
    if (event.type !== "question/asked" && event.type !== "question/answered") return [event];
    const data = event.data as JsonObject;
    const requestId = stringField(data.requestId);
    if (!requestId) return [];
    if (event.type === "question/asked") {
      if (data.sourceSessionId === undefined && Array.isArray(data.questions)) {
        asked.set(requestId, data.questions.filter((item): item is JsonObject => !!item && typeof item === "object" && !Array.isArray(item)));
      }
      return [];
    }
    const answers = data.answers;
    if (data.rejected === true || !answers || typeof answers !== "object" || Array.isArray(answers) || answers.__reject) return [];
    const lines = (asked.get(requestId) ?? []).flatMap((question, index) => {
      // The same keys a reply may use on its way to the harness.
      const value = Array.isArray(answers.answers)
        ? answers.answers[index]
        : answers[stringField(question.id) ?? `q${index + 1}`] ?? answers[String(index)];
      const answer = (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string" && !!item.trim()).join(", ");
      const text = stringField(question.question) ?? stringField(question.text) ?? "";
      return answer ? [`Question: ${shortenMiddle(text.trim(), CARD_QUESTION_CHARS)}\nAnswer: ${answer}`] : [];
    });
    if (!lines.length) return [];
    const { ignorable: _ignorable, ...rest } = event;
    return [{ ...rest, type: "user/message", data: { text: `[Answer on a question card]\n${lines.join("\n")}` } }];
  });
}

/** Texts a person wrote: not a wake, an automation's prompt or package context. */
export function personTexts(events: readonly SessionEvent[]): Set<string> {
  const texts = new Set<string>();
  for (const event of events) {
    const data = event.data as JsonObject;
    // A people-room message its author carried to the agent.
    const carried = event.type === "person/message" && data.carryToAgent === true;
    if (event.type !== "user/message" && !carried) continue;
    if (data.hiddenUserMessage === true || data.autoResume === true || data.keepAlive === true) continue;
    const text = stringField(data.text)?.trim();
    if (text) texts.add(text);
  }
  return texts;
}

/** `deriveMessages` names the author of a carried message before its text. */
const CARRIED_BY = /^Message from [^:\n]*: /;

export function dialogueFromMessages(
  messages: readonly ModelMessage[],
  byPerson?: ReadonlySet<string>,
): RuntimeEpochRecoveryDialogueLine[] {
  const out: RuntimeEpochRecoveryDialogueLine[] = [];
  for (const message of messages) {
    if (message.role === "tool") continue;
    const text = message.parts
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text.trim())
      .filter(Boolean)
      .join("\n");
    if (!text) continue;
    const attachments = message.parts
      .filter((part): part is { type: "file"; name: string; mime: string } => part.type === "file")
      .map((part) => ({ name: part.name, mime: part.mime }));
    out.push({
      role: message.role === "user" ? "user" : "assistant",
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(message.role === "user" && byPerson
        && message.parts.some((part) => part.type === "text"
          && (byPerson.has(part.text.trim()) || byPerson.has(part.text.trim().replace(CARRIED_BY, "")))) ? { person: true } : {}),
    });
  }
  return out;
}

export function formatRecoveryDialogueLine(line: RuntimeEpochRecoveryDialogueLine): string {
  const role = line.role === "user" ? "User" : "Assistant";
  const chunks = [`${role}: ${line.text}`];
  if (line.attachments?.length) {
    chunks.push(`Attachments: ${line.attachments.map(formatAttachmentRef).join("; ")}`);
  }
  return chunks.join("\n");
}

function formatAttachmentRef(ref: RuntimeEpochRecoveryAttachment): string {
  return ref.mime ? `${ref.name} (${ref.mime})` : ref.name;
}

/** Latest active objective from confirmed goal events. Completed/stopped goals are omitted. */
export function activeObjectiveFromEvents(events: readonly SessionEvent[]): string | undefined {
  let objective: string | undefined;
  let status: string | undefined;
  for (const event of events) {
    if (!event.type.startsWith("goal/")) continue;
    if (event.type === "goal/context-restored") continue;
    const data = event.data as { objective?: unknown };
    if (event.type === "goal/attached") {
      objective = typeof data.objective === "string" ? data.objective : undefined;
      status = "active";
      continue;
    }
    if (event.type === "goal/paused") status = "paused";
    else if (event.type === "goal/resumed") status = "active";
    else if (event.type === "goal/completed") status = "completed";
    else if (event.type === "goal/stuck") status = "stuck";
    else if (event.type === "goal/stopped") {
      objective = undefined;
      status = undefined;
    }
  }
  const trimmed = objective?.trim();
  return status === "active" && trimmed ? trimmed : undefined;
}

/** Attached knowledge snapshots from the event log (title + body). */
export function attachedKnowledge(events: readonly SessionEvent[]): RuntimeEpochRecoveryKnowledge[] {
  const out: RuntimeEpochRecoveryKnowledge[] = [];
  for (const event of events) {
    if (event.type !== "knowledge/attached") continue;
    const data = event.data as { title?: unknown; body?: unknown };
    const title = typeof data.title === "string" ? data.title.trim() : "";
    if (!title) continue;
    const body = typeof data.body === "string" ? data.body : "";
    out.push({ title, ...(body ? { body } : {}) });
  }
  return out;
}

/** Only include compaction rows that already carry summary text in Polyth state. */
export function compactionSummariesFromEvents(events: readonly SessionEvent[]): string[] {
  const out: string[] = [];
  for (const event of events) {
    if (event.type !== "session/compacted" && event.type !== "compaction/part-recorded") {
      continue;
    }
    const data = event.data as { summary?: unknown; text?: unknown };
    const summary = typeof data.summary === "string"
      ? data.summary
      : typeof data.text === "string" ? data.text : "";
    if (summary.trim()) out.push(summary.trim());
  }
  return out;
}

export function buildRuntimeEpochRecoveryContext(
  input: RuntimeEpochRecoveryInput,
  options: RuntimeEpochRecoveryOptions = {},
): RuntimeEpochRecoveryBuild {
  // Only what can reach the output is copied and redacted: the whole history of
  // a long session would hold the server's single thread for no benefit.
  const limits = boundedLimits(options.limits);
  const large = limits.maxChars > EPOCH_RECOVERY_MAX_CHARS;
  const selected = large ? selectLargeDialogue(input.dialogue, limits.maxMessages) : input.dialogue.slice(-limits.maxMessages);
  const omittedByCount = input.dialogue.length - selected.length;
  const firstDialogue = input.dialogue[0]?.text.trim();
  const keptFirst = selected[0] === input.dialogue[0]
    && firstDialogue !== undefined
    && input.work?.firstRequest?.trim() === firstDialogue;
  const sanitize = options.sanitize;
  input = JSON.parse(JSON.stringify(
    { ...input, dialogue: selected },
    (_key, value) => typeof value === "string" ? redactContinuity(sanitize ? sanitize(value) : value) : value,
  )) as RuntimeEpochRecoveryInput;
  const prefix = [
    `<polyth-runtime-epoch-recovery epoch="${input.epoch}" marker-seq="${input.markerSeq}">`,
    "Recovery context",
  ].join("\n");
  const note = ["Recovery note:", ...(input.reason === "snapshot"
    ? ["This conversation was imported as a Snapshot. Polyth owns its future history.", "Only confirmed canonical dialogue was transferred."]
    : input.reason === "fork"
      ? ["This conversation was forked from an earlier point of another chat. Polyth owns its history from here on.", "Only confirmed canonical dialogue up to the fork point was transferred; anything later in the original chat did not happen here."]
    : input.reason === "compaction" ? COMPACTION_RECOVERY_NOTE_LINES : [
      EPOCH_RECOVERY_NOTE_LINES[0],
      ...(input.replacedBecause ? [REPLACED_BECAUSE[input.replacedBecause]] : []),
      ...EPOCH_RECOVERY_NOTE_LINES.slice(1),
    ]),
    ...(input.reason === "harness-switch" ? [HARNESS_SWITCH_NOTE] : []),
    ...(input.reason ? [WORKSPACE_AUTHORITY_NOTE] : []),
    ...(input.workspace ? ["Current workspace: " + JSON.stringify(input.workspace)] : []),
  ].join("\n");
  const suffix = RECOVERY_CLOSE;
  const footerSlack = 220;
  const historyLine = input.historySessionId ? omittedHistoryLine(input.historySessionId) : "";
  const fixed = prefix.length + suffix.length + note.length + 8 + (historyLine ? historyLine.length + 1 : 0);
  const contentBudget = Math.max(0, limits.maxChars - fixed - footerSlack);

  const intentItems = intentSectionItems(input);
  const durable = durableSectionItems(input);
  const summaryItems = (input.summaries ?? [])
    .map((text) => text.trim())
    .filter(Boolean)
    .map((text) => ({ text }));
  const workItems = workSectionItems(input, keptFirst);
  const dialogueSource = input.dialogue;

  const shares = input.reason === "compaction" ? COMPACTION_RECOVERY_BUDGET_SHARE
    : large ? LARGE_RECOVERY_BUDGET_SHARE : EPOCH_RECOVERY_BUDGET_SHARE;
  const present = {
    intent: intentItems.length > 0,
    durable: durable.items.length > 0,
    summaries: summaryItems.length > 0,
    work: workItems.length > 0,
    dialogue: dialogueSource.length > 0,
  };
  const activeShare = (present.intent ? shares.intent : 0)
    + (present.durable ? shares.durable : 0)
    + (present.summaries ? shares.summaries : 0)
    + (present.work ? shares.work : 0)
    + (present.dialogue ? shares.dialogue : 0);
  const reserve = (share: number, hasContent: boolean): number => {
    if (!hasContent || activeShare <= 0) return 0;
    return Math.floor(contentBudget * (share / activeShare));
  };

  const intentFit = takeOldest(intentItems, reserve(shares.intent, present.intent));
  const durableFit = takeOldest(durable.items, reserve(shares.durable, present.durable));
  const summaryReserve = reserve(shares.summaries, present.summaries);
  // A compaction summary is the conversation itself: clip it to its share
  // rather than drop it whole for being a few characters long.
  const summaryFit = takeOldest(
    input.reason === "compaction"
      ? summaryItems.map((item) => item.text.length > summaryReserve
        ? { text: `${item.text.slice(0, Math.max(0, summaryReserve - 1)).trimEnd()}…` }
        : item)
      : summaryItems,
    summaryReserve,
  );
  const workFit = takeOldest(workItems, reserve(shares.work, present.work));
  const dialogueReserve = reserve(shares.dialogue, present.dialogue);
  // One long message must not push out the rest of the conversation, least of
  // all the newest ones. The person's words and the last replies get more room.
  const roomyLine = Math.max(MIN_LINE_CHARS, Math.floor(dialogueReserve * ROOMY_LINE_SHARE));
  const plainLine = Math.max(MIN_LINE_CHARS, Math.floor(dialogueReserve * PLAIN_LINE_SHARE));
  let shortenedMessages = 0;
  const dialogueItems = large ? [] : dialogueSource.map((line, index) => {
    const room = line.role === "user" || index >= dialogueSource.length - ROOMY_NEWEST_LINES ? roomyLine : plainLine;
    const text = shortenMiddle(line.text, room);
    if (text.length < line.text.length) shortenedMessages += 1;
    return { text: formatRecoveryDialogueLine({ ...line, text }) };
  });
  const dialogueFit = large ? fitLargeDialogue(dialogueSource, dialogueReserve) : takeNewest(dialogueItems, dialogueReserve);

  let leftover = contentBudget
    - usedLength(intentFit.kept)
    - usedLength(durableFit.kept)
    - usedLength(summaryFit.kept)
    - usedLength(workFit.kept)
    - usedLength(dialogueFit.kept);

  // With the larger budget agent replies take only what nothing else needs.
  leftover = large ? fillDialogue(dialogueFit, leftover, true) : fillNewest(dialogueFit, leftover);
  leftover = fillOldest(workFit, leftover);
  leftover = fillOldest(durableFit, leftover);
  leftover = fillOldest(summaryFit, leftover);
  leftover = fillOldest(intentFit, leftover);
  if (large) {
    fillDialogue(dialogueFit, leftover, false);
    shortenedMessages = dialogueFit.kept.filter((item) => item.shortened).length;
  }

  const intentBody = joinItems(intentFit.kept);
  const durableBody = joinItems(durableFit.kept);
  const summaryBody = joinItems(summaryFit.kept);
  const workBody = joinItems(workFit.kept);
  const dialogueBody = joinItems(dialogueFit.kept);

  const omittedMessages = omittedByCount + dialogueFit.omitted.length;
  const omittedPins = durable.pinItems - durableFit.kept.filter((item) => item.sourceEventSeq !== undefined).length;
  const omittedKnowledge = durable.knowledgeItems
    - durableFit.kept.filter((item) => item.text.startsWith("Attached knowledge:")).length;
  const omittedSummaries = summaryFit.omitted.length;
  const sectionsCapped: string[] = [];
  if (intentFit.omitted.length) sectionsCapped.push("intent");
  if (durableFit.omitted.length) sectionsCapped.push("durable");
  if (summaryFit.omitted.length) sectionsCapped.push("summaries");
  if (workFit.omitted.length) sectionsCapped.push("work");
  if (omittedMessages > 0) sectionsCapped.push("dialogue");

  const dialogueTitle = large ? SECTION_LARGE_DIALOGUE : SECTION_DIALOGUE;
  const footer = omissionFooter({
    omittedMessages,
    // A shortened message is as readable there as one left out.
    ...(omittedMessages + shortenedMessages > 0 ? { historyLine } : {}),
    omittedPins: Math.max(0, omittedPins),
    omittedKnowledge: Math.max(0, omittedKnowledge),
    omittedSummaries,
    sectionsCapped,
  });

  const pinnedSourceSeqs = durableFit.kept
    .map((item) => item.sourceEventSeq)
    .filter((seq): seq is number => seq !== undefined);

  const sections = [
    intentBody ? `${SECTION_INTENT}\n${intentBody}` : "",
    durableBody ? `${SECTION_DURABLE}\n${durableBody}` : "",
    summaryBody ? `${SECTION_SUMMARIES}\n${summaryBody}` : "",
    workBody ? `${SECTION_WORK}\n${workBody}` : "",
    dialogueBody ? `${dialogueTitle}\n${dialogueBody}` : "",
    footer,
    note,
  ].filter(Boolean);

  let recoveryContext = `${prefix}\n\n${escapeRecoveryText(sections.join("\n\n"))}\n${suffix}`;
  while (recoveryContext.length > limits.maxChars && dialogueFit.kept.length > 0) {
    // Oldest first; with the larger budget the person's words go last.
    const reply = large ? dialogueFit.kept.findIndex((item) => !item.person) : 0;
    const [dropped] = dialogueFit.kept.splice(Math.max(0, reply), 1);
    if (dropped) dialogueFit.omitted.unshift(dropped);
    const nextFooter = omissionFooter({
      historyLine,
      omittedMessages: omittedByCount + dialogueFit.omitted.length,
      omittedPins: Math.max(0, omittedPins),
      omittedKnowledge: Math.max(0, omittedKnowledge),
      omittedSummaries,
      sectionsCapped: sectionsCapped.includes("dialogue")
        ? sectionsCapped
        : [...sectionsCapped, "dialogue"],
    });
    const nextDialogue = joinItems(dialogueFit.kept);
    const nextSections = [
      intentBody ? `${SECTION_INTENT}\n${intentBody}` : "",
      durableBody ? `${SECTION_DURABLE}\n${durableBody}` : "",
      summaryBody ? `${SECTION_SUMMARIES}\n${summaryBody}` : "",
      workBody ? `${SECTION_WORK}\n${workBody}` : "",
      nextDialogue ? `${dialogueTitle}\n${nextDialogue}` : "",
      nextFooter,
      note,
    ].filter(Boolean);
    recoveryContext = `${prefix}\n\n${escapeRecoveryText(nextSections.join("\n\n"))}\n${suffix}`;
  }

  const omittedDialogue = omittedByCount + dialogueFit.omitted.length;
  const capped = omittedDialogue > 0 && !sectionsCapped.includes("dialogue")
    ? [...sectionsCapped, "dialogue"]
    : sectionsCapped;
  return {
    recoveryContext,
    omittedMessages: omittedDialogue,
    omittedPins: Math.max(0, omittedPins),
    omittedKnowledge: Math.max(0, omittedKnowledge),
    omittedSummaries,
    shortenedMessages,
    sectionsCapped: capped,
    sectionChars: {
      intent: intentBody.length,
      durable: durableBody.length,
      summaries: summaryBody.length,
      work: workBody.length,
      dialogue: joinItems(dialogueFit.kept).length,
    },
    goalRestored: Boolean(input.objective?.trim()) && durableFit.kept.some((item) =>
      item.text.startsWith("Active objective:")),
    pinnedSourceSeqs,
  };
}

/** Which lines get the larger budget's message slots: the newest few, then the
 *  person's, then agent replies, each newest first. Order is kept. */
function selectLargeDialogue(
  dialogue: readonly RuntimeEpochRecoveryDialogueLine[],
  maxMessages: number,
): readonly RuntimeEpochRecoveryDialogueLine[] {
  if (dialogue.length <= maxMessages) return dialogue;
  const chosen = new Set(dialogue.slice(-LARGE_TAIL_LINES));
  for (const person of [true, false]) {
    for (let i = dialogue.length - 1; i >= 0 && chosen.size < maxMessages; i--) {
      if ((dialogue[i]!.person === true) === person) chosen.add(dialogue[i]!);
    }
  }
  return dialogue.filter((line) => chosen.has(line));
}

/** Fills the larger budget: the newest lines, then every line of the person,
 *  shortened as much as it takes to keep the old ones, then agent replies. */
function fitLargeDialogue(
  dialogue: readonly RuntimeEpochRecoveryDialogueLine[],
  budget: number,
): { kept: BudgetItem[]; omitted: BudgetItem[] } {
  const roomy = Math.max(MIN_LINE_CHARS, Math.floor(budget * LARGE_ROOMY_LINE_SHARE));
  const plain = Math.max(MIN_LINE_CHARS, Math.floor(budget * LARGE_REPLY_LINE_SHARE));
  const itemAt = (order: number, max: number): BudgetItem => {
    const line = dialogue[order]!;
    const text = shortenMiddle(line.text, max);
    return {
      text: formatRecoveryDialogueLine({ ...line, text }),
      order,
      ...(line.person ? { person: true } : {}),
      ...(text.length < line.text.length ? { shortened: true } : {}),
    };
  };
  const tailStart = Math.max(0, dialogue.length - LARGE_TAIL_LINES);
  const tail: BudgetItem[] = [];
  const person: number[] = [];
  const replies: BudgetItem[] = [];
  for (let order = dialogue.length - 1; order >= 0; order--) {
    if (order >= tailStart) tail.push(itemAt(order, dialogue[order]!.person || order >= dialogue.length - ROOMY_NEWEST_LINES ? roomy : plain));
    else if (dialogue[order]!.person) person.push(order);
    else replies.push(itemAt(order, plain));
  }
  const fit = { kept: [] as BudgetItem[], omitted: tail };
  let left = fillDialogue(fit, budget);
  let asked: BudgetItem[] = [];
  for (const max of LARGE_PERSON_LINE_CHARS) {
    asked = person.map((order) => itemAt(order, max));
    if (usedLength(asked) <= left * LARGE_PERSON_SHARE) break;
  }
  for (const items of [asked, replies]) {
    fit.omitted.push(...items);
    left = fillDialogue(fit, left);
  }
  return fit;
}

/** Moves what fits from `omitted` to `kept`, newest first, and restores the
 *  conversation's order. `person` limits it to one side. */
function fillDialogue(
  fit: { kept: BudgetItem[]; omitted: BudgetItem[] },
  leftover: number,
  person?: boolean,
): number {
  const byOrder = (a: BudgetItem, b: BudgetItem): number => a.order! - b.order!;
  const still: BudgetItem[] = [];
  for (const item of fit.omitted.toSorted((a, b) => byOrder(b, a))) {
    const size = item.text.length + (fit.kept.length > 0 ? 2 : 0);
    if (size > leftover || (person !== undefined && (item.person === true) !== person)) {
      still.push(item);
      continue;
    }
    fit.kept.push(item);
    leftover -= size;
  }
  fit.kept.sort(byOrder);
  fit.omitted = still.sort(byOrder);
  return leftover;
}

function intentSectionItems(input: RuntimeEpochRecoveryInput): BudgetItem[] {
  const items: BudgetItem[] = [];
  const agent = input.agent?.trim();
  if (agent) items.push({ text: `Selected agent: ${agent}` });
  const behavior = input.behavior?.trim();
  if (behavior) items.push({ text: `Session instructions:\n${behavior}` });
  return items;
}

function durableSectionItems(input: RuntimeEpochRecoveryInput): {
  items: BudgetItem[];
  pinItems: number;
  knowledgeItems: number;
} {
  const items: BudgetItem[] = [];
  const objective = input.objective?.trim();
  if (objective) items.push({ text: `Active objective:\n${objective}` });
  const pins = input.pinned ?? [];
  for (const pin of pins) {
    const text = pin.text.trim();
    if (!text) continue;
    items.push({
      text: `[${pin.role} message]\n${text}`,
      sourceEventSeq: pin.sourceEventSeq,
    });
  }
  const knowledge = input.knowledge ?? [];
  for (const item of knowledge) {
    const title = item.title.trim();
    if (!title) continue;
    const body = item.body?.trim();
    items.push({
      text: body ? `Attached knowledge:\n${title}\n${body}` : `Attached knowledge:\n${title}`,
    });
  }
  return { items, pinItems: pins.length, knowledgeItems: knowledge.length };
}

function takeOldest(items: readonly BudgetItem[], budget: number): {
  kept: BudgetItem[];
  omitted: BudgetItem[];
} {
  const kept: BudgetItem[] = [];
  let used = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const extra = kept.length > 0 ? 2 : 0;
    if (used + extra + item.text.length > budget) {
      return { kept, omitted: items.slice(i).slice() };
    }
    kept.push(item);
    used += extra + item.text.length;
  }
  return { kept, omitted: [] };
}

function takeNewest(items: readonly BudgetItem[], budget: number): {
  kept: BudgetItem[];
  omitted: BudgetItem[];
} {
  const keptRev: BudgetItem[] = [];
  let used = 0;
  let cut = items.length;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    const extra = keptRev.length > 0 ? 2 : 0;
    if (used + extra + item.text.length > budget) {
      cut = i + 1;
      break;
    }
    keptRev.push(item);
    used += extra + item.text.length;
    cut = i;
  }
  return { kept: keptRev.reverse(), omitted: items.slice(0, cut) };
}

function fillOldest(
  fit: { kept: BudgetItem[]; omitted: BudgetItem[] },
  leftover: number,
): number {
  const still: BudgetItem[] = [];
  for (const item of fit.omitted) {
    const extra = fit.kept.length > 0 ? 2 : 0;
    if (extra + item.text.length > leftover) {
      still.push(item);
      continue;
    }
    fit.kept.push(item);
    leftover -= extra + item.text.length;
  }
  fit.omitted = still;
  return leftover;
}

function fillNewest(
  fit: { kept: BudgetItem[]; omitted: BudgetItem[] },
  leftover: number,
): number {
  const still: BudgetItem[] = [];
  for (let i = fit.omitted.length - 1; i >= 0; i--) {
    const item = fit.omitted[i]!;
    const extra = fit.kept.length > 0 ? 2 : 0;
    if (extra + item.text.length > leftover) {
      still.unshift(item);
      continue;
    }
    fit.kept.unshift(item);
    leftover -= extra + item.text.length;
  }
  fit.omitted = still;
  return leftover;
}

function usedLength(items: readonly BudgetItem[]): number {
  if (items.length === 0) return 0;
  return items.reduce((sum, item) => sum + item.text.length, 0) + 2 * (items.length - 1);
}

function joinItems(items: readonly BudgetItem[]): string {
  return items.map((item) => item.text).join("\n\n");
}

function omissionFooter(input: {
  omittedMessages: number;
  omittedPins: number;
  omittedKnowledge: number;
  omittedSummaries: number;
  sectionsCapped: readonly string[];
  /** Said after the counts, when the agent can read the rest itself. */
  historyLine?: string;
}): string {
  const parts: string[] = [];
  if (input.omittedMessages > 0) {
    parts.push(
      input.omittedMessages === 1
        ? "1 older confirmed message"
        : `${input.omittedMessages} older confirmed messages`,
    );
  }
  if (input.omittedPins > 0) {
    parts.push(input.omittedPins === 1 ? "1 pinned item" : `${input.omittedPins} pinned items`);
  }
  if (input.omittedKnowledge > 0) {
    parts.push(
      input.omittedKnowledge === 1 ? "1 knowledge item" : `${input.omittedKnowledge} knowledge items`,
    );
  }
  if (input.omittedSummaries > 0) {
    parts.push(
      input.omittedSummaries === 1 ? "1 summary" : `${input.omittedSummaries} summaries`,
    );
  }
  if (input.sectionsCapped.includes("intent") && !parts.some((part) => part.includes("instructions"))) {
    parts.push("session instructions hit their budget");
  }
  if (input.sectionsCapped.includes("durable") && input.omittedPins === 0 && input.omittedKnowledge === 0) {
    parts.push("durable context hit its budget");
  }
  return [parts.length ? `Omitted: ${parts.join("; ")}.` : "", input.historyLine].filter(Boolean).join("\n");
}
