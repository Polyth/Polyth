// The report contract: how a run tells the person what it amounts to. The
// last `Report:` line of the run's final message carries a signal and a
// headline; `Remember:` lines are durable notes the agent keeps in its
// memory or its notebook. Pure and browser-safe: the server parses settled runs with it and
// the editor's preview shows the same instructions the agent receives.
import { SESSION_MENTION_SCHEME, sessionReferences, settingsChangeLines, settingsChangePlace, withoutSessionLinks, type SettingsAsk } from "@polyth/contracts";
import type { AgentRunArtifact } from "./index.ts";

/** quiet: nothing worth the person's time (filed silently); update: worth
 *  reading; alert: needs the person's attention soon. */
export type AgentSignal = "quiet" | "update" | "alert";

export const AGENT_SIGNALS: readonly AgentSignal[] = ["quiet", "update", "alert"];

/** Who hears about a finished run: only alerts (default), every update, nobody. */
export type AgentNotifyPolicy = "alerts" | "updates" | "off";

/** Something only the person can do: a decision, a review, a sign-in. */
/** What the person said to a request: go ahead, or do not. */
export type NeedAnswer = "yes" | "no";

export interface AgentNeed {
  text: string;
  /** "decision": the agent waits for a yes or no and acts on it itself
   *  (`Needs your OK:`). "question": it waits for an answer in words
   *  (`Asks you:`). Absent: something the person does themselves
   *  (`Needs you:`), which only they can call done. */
  kind?: "decision" | "question";
  /** The answers a question offers, in the agent's words; their own always do. */
  options?: string[];
  /** Several of `options` may be chosen together. */
  many?: boolean;
  /** Why, or what to do. */
  detail?: string;
  /** Where to do it: a web address (http/https), or the chat it is about
   *  (`polyth://session/<id>`). */
  url?: string;
  /** With a "decision": a change of Polyth that the person's yes makes. */
  change?: SettingsAsk;
  /** Settled: the person marked it done or answered it (`answer`), or the
   *  agent said it no longer waits (`Resolved:`) and what came of it (`note`). */
  done?: { at: number; by: "user" | "agent"; answer?: NeedAnswer; note?: string };
}

/** An earlier request the agent closes: its words, and what was settled. */
export interface ResolvedNeed {
  text: string;
  note?: string;
}

export interface AgentReport {
  /** Absent when the message carries no Report line. */
  signal?: AgentSignal;
  headline?: string;
  /** The message without its protocol lines (Report, Remember, Needs you, Asks you…). */
  body: string;
  /** Durable notes, in the order written. */
  remember: string[];
  /** What waits for the person, in the order written. */
  needs: AgentNeed[];
  /** Earlier requests the agent says no longer wait, in the order written. */
  resolved: ResolvedNeed[];
  /** Earlier requests it says the person's words did not settle
   *  (`Not resolved:`). */
  unresolved: string[];
  /** What the person asked to have done at the agent's next wake rather than
   *  now, in the order written (`Next wake:` lines). */
  nextWake: string[];
  /** What the person asked it to look after from now on (`Look after:`) and
   *  what no longer needs it (`Let go:`), in the order written. */
  lookAfter: string[];
  letGo: string[];
  /** What the run produced that the person may open (`Artifact:` lines), in
   *  the order written, deduped by ref and bounded. */
  artifacts: AgentRunArtifact[];
}

export const HEADLINE_LIMIT = 160;
export const REMEMBER_LINE_LIMIT = 300;
export const REMEMBER_PER_RUN = 8;
export const NEED_TEXT_LIMIT = 120;
export const NEED_DETAIL_LIMIT = 240;
export const NEEDS_PER_RUN = 3;
export const NEED_OPTIONS = 5;
export const NEED_OPTION_LIMIT = 60;
const URL_LIMIT = 500;
/** The notebook a person and an agent share; every run reads it. */
export const NOTEBOOK_LIMIT = 6_000;

/** How much of a line is read as protocol. Every value taken from it is cut far
 *  shorter; the body keeps the whole line. */
const PROTOCOL_LINE_LIMIT = 2_000;
// Markdown decoration a model may wrap around the keyword: "**Report:** …",
// "> Report: …", "- Report: …".
const DECOR = "[\\s>*_`~-]*";
// A model that writes to the person in their language often translates the
// keyword with the sentence ("Report: тихо — нових листів немає"). Unread,
// a quiet run is filed as news and notifies the person of nothing. Only
// words that mean nothing else at the start of a sentence are listed.
const SIGNAL_WORDS: Record<AgentSignal, readonly string[]> = {
  quiet: ["тихо", "тиша", "спокійно", "спокойно", "ruhig", "ruhe", "tranquilo", "silencio", "calme", "tranquillo", "silenzio", "cicho", "cisza", "spokojnie", "silêncio", "安静", "无事", "هادئ", "هدوء"],
  update: ["оновлення", "обновление", "актуализация", "aktualisierung", "actualización", "mise à jour", "aggiornamento", "aktualizacja", "atualização", "更新", "تحديث"],
  alert: ["тривога", "тревога", "увага", "alarm", "warnung", "alerta", "alerte", "allerta", "警报", "تنبيه"],
};
const TRANSLATED = Object.entries(SIGNAL_WORDS).flatMap(([signal, words]) => words.map((word) => [word, signal as AgentSignal] as const));
const SIGNAL_OF = new Map<string, AgentSignal>([["quiet", "quiet"], ["update", "update"], ["alert", "alert"], ...TRANSLATED]);
const SIGNAL_WORD = TRANSLATED.map(([word]) => word).sort((a, b) => b.length - a.length).join("|");
// The protocol's own words end where they always did (`\b`: also before a
// script written without spaces); a translated one ends where a letter or
// digit does not follow, in any script.
const REPORT_LINE = new RegExp(`^${DECOR}report${DECOR}:${DECOR}((?:quiet|update|alert)\\b|(?:${SIGNAL_WORD})(?![\\p{L}\\p{N}]))${DECOR}(?:[—–:|·-]+\\s*)?(.*)$`, "isu");
// Its signal forgotten ("Report: the token expires tomorrow"): read only as the
// last line, where nothing else begins so. An address stays a link in the text.
const BARE_REPORT_LINE = new RegExp(`^${DECOR}report${DECOR}:${DECOR}(?!\\S*://)(\\S.*)$`, "is");
const REMEMBER_LINE = new RegExp(`^${DECOR}remember${DECOR}:${DECOR}(.+)$`, "is");
// "Needs you: …" is the person's own to-do; "Needs your OK: …" asks for a yes
// or no the agent then acts on (group 1 says which).
const NEEDS_LINE = new RegExp(`^${DECOR}needs[ \\t]+you(r[ \\t]+(?:ok|okay|approval|decision))?${DECOR}:${DECOR}(.+)$`, "is");
// "Asks you: <question> — <answer> | <answer>"; "Asks you (several):" lets more
// than one be chosen (group 1).
const ASKS_LINE = new RegExp(`^${DECOR}asks[ \\t]+you(?:[ \\t]*[(,][ \\t]*(several|many|multiple)[ \\t]*\\)?)?${DECOR}:${DECOR}(.+)$`, "is");
const RESOLVED_LINE = new RegExp(`^${DECOR}resolved${DECOR}:${DECOR}(.+)$`, "is");
export const RESOLVED_PER_RUN = 6;
const RESOLVED_NOTE_LIMIT = 100;
const NOT_RESOLVED_LINE = new RegExp(`^${DECOR}not[ \\t]+resolved${DECOR}:${DECOR}(.+)$`, "is");
const NEXT_WAKE_LINE = new RegExp(`^${DECOR}next[ \\t]+wake${DECOR}:${DECOR}(.+)$`, "is");
export const NEXT_WAKE_LINE_LIMIT = 500;
export const NEXT_WAKE_PER_RUN = 3;
// "Look after: …" / "Let go: …" (group 1 or 2 says which).
const DUTY_LINE = new RegExp(`^${DECOR}(?:(look[ \\t]+after)|(let[ \\t]+go))${DECOR}:${DECOR}(.+)$`, "is");
export const DUTY_LINE_LIMIT = 500;
export const DUTIES_PER_RUN = 5;
// Only spaces after the colon: decoration there may be the path's own first
// character ("Artifact: _out/report.md"); `unwrapArtifactRef` takes off the
// Markdown around the ref instead.
const ARTIFACT_LINE = new RegExp(`^${DECOR}artifacts?${DECOR}:\\s*(.+)$`, "is");
export const ARTIFACTS_PER_REPORT = 12;
export const RUN_ARTIFACT_LIMIT = 24;
export const ARTIFACT_FILE_REF_LIMIT = 512;
export const ARTIFACT_LINK_REF_LIMIT = 2_048;
const ARTIFACT_TITLE_LIMIT = 120;
const FENCE = /^\s*(```|~~~)/;
const LINK = /<?\bhttps?:\/\/[^\s<>()]+>?/i;

/** The links to chats in a line; an id alone may be anything. */
const chatLinks = (line: string) => sessionReferences(line).filter(({ kind }) => kind !== "id");

/** The address of the first chat a line links to. */
const chatAddress = (line: string): string | undefined => {
  const [link] = chatLinks(line);
  return link && `${SESSION_MENTION_SCHEME}${link.id}`;
};

/** Whether a part of a line says anything beside its links to chats. */
const saysMore = (part: string): boolean =>
  /[\p{L}\p{N}]/u.test(chatLinks(part).reduceRight((rest, { from, to }) => rest.slice(0, from) + rest.slice(to), part));

const DASH = /\s[—–-]\s+/g;
/** Ends the words of a request in a line that names it again: what may hold a
 *  hyphen of its own. */
const LONG_DASH = /\s[—–]\s+/g;

/** A line cut at its dashes; one inside a chat's title cuts nothing. */
function dashParts(line: string, dash = DASH): string[] {
  const links = chatLinks(line);
  const parts: string[] = [];
  let at = 0;
  for (const cut of line.matchAll(dash)) {
    if (links.some(({ from, to }) => cut.index >= from && cut.index < to)) continue;
    parts.push(line.slice(at, cut.index));
    at = cut.index + cut[0].length;
  }
  return [...parts, line.slice(at)];
}

/** One bounded line of a note the agent reads again: a chat's link stays, for
 *  the title alone would not lead back to the chat. */
const cleanNote = (text: string, limit: number): string => {
  const plain = text.replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();
  if (plain.length <= limit) return plain;
  // Cut between words, never inside a chat's link, and never leave an
  // operator or a dash hanging ("… to parentId ===…").
  const split = chatLinks(plain).find(({ from, to }) => from > 0 && from < limit - 1 && to > limit - 1);
  const cut = plain.slice(0, split?.from ?? limit - 1);
  const space = cut.lastIndexOf(" ");
  const words = space >= limit * 0.7 ? cut.slice(0, space) : cut;
  return `${words.replace(/[\s,;:=<>!&|+([{–—-]+$/u, "") || words.trimEnd()}…`;
};

/** One bounded line of plain words, for the person. */
const clean = (text: string, limit: number): string => cleanNote(withoutSessionLinks(text), limit);

/** "<what> — <why> — <link>": the link may stand anywhere, or be a
 *  Markdown link around the words. A web address goes before a chat's. */
function parseNeed(raw: string, decision = false): AgentNeed | undefined {
  let text = raw;
  const chat = chatAddress(raw);
  let url = chat;
  const markdown = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/i.exec(text);
  if (markdown) {
    url = markdown[2];
    text = text.replace(markdown[0], markdown[1]!);
  } else {
    const found = LINK.exec(text);
    if (found) {
      url = found[0].replace(/^<|>$/g, "").replace(/[.,;:]+$/, "");
      text = text.replace(found[0], "");
    }
  }
  // An address taken out of the middle leaves its dash behind.
  const parts = dashParts(text).map((part) => part.replace(/^\s*[—–-]\s+/, "").trim()).filter((part) => !/^[—–:|·-]*$/.test(withoutSessionLinks(part)));
  const what = clean(parts[0] ?? "", NEED_TEXT_LIMIT);
  if (!what) return undefined;
  // The page draws the link by the chat's title: a part that is only the link
  // would say it twice.
  const why = parts.slice(1).filter((part) => url !== chat || saysMore(part));
  const detail = clean(why.join(" — "), NEED_DETAIL_LIMIT);
  return {
    text: what,
    ...(decision ? { kind: "decision" as const } : {}),
    ...(detail ? { detail } : {}),
    ...(url && url.length <= URL_LIMIT ? { url } : {}),
  };
}

/** A change of Polyth an agent asked for, as a request of its report. What it
 *  changes is in the words, so two asked for the same reason stay two; no long
 *  dash is, so a `Resolved:` line can name it whole. */
export const changeNeed = (change: SettingsAsk): AgentNeed => {
  const { card } = change;
  const what = clean(`${settingsChangePlace(card)}: ${settingsChangeLines(card).join("; ")}`, NEED_DETAIL_LIMIT);
  return { text: `${clean(card.why ?? "", NEED_TEXT_LIMIT)} (${what})`.trim().replace(LONG_DASH, ", "), kind: "decision", change };
};

/** What the agent is told when its request would reach them without a word of why, hours later. */
export const CHANGE_UNEXPLAINED = "Not asked yet: nobody is here, and they read it later. Call it again with \"why\": one short sentence to them, in their language, on what it gives them.";

/** What the agent is told once its request is on the report. */
export const CHANGE_KEPT = "Asked. The request is on your page, and you are woken with the answer. Go on without it. Write no \"Needs you\" or \"Needs your OK\" line for it: it is there already.";

/** "<question> — <answer> | <answer> | <answer>"; the answers are optional. */
function parseQuestion(raw: string, many: boolean): AgentNeed | undefined {
  const parts = dashParts(raw);
  const last = parts.length > 1 && parts.at(-1)!.includes("|") ? parts.pop()! : "";
  const text = clean(parts[0] ?? "", NEED_TEXT_LIMIT);
  if (!text) return undefined;
  const detail = clean(parts.slice(1).join(" — "), NEED_DETAIL_LIMIT);
  const chat = chatAddress(raw);
  const options = [...new Set(last.split("|").map((option) => clean(option, NEED_OPTION_LIMIT)).filter(Boolean))].slice(0, NEED_OPTIONS);
  return {
    text, kind: "question",
    ...(detail ? { detail } : {}),
    ...(chat ? { url: chat } : {}),
    ...(options.length > 1 ? { options, ...(many ? { many: true } : {}) } : {}),
  };
}

const posixRoot = (root: string | undefined): string | undefined => {
  const value = root?.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return value || undefined;
};

/** A project-relative POSIX path, or undefined when `raw` cannot be one:
 *  empty, NUL-bearing, longer than `ARTIFACT_FILE_REF_LIMIT`, holding `..`,
 *  a URL, or absolute without a known project root to make it relative to. */
export function safeArtifactPath(raw: string, projectRoot?: string): string | undefined {
  let value = raw.trim().replaceAll("\\", "/");
  if (!value || value.includes("\0") || value.includes("\n")) return undefined;
  // A scheme is a link (bare or in Markdown) or a virtual path, never a file
  // of the project.
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.includes("://")) return undefined;
  if (value.startsWith("/") || /^[A-Za-z]:\//.test(value)) {
    const root = posixRoot(projectRoot);
    if (!root || !value.startsWith(`${root}/`)) return undefined;
    value = value.slice(root.length + 1);
  }
  value = value.replace(/^(?:\.\/)+/, "");
  const parts = value.split("/").filter((part) => part && part !== ".");
  if (!parts.length || parts.some((part) => part === "..")) return undefined;
  const path = parts.join("/");
  return path.length <= ARTIFACT_FILE_REF_LIMIT ? path : undefined;
}

/** An http(s) link, or undefined for anything else (another scheme, garbage,
 *  longer than `ARTIFACT_LINK_REF_LIMIT`). */
export function safeArtifactLink(raw: string): string | undefined {
  let value = raw.trim().replace(/^<|>$/g, "");
  value = value.slice(0, value.length - edgeRun(value, /[.,;:]/, true));
  if (!value || value.length > ARTIFACT_LINK_REF_LIMIT) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return value;
}

/** How many characters matching `one` the value starts (or ends) with. Counted
 *  by hand: a `[…]+$` regex is quadratic on a long inner run. */
function edgeRun(value: string, one: RegExp, fromEnd = false): number {
  let count = 0;
  while (count < value.length && one.test(value[fromEnd ? value.length - 1 - count : count]!)) count++;
  return count;
}

/** The ref an agent wrote without the Markdown around it:
 *  "**`_out/r.md`**" → "_out/r.md". An underscore is emphasis only when it
 *  wraps both ends ("_out/r.md_"); a lone leading or trailing one is the
 *  path's own ("_out/r.md", "notes_"). */
export function unwrapArtifactRef(raw: string): string {
  let value = raw.trim();
  for (;;) {
    const before = value;
    value = value.slice(edgeRun(value, /[\s*`~]/));
    value = value.slice(0, value.length - edgeRun(value, /[\s*`~]/, true));
    const lead = edgeRun(value, /_/);
    const trail = edgeRun(value, /_/, true);
    const wrap = Math.min(lead, trail);
    if (wrap && value.length > wrap * 2) value = value.slice(wrap, -wrap);
    if (value === before) return value;
  }
}

/** What an agent-written ref amounts to: a link when it is one, else a
 *  project-relative file path. Undefined when it is neither. */
export function safeArtifactRef(raw: string, projectRoot?: string): { kind: "file" | "link"; ref: string } | undefined {
  const link = safeArtifactLink(raw);
  if (link) return { kind: "link", ref: link };
  const path = safeArtifactPath(raw, projectRoot);
  return path ? { kind: "file", ref: path } : undefined;
}

/** Artifacts of a run, in the order the groups give them (agent-listed first),
 *  deduped by ref (the first entry wins and keeps its title), bounded. */
export function mergeArtifacts(...groups: ReadonlyArray<readonly AgentRunArtifact[]>): AgentRunArtifact[] {
  const seen = new Set<string>();
  const merged: AgentRunArtifact[] = [];
  for (const group of groups) {
    for (const artifact of group) {
      if (!artifact.ref || seen.has(artifact.ref)) continue;
      seen.add(artifact.ref);
      merged.push(artifact);
      if (merged.length >= RUN_ARTIFACT_LIMIT) return merged;
    }
  }
  return merged;
}

/** Split a run's final message into its report parts. Lines inside code
 *  fences are content, never protocol. `requests`: what the agent asked
 *  before, in its words; only that a `Not resolved:` line may name. */
export function parseAgentReport(text: string | undefined, options?: { projectRoot?: string; requests?: readonly string[] }): AgentReport {
  const { projectRoot, requests = [] } = options ?? {};
  const lines = (text ?? "").replace(/\r\n/g, "\n").split("\n");
  let fenced = false;
  let reportAt = -1;
  let signal: AgentSignal | undefined;
  let headline: string | undefined;
  const protocolAt = new Set<number>();
  const remember: string[] = [];
  const needs: AgentNeed[] = [];
  const resolved: ResolvedNeed[] = [];
  const unresolved: string[] = [];
  const nextWake: string[] = [];
  const lookAfter: string[] = [];
  const letGo: string[] = [];
  const artifacts: AgentRunArtifact[] = [];
  lines.forEach((whole, index) => {
    const line = whole.slice(0, PROTOCOL_LINE_LIMIT);
    if (FENCE.test(line)) {
      fenced = !fenced;
      return;
    }
    if (fenced) return;
    const report = REPORT_LINE.exec(line);
    if (report) {
      // The last Report line wins: a model may quote the format earlier.
      reportAt = index;
      signal = SIGNAL_OF.get(report[1]!.toLowerCase()) ?? "update";
      const rest = clean(report[2] ?? "", HEADLINE_LIMIT);
      headline = rest || undefined;
      return;
    }
    const note = REMEMBER_LINE.exec(line);
    if (note) {
      protocolAt.add(index);
      const value = cleanNote(note[1]!, REMEMBER_LINE_LIMIT);
      if (value && remember.length < REMEMBER_PER_RUN && !remember.includes(value)) remember.push(value);
      return;
    }
    const need = NEEDS_LINE.exec(line);
    if (need) {
      protocolAt.add(index);
      const value = parseNeed(need[2]!, Boolean(need[1]));
      if (value && needs.length < NEEDS_PER_RUN && !needs.some((known) => known.text === value.text)) needs.push(value);
      return;
    }
    const asked = ASKS_LINE.exec(line);
    if (asked) {
      protocolAt.add(index);
      const value = parseQuestion(asked[2]!, Boolean(asked[1]));
      if (value && needs.length < NEEDS_PER_RUN && !needs.some((known) => known.text === value.text)) needs.push(value);
      return;
    }
    const settled = RESOLVED_LINE.exec(line);
    if (settled) {
      protocolAt.add(index);
      // The request's own words, and after a dash what was settled.
      const [words = "", ...rest] = dashParts(settled[1]!, LONG_DASH);
      const value = clean(words, NEED_TEXT_LIMIT);
      const note = clean(rest.join(" — "), RESOLVED_NOTE_LIMIT);
      if (value && resolved.length < RESOLVED_PER_RUN && !resolved.some((known) => known.text === value)) resolved.push({ text: value, ...(note ? { note } : {}) });
      return;
    }
    const kept = NOT_RESOLVED_LINE.exec(line);
    const open = kept && clean(dashParts(kept[1]!, LONG_DASH)[0] ?? "", NEED_TEXT_LIMIT);
    // Of anything else these are words of the report itself.
    if (open && requests.some((words) => sameNeed(words, open))) {
      protocolAt.add(index);
      unresolved.push(open);
      return;
    }
    const later = NEXT_WAKE_LINE.exec(line);
    if (later) {
      protocolAt.add(index);
      const value = cleanNote(later[1]!, NEXT_WAKE_LINE_LIMIT);
      if (value && nextWake.length < NEXT_WAKE_PER_RUN && !nextWake.includes(value)) nextWake.push(value);
      return;
    }
    const duty = DUTY_LINE.exec(line);
    if (duty) {
      protocolAt.add(index);
      const list = duty[1] ? lookAfter : letGo;
      const value = clean(duty[3]!, DUTY_LINE_LIMIT);
      if (value && list.length < DUTIES_PER_RUN && !list.includes(value)) list.push(value);
      return;
    }
    const listed = ARTIFACT_LINE.exec(line);
    if (listed) {
      protocolAt.add(index);
      const parts = dashParts(listed[1]!.trim());
      const ref = safeArtifactRef(unwrapArtifactRef(parts[0] ?? ""), projectRoot);
      if (!ref || artifacts.length >= ARTIFACTS_PER_REPORT || artifacts.some((known) => known.ref === ref.ref)) return;
      const title = clean(parts.slice(1).join(" — "), ARTIFACT_TITLE_LIMIT);
      artifacts.push({ kind: ref.kind, ref: ref.ref, ...(title ? { title } : {}), source: "agent" });
    }
  });
  if (reportAt < 0 && !fenced) {
    const last = lines.findLastIndex((line, index) => line.trim() !== "" && !protocolAt.has(index));
    const bare = BARE_REPORT_LINE.exec((lines[last] ?? "").slice(0, PROTOCOL_LINE_LIMIT));
    if (bare) {
      reportAt = last;
      signal = "update";
      headline = clean(bare[1]!, HEADLINE_LIMIT) || undefined;
    }
  }
  const body = lines
    .filter((_, index) => index !== reportAt && !protocolAt.has(index))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    ...(signal ? { signal } : {}),
    ...(headline ? { headline } : {}),
    body,
    remember,
    needs,
    resolved,
    unresolved,
    nextWake,
    lookAfter,
    letGo,
    artifacts,
  };
}

const needWords = (text: string): string => text.replace(/[*_`"'“”‘’.]+/g, "").replace(/\s+/g, " ").trim().toLocaleLowerCase();

/** Whether two requests ask for the same thing: the same words, or one
 *  opening with the other's (an agent rarely repeats itself to the letter). */
export function sameNeed(a: string, b: string): boolean {
  const left = needWords(a);
  const right = needWords(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  return short.length >= 12 && long.startsWith(short);
}

/** A request still waiting for the person, with where it was first asked. */
export interface OpenNeed extends AgentNeed {
  runId: string;
  /** Its position among that run's needs. */
  index: number;
  /** When it was first asked (the oldest report that asked the same). */
  since: number;
}

export const OPEN_NEEDS_SHOWN = 6;
/** A request nobody settled in this long is history, not a to-do. */
export const OPEN_NEED_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

interface NeedSource {
  runId: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  needs?: AgentNeed[];
}

/** What still waits for the person across an agent's reports, newest first.
 *  A request asked again in a later report is one request (its newest
 *  wording, its first date); one settled anywhere is settled. What the agent
 *  closed itself it may ask anew; that the person did something it may not know.
 *  A change of Polyth they allowed was made: asked anew, it was taken back since. */
export function openNeeds(history: readonly NeedSource[] | undefined, now: number, limit = OPEN_NEEDS_SHOWN): OpenNeed[] {
  const open: OpenNeed[] = [];
  /** When each was last asked. */
  const asked = new Map<OpenNeed, number>();
  const settled: Array<{ text: string; until: number }> = [];
  for (const run of history ?? []) {
    if (run.status !== "ok" || !run.needs?.length) continue;
    const at = run.finishedAt ?? run.startedAt;
    run.needs.forEach((need, index) => {
      if (need.done) {
        const anew = need.done.by === "agent" || (need.change && need.done.answer === "yes");
        settled.push({ text: need.text, until: anew ? need.done.at : Infinity });
        return;
      }
      const known = open.find((item) => sameNeed(item.text, need.text));
      // History runs newest first: an older report that asked the same only
      // moves the date back.
      if (known) {
        known.since = Math.min(known.since, at);
        return;
      }
      const item = { ...need, runId: run.runId, index, since: at };
      open.push(item);
      asked.set(item, at);
    });
  }
  return open
    .filter((need) => !settled.some(({ text, until }) => asked.get(need)! <= until && sameNeed(text, need.text)) && now - need.since <= OPEN_NEED_MAX_AGE_MS)
    .slice(0, limit);
}

/** A run, as far as it says who spoke in it. */
interface TalkRun extends NeedSource {
  signal?: AgentSignal;
  input?: string;
  attachments?: readonly unknown[];
  outside?: string;
  messages?: ReadonlyArray<{ at: number; shown?: string }>;
}

/** The run answers the person's own words, not what another chat wrote. */
export const withPerson = (run: Pick<TalkRun, "input" | "attachments" | "outside">): boolean =>
  run.outside !== "chat" && Boolean(run.input || run.attachments?.length);

/** When the person last wrote to this run in words of their own. A pressed
 *  answer (`shown`) is none of them: it names the request it answers. */
function ownWordsAt(run: TalkRun): number | undefined {
  if (!withPerson(run)) return undefined;
  return run.messages?.length ? run.messages.findLast(({ shown }) => shown === undefined)?.at : run.startedAt;
}

/** What the person may be answering when they write at `at`, newest first: the
 *  open requests made since they last wrote, whatever else was reported in
 *  between, and older ones while nothing but their own talk came after them.
 *  `history` is newest first. */
export function askedBefore(history: readonly TalkRun[] | undefined, at: number): OpenNeed[] {
  const past = (history ?? []).filter((run) => run.status === "ok" && (run.finishedAt ?? run.startedAt) <= at);
  const open = openNeeds(past, at);
  const asked: OpenNeed[] = [];
  let spoke = false;
  let news = false;
  for (const run of past) {
    if (spoke && news) break;
    asked.push(...open.filter(({ runId }) => runId === run.runId));
    if (ownWordsAt(run) !== undefined) spoke = true;
    else if (run.signal !== "quiet" && !withPerson(run)) news = true;
  }
  return asked;
}

/** The same for the words `runId` carries: the requests they may answer. A
 *  to-do is none of them: only who did it, or the agent, calls it done. */
export function answerable(history: readonly TalkRun[] | undefined, runId: string): OpenNeed[] {
  const run = history?.find((one) => one.runId === runId);
  const at = run && ownWordsAt(run);
  return at === undefined ? [] : askedBefore(history!.filter((one) => one !== run), at).filter(({ kind }) => kind);
}

/** Of those, the ones its final message says nothing of: neither closed, nor
 *  kept open, nor asked again. Not a change of Polyth, which waits on: a press
 *  makes it, so nobody may take it for answered. */
export function unsaidOf(asked: readonly OpenNeed[], text: string | undefined): OpenNeed[] {
  if (!asked.length) return [];
  const { resolved, unresolved, needs } = parseAgentReport(text, { requests: asked.map((need) => need.text) });
  const said = [...resolved.map((one) => one.text), ...unresolved, ...needs.map((need) => need.text)];
  return asked.filter((need) => !need.change && !said.some((words) => sameNeed(words, need.text)));
}

/** An agent, as far as its open requests and the talk about them go. */
export interface NeedTask {
  history?: readonly TalkRun[];
  /** The person's words that wait behind the run at work. */
  queued?: ReadonlyArray<{ at: number; shown?: string }>;
  queuedHeld?: boolean;
}

/** What waits for the person now: the open requests without those they have
 *  just answered in words of their own. Until the agent has read these the
 *  next move is its own; then it says whether they settled the request. */
export function waitingNeeds({ history = [], queued = [], queuedHeld }: NeedTask, now: number, limit = OPEN_NEEDS_SHOWN): OpenNeed[] {
  const read = [
    ...history.filter(({ status }) => status === "running").flatMap((run) => answerable(history, run.runId)),
    ...(queuedHeld ? [] : queued).filter(({ shown }) => shown === undefined).flatMap(({ at }) => askedBefore(history, at).filter(({ kind }) => kind)),
  ];
  return openNeeds(history, now, Number.MAX_SAFE_INTEGER)
    .filter((need) => !read.some(({ runId, index }) => runId === need.runId && index === need.index))
    .slice(0, limit);
}

/** The text before a code block it opens and never closes: the opening half
 *  of a cut block ("```ts\nif (session.p") reads as garbage. */
export function withoutOpenFence(text: string): string {
  let open = -1;
  let offset = 0;
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) open = open < 0 ? offset : -1;
    offset += line.length + 1;
  }
  return open < 0 ? text : text.slice(0, open).trimEnd();
}

/** A ```ui or ```page fence: what the chat draws as cards, tables or a page. */
const RICH_FENCE = /^\s*(```|~~~)\s*(ui|page)\b/i;

/** Where a rich block that is open at `at` closes (the offset after its
 *  closing line), when it closes within twice `at`; else undefined. */
function richBlockEnd(body: string, at: number): number | undefined {
  let offset = 0;
  let open: { rich: boolean } | undefined;
  for (const line of body.split("\n")) {
    const end = offset + line.length + 1;
    if (FENCE.test(line)) {
      if (!open) open = { rich: RICH_FENCE.test(line) };
      else {
        const closed = open;
        open = undefined;
        if (closed.rich && offset >= at) return end <= at * 2 ? Math.min(end, body.length) : undefined;
      }
    }
    if (!open && offset > at) return undefined;
    offset = end;
  }
  return undefined;
}

/** A report body the record can keep: at most `limit` characters, cut at a
 *  paragraph (else a line, else a word) and never inside a code block, with
 *  "…" saying there was more. The whole message stays in the run's session. */
export function clipReport(body: string, limit: number): string {
  if (body.length <= limit) return body;
  const rich = richBlockEnd(body, limit - 3);
  if (rich !== undefined) {
    // A cards or page block the cut would fall into is what the person reads
    // the report for: it stays whole, the words after it go.
    return rich >= body.length ? body : `${body.slice(0, rich).trimEnd()}\n\n…`;
  }
  const room = body.slice(0, Math.max(0, limit - 3));
  const floor = room.length * 0.6;
  const at = [room.lastIndexOf("\n\n"), room.lastIndexOf("\n"), room.lastIndexOf(" ")].find((index) => index >= floor);
  const kept = withoutOpenFence((at === undefined ? room : room.slice(0, at)).trimEnd());
  return kept ? `${kept}\n\n…` : "…";
}

/** First meaningful line of a body, as a headline when the agent gave none. */
export function headlineFrom(body: string): string | undefined {
  for (const line of body.split("\n")) {
    const value = clean(line.replace(/^#+\s*/, "").replace(/^[-*]\s+/, ""), HEADLINE_LIMIT);
    if (value) return value;
  }
  return undefined;
}

/** Append notes to a notebook. Already-known notes are skipped; when the
 *  notebook would overflow, the oldest bullet notes go first (a person's
 *  prose and headings are never dropped). Returns the notes actually added. */
export function appendToNotebook(
  notebook: string | undefined,
  notes: readonly string[],
  limit = NOTEBOOK_LIMIT,
): { notebook: string; added: string[] } {
  let text = (notebook ?? "").replace(/\r\n/g, "\n").trimEnd();
  const known = text.toLocaleLowerCase();
  const added = notes.filter((note, index) => note.trim() && notes.indexOf(note) === index && !known.includes(note.toLocaleLowerCase()));
  if (!added.length) return { notebook: text, added: [] };
  const lines = text ? text.split("\n") : [];
  lines.push(...added.map((note) => `- ${note}`));
  while (lines.join("\n").length > limit) {
    const oldest = lines.findIndex((line) => /^\s*[-*]\s+/.test(line));
    if (oldest < 0 || oldest >= lines.length - added.length) break;
    lines.splice(oldest, 1);
  }
  text = lines.join("\n");
  if (text.length > limit) {
    // Only the new notes themselves are left to give way.
    return { notebook: (notebook ?? "").slice(0, limit), added: [] };
  }
  return { notebook: text, added };
}

/** How the person's "do this next time" reaches the next wake: the server
 *  keeps the line and hands it to the next run that is not a conversation
 *  with the person, once. Only a run that carries the person's words may set
 *  one. */
export const NEXT_WAKE_INSTRUCTION =
  "When the user asks for something to be done at your next wake (next run, next time) rather than now, do not do it in this run: add a line \"Next wake: <what to do, complete and in your own words>\" and say it is set aside. Polyth hands it to your next wake once.";

/** How "keep an eye on X from now on" joins what the agent always looks
 *  after. Only a run that carries the person's words may change the list. */
export const DUTY_INSTRUCTION =
  "When the user asks you to look after something from now on, with no particular day (keep an eye on it, always make sure of it), add a line \"Look after: <what, complete and in your own words>\": it stays on your page and every wake of yours brings it back to you, so do not also Remember it. When the user no longer wants one of them, add a line \"Let go: <the same words>\".";

/** The protocol, as the agent reads it at the end of a new session's prompt. */
export const REPORT_INSTRUCTIONS = [
  "Finish your final message with one line:",
  "Report: quiet|update|alert — <one short sentence, at most 12 words>",
  "That sentence is what the user's phone shows, under your name, and it opens your message on your page, so never repeat it there: go on from it. Write it the way you would text the user, in their language: what you found, did or need, in plain words that make sense on their own. It is not a title or a label, and has no issue numbers, paths or internal names. \"The builds ran out of memory, I fixed it\", not \"Build failures: root cause identified\". When you need the user, make it the question itself: \"Keep the npm key or remove it?\"",
  "Your page is a chat with the user: write the message the way you would write a short message to them. Plain sentences, the result first, a few lines unless they asked for more; no section headings, no log of what you did step by step, no file names they did not ask for.",
  "- quiet: nothing new that deserves the user's time; the run is filed silently.",
  "- update: a result worth reading.",
  "- alert: something needs the user's attention soon.",
  "For anything only the user can do themselves (a review, a sign-in, a test on a real device), add a line \"Needs you: <what> — <why or what to do> — <link>\" (the link becomes the button they press to do it, so give it whenever there is a place for it: the address of the very page, not of the site, or the link of the chat it is about; a chat with work to integrate gets the buttons to review and integrate it). It stays on your page as the user's to-do until they mark it done or you close it, so ask once, open <what> with the action in 3 to 6 words, without numbers, paths or internal names (details go after the dash: <what> alone is listed in the user's morning notification), and never use it for something you can do yourself, nor for a setting of Polyth (access turned off for you, a switch, a limit): ask for that with the polyth_settings tool, and one press of the user's makes the change.",
  "When you only wait for the user's yes or no and will then do the work yourself (a risky upgrade, an irreversible or outward-facing step), write it as \"Needs your OK: <what you will do once they agree> — <why it needs them> — <link>\" instead: the user answers with one tap and you are woken with their answer. They read this line alone above the two buttons, so <what you will do> names the very step a yes starts, as short as the other one. Never use it for something the user has to do themselves.",
  "When you cannot go on without the user's answer in words, ask one short question with a line \"Asks you: <question> — <answer> | <answer>\": two to five short answers they can press, or none when only they know it; write \"Asks you (several):\" when more than one may be chosen. You are woken with what they said. Do not repeat the question in the message.",
  "When a request you made earlier no longer waits (the user answered it in any words, did it, put it off, or it stopped mattering), close it with a line \"Resolved: <the same words> — <what was settled, in a few words>\": the request leaves the user's list and shows what you wrote after the dash.",
  "If you start background work and end your turn to wait for it, leave out the Report line until the final message: a message without it while that work runs is not your report.",
  "For anything later runs should know (a preference, a decision, a state to track, the exact address, path or command you had to look for), add a line \"Remember: <note>\". Keep notes short; they are kept for your later runs.",
  "List what you produced that the person may want to open with a line \"Artifact: <project-relative path or http(s) link> — <short title, optional>\".",
  "List only what the person would open (deliverables: a draft, a report file, a PR or issue link), not every file touched.",
  DUTY_INSTRUCTION,
  NEXT_WAKE_INSTRUCTION,
].join("\n");

/** Before a turn in the session of a run whose report has yet to come: a wake
 *  names only what it waited for, and the user may write meanwhile. */
export const UNFINISHED_RUN_CONTEXT = `<polyth-agent-run>
Your run in this conversation is not finished, and the user has not been notified of it yet. Once its work is done, end your final message with the line "Report: quiet|update|alert — <one short sentence, at most 12 words>": it speaks for the whole run, not only for what came since you waited. If you have to wait again, leave that line out and end your turn.
</polyth-agent-run>`;

/** The same protocol, as a reminder in a continuing session. */
export const REPORT_REMINDER =
  "Write the message as a short chat message to the user: the result first, plain sentences, no headings or step log. Finish with \"Report: quiet|update|alert — <one short sentence, at most 12 words>\" (in the user's language, as you would text them, not a title, or the question itself when you need them; their phone shows it under your name and it opens your message, so do not repeat it there; only in your final message, not while background work you wait for runs); add \"Remember: <note>\" lines for anything later runs should know, \"Needs you: <what, 3 to 6 words> — <why> — <link>\" lines for what only the user can do themselves (never a setting of Polyth: ask for that with the polyth_settings tool, and their press makes the change), \"Needs your OK: <what you will do> — <why> — <link>\" lines for a yes or no you then act on, \"Asks you: <question> — <answer> | <answer>\" for a question you cannot go on without, and \"Resolved: <the same words> — <what was settled>\" for an earlier request that no longer waits; list what the person would open as \"Artifact: <path or link> — <title>\" (deliverables only, not every file touched); when the user asks for something at your next wake rather than now, do not do it now: add \"Next wake: <what to do>\"; when they ask you to look after something from now on, add \"Look after: <what>\", and \"Let go: <the same words>\" once they no longer want it.";
