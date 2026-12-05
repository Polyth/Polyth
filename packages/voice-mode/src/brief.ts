// The spoken brief of one conversation: what state it is in, what was asked,
// what is being done, what was answered and what waits for the person. Every
// fact is taken from a canonical session event and nothing else, and
// `briefSentences` only fills fixed templates with those facts: no model words
// them, so what is said aloud is what happened. Tool output and file content
// are never read, and a Credential Vault or secret request is named without
// any of its detail. Pure and browser-safe; `briefRoutes.ts` reads history.
import type { SessionEvent } from "@polyth/contracts";
import { createSpeakableStream } from "@polyth/dictation";
import type { ToolActivityDescription, ToolActivityKind } from "@polyth/web-sdk";
import type { BriefPhrases } from "./briefPhrases.ts";
import { keyArgument, scrub } from "./narrateRoutes.ts";
import { actionPhrase } from "./narration.ts";

export type BriefState = "idle" | "working" | "needs-input";

export interface BriefStep {
  kind: ToolActivityKind;
  /** The step's one key argument, scrubbed and trimmed; "" when it has none. */
  argument: string;
  /** What is safe to say of it: a file name, program or site. */
  target?: string;
  outcome: "running" | "ok" | "failed";
}

export interface BriefQuestion {
  title?: string;
  prompt: string;
  /** The labels of the offered choices. */
  options: string[];
}

/** A pending request, in the words of its on-screen card. */
export type BriefRequest =
  | { kind: "permission"; title?: string; lines: string[] }
  | { kind: "question"; questions: BriefQuestion[] }
  /** A credential or secret request: answered on screen, never read out. */
  | { kind: "secret" };

export interface VoiceBrief {
  state: BriefState;
  /** When the brief was made (ms since epoch): "how long" is counted to here. */
  asOf: number;
  /** The person's last message, cut at a word. */
  message?: string;
  /** When the running turn started (event time). */
  turnStartedAt?: number;
  /** The step in progress. */
  current?: BriefStep;
  /** The latest steps finished since that message, oldest first. */
  finished: BriefStep[];
  /** All steps finished since that message, and how many of them failed. */
  stepCount: number;
  failedCount: number;
  /** The opening of the last finished answer; `earlier` when it was given
   *  before the person's last message. */
  answer?: { text: string; earlier: boolean };
  /** The oldest request that waits for the person. */
  request?: BriefRequest;
  otherRequests: number;
  /** The history read did not reach the person's last message: the step
   *  counts are only of what was read. */
  partial?: true;
}

export const BRIEF_MESSAGE_CHARS = 160;
export const BRIEF_ANSWER_CHARS = 240;
const BRIEF_STEPS = 12;
/** An answer's opening is looked for in this much of it. */
const ANSWER_SCAN_CHARS = 20_000;
const CARD_LINES = 6;
const CARD_CHARS = 600;
const QUESTIONS = 4;
const OPTIONS = 8;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const str = (value: unknown): string => typeof value === "string" ? value : "";

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const flat = (value: string): string => value.replace(/\s+/g, " ").trim();

/** At most `max` characters, cut at a word and marked with "…". */
export function cutWords(value: string, max: number): string {
  const text = flat(value);
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const space = head.lastIndexOf(" ");
  // A word boundary just past the limit keeps the last whole word.
  const cut = text[max] === " " ? head : space > max / 2 ? head.slice(0, space) : head.replace(/[\uD800-\uDBFF]$/, "");
  return `${cut.replace(/[,;:\s]+$/, "")}…`;
}

/** The first whole sentences of an answer, as speech would read it: code
 *  blocks and tables left out, links reduced to their words. */
export function answerOpening(text: string): string {
  const stream = createSpeakableStream({ minChars: 1, maxChars: ANSWER_SCAN_CHARS });
  const sentences = [...stream.push(`${text.slice(0, ANSWER_SCAN_CHARS)}\n`), ...stream.flush()];
  let opening = "";
  for (const sentence of sentences) {
    if (!opening) {
      opening = sentence;
      if (opening.length > BRIEF_ANSWER_CHARS) return cutWords(opening, BRIEF_ANSWER_CHARS);
      continue;
    }
    // A heading or list item without its own stop still ends here.
    const next = `${opening}${/[.!?…。！？:;؟]["'”’)\]]*$/.test(opening) ? "" : "."} ${sentence}`;
    if (next.length > BRIEF_ANSWER_CHARS) break;
    opening = next;
  }
  return opening;
}

/** A message a person wrote and sees, not one the server added. */
export function isPersonMessage(event: SessionEvent): boolean {
  if (event.type !== "user/message") return false;
  const data = record(event.data);
  return data.githubConflictResolution !== true && data.hiddenUserMessage !== true
    && data.autoResume !== true && data.displayText !== "";
}

/** Each `<polyth-…>…</polyth-…>` block as one space. A scan, since any regex
 *  for it (lazy body, back-reference) is quadratic on many unclosed tags. */
const dropPolythBlocks = (text: string): string => {
  const closes = new Map<string, number[]>();
  for (const close of text.matchAll(/<\/(polyth-[\w-]+)>/g)) {
    const list = closes.get(close[1]!) ?? [];
    list.push(close.index);
    closes.set(close[1]!, list);
  }
  if (closes.size === 0) return text;
  const cursor = new Map<string, number>();
  let out = "";
  let at = 0;
  let gt = -1;
  for (const open of text.matchAll(/<(polyth-[\w-]+)/g)) {
    const name = open[1]!;
    const list = closes.get(name);
    if (open.index < at || !list) continue;
    const head = open.index + open[0].length;
    if (gt < head) gt = text.indexOf(">", head);
    if (gt < 0) break;
    let i = cursor.get(name) ?? 0;
    while (i < list.length && list[i]! <= gt) i++;
    cursor.set(name, i);
    if (i === list.length) continue;
    out += `${text.slice(at, open.index)} `;
    at = list[i]! + name.length + 3;
  }
  return out + text.slice(at);
};

const messageText = (event: SessionEvent): string => {
  const data = record(event.data);
  const shown = typeof data.displayText === "string" ? data.displayText : str(data.text);
  return cutWords(dropPolythBlocks(shown), BRIEF_MESSAGE_CHARS);
};

/** Tools and commands that reach the Credential Vault. */
const CREDENTIAL = /secure-safe\.(?:credential|polyth)|credential[_-]vault[_-](?:run|request|list)|fill[_-]from[_-]vault|POLYTH_SAFE_/i;

// ---------------------------------------------------------------- steps

const commandOf = (input: Record<string, unknown>): string => {
  const value = input.command ?? input.cmd;
  return Array.isArray(value) ? strings(value).join(" ") : str(value);
};

/** The command without its leading variable assignments. */
const bareCommand = (command: string): string =>
  command.trim().replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "");

function shellKind(command: string): ToolActivityKind {
  const bare = bareCommand(command);
  const program = (bare.split(/\s+/)[0] ?? "").split("/").at(-1) ?? "";
  if (/^(?:rg|grep|egrep|fgrep|fd)$/.test(program)) return "search";
  if (/^(?:cat|head|tail|less|more|bat|nl)$/.test(program)) return "read";
  if (/^(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|check|lint|build)\b/.test(bare)
    || /^node(?:\s+--[\w-]+(?:=\S+)?)*\s+(?:--test(?:\s|$)|\S*run-tests\.mjs)/.test(bare)
    || /^(?:pytest|(?:cargo|go)\s+test)\b/.test(bare)) return "test";
  if (/^git\s+(?:diff|status|log|show|blame)\b/.test(bare)) return "git";
  return "shell";
}

/** A few plain words, never a regex, code or a scrubbed value. */
const speakable = (value: string, max: number): string | undefined => {
  if (!value || /[\\^$|*+?()[\]{}<>=;…]/.test(value)) return undefined;
  const words = flat(value.replace(/[^\p{L}\p{N}\s._-]+/gu, " "));
  return words && words.length <= max && /\p{L}/u.test(words) ? words : undefined;
};

/** One tool call as a kind of action, its key argument and what may be said
 *  of it (the host's classification is browser-only, so the common names are
 *  read here). */
export function describeStep(tool: string, input: Record<string, unknown>): Omit<BriefStep, "outcome"> {
  const command = commandOf(input);
  if (CREDENTIAL.test(tool) || CREDENTIAL.test(command)) return { kind: "tool", argument: "" };
  const argument = keyArgument(input) || keyArgument({ command });
  // indexOf, not /^mcp__(.+?)__(.+)$/, which is quadratic on a long name.
  const split = tool.startsWith("mcp__") ? tool.indexOf("__", 6) : -1;
  const mcp = split > 0 && split + 2 < tool.length ? [tool.slice(5, split), tool.slice(split + 2)] as const : undefined;
  const own = mcp?.[0] === "polyth-agent-tools";
  const name = (own ? mcp[1] : tool).toLowerCase();
  const step = (kind: ToolActivityKind, target?: string): Omit<BriefStep, "outcome"> =>
    ({ kind, argument, ...(target ? { target } : {}) });
  if (mcp && !own) return step("mcp", speakable(mcp[0], 30));
  if (name === "polyth" && input.action === "agent.spawn") return step("subagent");
  if (/^(?:bash|shell|shell_command|run_shell|run_command|exec|execute|exec_command|terminal)$/.test(name)) {
    const kind = shellKind(command);
    const program = (bareCommand(command).split(/\s+/)[0] ?? "").split("/").at(-1) ?? "";
    return step(kind, kind === "shell" ? speakable(scrub(program), 24) : undefined);
  }
  if (/todo|update_plan|^task(?:create|update|list|get)$/.test(name)) return step("plan");
  if (/(?:^|[_:/.-])(?:subagent|agent|task)(?:[_:/.-]|$)/.test(name)) return step("subagent");
  if (/browser/.test(name)) return step("browser");
  if (/mcp|github|linear|slack|notion|figma/.test(name)) return step("mcp");
  if (/web|fetch|url|http/.test(name)) {
    try {
      return step("web", speakable(new URL(str(input.url)).host.replace(/^www\./, ""), 40));
    } catch {
      return step("web");
    }
  }
  if (/grep|glob|search|find/.test(name)) return step("search", speakable(scrub(str(input.pattern) || str(input.query)), 40));
  const path = str(input.file_path) || str(input.filePath) || str(input.path) || str(input.file) || str(input.notebook_path);
  const file = scrub(path.split(/[\\/]/).filter(Boolean).at(-1) ?? "");
  const target = file.length <= 60 && !file.includes("…") ? file : "";
  if (/delete|remove|unlink/.test(name)) return step("delete", target);
  if (/move|rename/.test(name)) return step("move");
  if (/create|mkdir|touch/.test(name)) return step("create", target);
  if (/patch|edit|replace/.test(name)) return step("edit", target);
  if (/write|save/.test(name)) return step("write", target);
  if (/read|view|file/.test(name)) return step("read", target);
  if (/test|check|lint|build/.test(name)) return step("test");
  if (/^git(?:[_:/.-]|$)/.test(name)) return step("git");
  return step("tool", speakable(name.replace(/[-_]+/g, " "), 30));
}

interface TrackedStep {
  step: BriefStep;
  seq: number;
  doneSeq?: number;
}

function readSteps(events: readonly SessionEvent[]): TrackedStep[] {
  const out: TrackedStep[] = [];
  let open = new Map<string, TrackedStep>();
  for (const event of events) {
    if (event.type === "turn/started" || event.type === "turn/stopped") {
      open = new Map();
      continue;
    }
    const call = event.type === "tool/call" || event.type === "tool/started";
    if (!call && event.type !== "tool/result" && event.type !== "tool/error") continue;
    const data = record(event.data);
    const id = str(data.callId) || `seq-${event.seq}`;
    const described = () => describeStep(str(data.tool) || "tool", record(data.input));
    let tracked = open.get(id);
    if (!tracked) {
      tracked = { step: { ...described(), outcome: "running" }, seq: event.seq };
      open.set(id, tracked);
      out.push(tracked);
    } else if (call && !tracked.step.argument && Object.keys(record(data.input)).length) {
      // A pending call whose input arrived with its start.
      tracked.step = { ...described(), outcome: tracked.step.outcome };
    }
    if (!call) {
      tracked.step.outcome = event.type === "tool/error" ? "failed" : "ok";
      tracked.doneSeq = event.seq;
    }
  }
  return out;
}

// ---------------------------------------------------------------- answer

interface AnswerPart {
  text: string;
  final: boolean;
  seq: number;
}

/** The last completed turn that said something: its closing text. */
function lastAnswer(events: readonly SessionEvent[], truncated: boolean): { opening: string; seq: number } | null {
  let answer: { opening: string; seq: number } | null = null;
  let parts = new Map<string, AnswerPart>();
  let lastToolSeq = 0;
  // Chunks of a turn whose beginning was not read may miss its opening.
  let whole = !truncated;
  for (const event of events) {
    const data = record(event.data);
    if (event.type === "assistant/chunk" || event.type === "assistant/message") {
      const id = str(data.partId);
      const part = parts.get(id) ?? { text: "", final: false, seq: event.seq };
      if (event.type === "assistant/message") {
        parts.set(id, { text: str(data.text), final: true, seq: event.seq });
      } else if (!part.final) {
        parts.set(id, { text: part.text + str(data.text), final: false, seq: event.seq });
      }
    } else if (event.type.startsWith("tool/")) {
      lastToolSeq = event.seq;
    } else if (event.type === "turn/started" || event.type === "turn/stopped") {
      if (event.type === "turn/stopped" && data.reason === "completed") {
        const said = [...parts.values()].filter((part) => (part.final || whole) && part.text.trim());
        const closing = said.filter((part) => part.seq > lastToolSeq);
        const chosen = closing.length ? closing : said.slice(-1);
        if (chosen.length) {
          const opening = answerOpening(chosen.map((part) => part.text).join("\n\n"));
          // An answer with nothing to read leaves none, never an older one.
          answer = opening ? { opening, seq: chosen[0]!.seq } : null;
        }
      }
      parts = new Map();
      lastToolSeq = 0;
      whole = true;
    }
  }
  return answer;
}

// ---------------------------------------------------------------- requests

const CLOSES: Readonly<Record<string, string>> = {
  "permission/resolved": "permission",
  "permission/expired": "permission",
  "question/answered": "question",
  "question/expired": "question",
  "secret/resolved": "secret",
  "secret/expired": "secret",
};

function permissionRequest(data: Record<string, unknown>): BriefRequest {
  const preview = record(data.preview);
  const patterns = strings(data.patterns);
  const shown = strings(preview.lines);
  const permission = str(data.permission);
  const tool = str(data.tool);
  if ([permission, tool, ...patterns, ...shown].some((value) => CREDENTIAL.test(value))) return { kind: "secret" };
  // As on the card: a title that only repeats the permission or tool is hidden.
  const heading = flat(str(preview.title));
  const repeats = [permission, tool].some((value) => value.trim().toLocaleLowerCase() === heading.toLocaleLowerCase());
  const lines = (shown.length ? shown : patterns).slice(0, CARD_LINES)
    .map((line) => cutWords(line, CARD_CHARS)).filter(Boolean);
  const title = heading && !repeats ? cutWords(heading, CARD_CHARS) : lines.length ? "" : permission;
  return { kind: "permission", ...(title ? { title } : {}), lines };
}

function questionRequest(data: Record<string, unknown>): BriefRequest {
  const items = (Array.isArray(data.questions) ? data.questions : []).map(record);
  if (items.some((item) => item.type === "secure_safe" || record(item.metadata).secureSafe === true)) return { kind: "secret" };
  const questions = items.slice(0, QUESTIONS).map((item): BriefQuestion => {
    const title = cutWords(str(item.title), CARD_CHARS);
    const prompt = str(item.prompt) || str(item.question) || str(item.text) || str(item.message);
    const list = Array.isArray(item.options) ? item.options : Array.isArray(item.choices) ? item.choices : [];
    const options = list.slice(0, OPTIONS).map((option) => {
      if (typeof option === "string") return option;
      const value = record(option);
      return str(value.label) || str(value.value) || str(value.id);
    });
    return {
      ...(title ? { title } : {}),
      prompt: cutWords(prompt, CARD_CHARS),
      options: options.map((option) => cutWords(option, CARD_CHARS)).filter(Boolean),
    };
  }).filter((question) => question.prompt || question.title);
  return { kind: "question", questions };
}

function openRequests(events: readonly SessionEvent[]): BriefRequest[] {
  const open = new Map<string, BriefRequest>();
  for (const event of events) {
    const data = record(event.data);
    const id = str(data.requestId);
    if (!id) continue;
    if (event.type === "permission/requested") open.set(`permission:${id}`, permissionRequest(data));
    else if (event.type === "question/asked") open.set(`question:${id}`, questionRequest(data));
    else if (event.type === "secret/requested") open.set(`secret:${id}`, { kind: "secret" });
    else if (CLOSES[event.type]) open.delete(`${CLOSES[event.type]}:${id}`);
  }
  return [...open.values()];
}

// ---------------------------------------------------------------- brief

export interface BuildBriefOptions {
  now: number;
  /** Older history exists than what is given. */
  truncated?: boolean;
}

/** `events` are the visible history (rewound events removed), in order. */
export function buildBrief(events: readonly SessionEvent[], options: BuildBriefOptions): VoiceBrief {
  const truncated = options.truncated === true;
  const said = events.findLast(isPersonMessage);
  const started = events.findLastIndex((event) => event.type === "turn/started");
  const stopped = events.findLastIndex((event) => event.type === "turn/stopped");
  // With both ends of a long turn out of reach, its work says it is running.
  const running = started > stopped || (started < 0 && stopped < 0 && truncated
    && events.some((event) => event.type.startsWith("tool/") || event.type.startsWith("assistant/")));
  const requests = openRequests(events);
  const steps = readSteps(events);
  const startSeq = running && started >= 0 ? events[started]!.seq : 0;
  const current = running ? steps.findLast((item) => item.step.outcome === "running" && item.seq >= startSeq) : undefined;
  const finished = steps.filter((item) => item.doneSeq !== undefined && item.doneSeq > (said?.seq ?? 0));
  const answer = lastAnswer(events, truncated);
  const message = said ? messageText(said) : "";
  return {
    state: requests.length ? "needs-input" : running ? "working" : "idle",
    asOf: options.now,
    ...(message ? { message } : {}),
    ...(running && started >= 0 ? { turnStartedAt: events[started]!.time } : {}),
    ...(current ? { current: current.step } : {}),
    finished: finished.slice(-BRIEF_STEPS).map((item) => item.step),
    stepCount: finished.length,
    failedCount: finished.filter((item) => item.step.outcome === "failed").length,
    ...(answer ? { answer: { text: answer.opening, earlier: Boolean(said && answer.seq < said.seq) } } : {}),
    ...(requests[0] ? { request: requests[0] } : {}),
    otherRequests: Math.max(0, requests.length - 1),
    ...(truncated && !said ? { partial: true as const } : {}),
  };
}

// ---------------------------------------------------------------- sentences

/** `value` goes in as it is: `$` in it means nothing. */
const fill = (template: string, name: string, value: string): string =>
  template.replace(`{${name}}`, () => value);

/** The brief as short sentences, in a fixed order: state and how long, the
 *  step in progress, what was asked, how the last answer began, what waits for
 *  the person. A fact that is absent says nothing. */
export function briefSentences(brief: VoiceBrief, phrases: BriefPhrases): string[] {
  const out: string[] = [];
  const say = (value: string) => {
    out.push(/[.!?。！？…؟]["'”’“»)\]]*$/.test(value) ? value : `${value}${phrases.steps.period}`);
  };
  const minutes = brief.turnStartedAt === undefined ? undefined
    : Math.max(0, Math.floor((brief.asOf - brief.turnStartedAt) / 60_000));
  const duration = minutes
    ? new Intl.NumberFormat(phrases.locale, { style: "unit", unit: "minute", unitDisplay: "long" }).format(minutes)
    : "";

  if (brief.state === "idle") say(phrases.idle);
  else if (brief.state === "needs-input") say(duration ? fill(phrases.needsInputFor, "duration", duration) : phrases.needsInput);
  else if (duration) say(fill(phrases.workingFor, "duration", duration));
  else say(minutes === undefined ? phrases.working : phrases.workingUnderMinute);

  // A step that waits for the person is not in progress.
  if (brief.state === "working" && brief.current) {
    const description: ToolActivityDescription = {
      kind: brief.current.kind,
      ...(brief.current.target ? { target: brief.current.target } : {}),
    };
    say(actionPhrase(description, phrases.steps));
  }
  if (brief.message) say(fill(phrases.asked, "text", brief.message));
  if (brief.answer) say(fill(brief.answer.earlier ? phrases.earlierAnswer : phrases.answer, "text", brief.answer.text));

  const request = brief.request;
  if (request?.kind === "secret") say(phrases.secret);
  else if (request?.kind === "permission") {
    const [first, ...rest] = [...(request.title ? [request.title] : []), ...request.lines];
    if (first) say(fill(phrases.permission, "text", first));
    rest.forEach(say);
  } else if (request?.kind === "question") {
    for (const question of request.questions) {
      say(fill(phrases.question, "text", question.prompt || question.title!));
      if (question.options.length) say(fill(phrases.options, "text", question.options.join("; ")));
    }
  }
  if (brief.otherRequests > 0) say(fill(phrases.moreRequests, "count", String(brief.otherRequests)));
  return out;
}
