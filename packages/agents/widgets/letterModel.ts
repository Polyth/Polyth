// A letter or an invitation as a person reads and changes it: how it stands
// now, its fields for editing, what an edit would change in the call, and
// which words are new since the version before. Pure.
import type { JsonObject, JsonValue, PermissionInputDto } from "@polyth/contracts";
import type { AgentRunLetterDto } from "@polyth/session/web-api";
import type { Leaving } from "@polyth/standing-chat";

export type LetterFieldKey = "to" | "cc" | "bcc" | "subject" | "body" | "what" | "start" | "end" | "where" | "guests" | "about" | "comment";
export interface LetterField {
  key: LetterFieldKey;
  /** What sort of field it is; `time` and `day` are what the browser's own pickers take. */
  sort: "people" | "line" | "words" | "time" | "day";
  value: string;
}
export interface LetterDraft {
  fields: LetterField[];
  /** Project paths of what goes with it; null where that cannot be changed. */
  files: string[] | null;
}
export interface LetterProblem { key: LetterFieldKey; what: "address" | "empty" | "order"; value?: string }

export const isInvite = (tool: string): boolean => /calendar_send$/.test(tool);

const object = (value: unknown): JsonObject | null => (value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const list = (value: unknown): JsonValue[] => (Array.isArray(value) ? value : value === undefined || value === null || value === "" ? [] : [value as JsonValue]);

// ---- how it stands ------------------------------------------------------------

export type LetterState = "loading" | "open" | "held" | "stopped" | "going" | "rewriting" | "sent" | "failed" | "dropped" | "unknown";
interface Asked { requestId: string; status: "pending" | "resolved"; revises?: string; revise?: string }

/** The request a letter stands behind now, through every rewriting. */
export function latestRequest<T extends Asked>(requests: readonly T[], { id, request }: Pick<AgentRunLetterDto, "id" | "request">): T | undefined {
  let now = requests.find(({ requestId }) => requestId === id) ?? requests.find(({ requestId }) => requestId === request);
  for (let next = now; next; next = requests.find(({ revises }) => revises === now!.requestId)) now = next;
  return now;
}

/** `asked` and `leaving` are what the chat's own log says; the run's record
 *  tells of a letter whose chat is over or not read yet. */
export function letterState(letter: AgentRunLetterDto, asked: Asked | undefined, leaving: Leaving | null, working: boolean): LetterState {
  const { state } = letter;
  if (!working || !asked || (state === "dropped" && letter.request === asked.requestId && asked.status === "resolved")) {
    if (state === "sent" || state === "failed" || state === "dropped") return state;
    if (state === "leaving") return working ? "going" : "unknown";
    return !working ? "dropped" : state === "rewriting" ? "rewriting" : "loading";
  }
  if (asked.status === "resolved" && asked.revise) return "rewriting";
  if (!leaving) return "dropped";
  return leaving.state === "gone" ? "sent" : leaving.state;
}

// ---- its versions ---------------------------------------------------------------

export interface LetterVersion {
  index: number;
  sort: "first" | "words" | "person" | "agent";
  words?: string;
  current: boolean;
}

/** Newest first. */
export function letterVersions({ versions = [], current = versions.length - 1 }: PermissionInputDto): LetterVersion[] {
  return versions.map((version, index): LetterVersion => ({
    index, current: index === current,
    sort: version.by === "person" ? "person" : version.words ? "words" : index === 0 ? "first" : "agent",
    ...(version.words ? { words: version.words } : {}),
  })).reverse();
}

/** What the call was before the agent wrote it anew; null when a person wrote what stands. */
export function versionBefore({ input, editable = [], versions = [], current = versions.length - 1 }: PermissionInputDto): JsonObject | null {
  const now = versions[current];
  const before = versions[current - 1];
  if (!before || now?.by !== "agent" || !now.words) return null;
  return { ...Object.fromEntries(Object.entries(input).filter(([name]) => !editable.includes(name))), ...before.input };
}

export interface WordPart { text: string; fresh: boolean }
/** The middle that differs may be this long on both sides; past it all of it is new. */
const DIFF_MAX = 1_200;
/** With more than this share new it is another text, and marks would only be noise. */
const MOSTLY_NEW = 0.75;

const same = (word: string): string => word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "") || word;

/** The words of `now` that `before` did not have, in stretches. */
export function freshWords(before: string, now: string): WordPart[] {
  const parts = now.match(/\s+|\S+/g) ?? [];
  const at = parts.flatMap((part, index) => (/\S/.test(part) ? [index] : []));
  const a = (before.match(/\S+/g) ?? []).map(same);
  const b = at.map((index) => same(parts[index]!));
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const [old, next] = [a.slice(head, a.length - tail), b.slice(head, b.length - tail)];
  const fresh = new Set<number>();
  if (old.length > DIFF_MAX || next.length > DIFF_MAX) next.forEach((_, index) => fresh.add(at[head + index]!));
  else {
    const width = next.length + 1;
    const long = new Uint16Array((old.length + 1) * width);
    for (let i = old.length - 1; i >= 0; i -= 1) {
      for (let j = next.length - 1; j >= 0; j -= 1) {
        long[i * width + j] = old[i] === next[j] ? long[(i + 1) * width + j + 1]! + 1 : Math.max(long[(i + 1) * width + j]!, long[i * width + j + 1]!);
      }
    }
    for (let i = 0, j = 0; j < next.length;) {
      if (i < old.length && old[i] === next[j]) { i += 1; j += 1; }
      else if (i < old.length && long[(i + 1) * width + j]! >= long[i * width + j + 1]!) i += 1;
      else { fresh.add(at[head + j]!); j += 1; }
    }
  }
  if (!fresh.size || fresh.size > at.length * MOSTLY_NEW) return now ? [{ text: now, fresh: false }] : [];
  const out: WordPart[] = [];
  parts.forEach((part, index) => {
    // The space between two new words is theirs, but a line ends where it ended.
    const is = fresh.has(index) || (!/\S|\n/.test(part) && fresh.has(index - 1) && fresh.has(index + 1));
    const last = out.at(-1);
    if (last?.fresh === is) last.text += part;
    else out.push({ text: part, fresh: is });
  });
  return out;
}

// ---- changing it by hand ----------------------------------------------------------

const pad = (value: number): string => String(value).padStart(2, "0");
const OFFSET = /(?:Z|[+-]\d\d:?\d\d)$/i;
const DAY = /^\d{4}-\d\d-\d\d$/;
const dayBeside = (day: string, by: number): string => new Date(Date.parse(day) + by * 86_400_000).toISOString().slice(0, 10);

/** "2026-12-24T10:00" as a clock in `zone` shows that moment. */
function wallOf(at: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(at);
  const of = (type: string): string => pad(Number(parts.find((part) => part.type === type)?.value ?? 0));
  return `${of("year")}-${of("month")}-${of("day")}T${of("hour")}:${of("minute")}`;
}

/** A moment of the call as a picker takes it; a whole day ends on its last day. */
function timeField(key: "start" | "end", value: unknown, zone: string): LetterField[] {
  const time = object(value);
  if (DAY.test(text(time?.date))) return [{ key, sort: "day", value: key === "end" ? dayBeside(text(time!.date), -1) : text(time!.date) }];
  const written = text(time?.dateTime);
  if (!written) return [];
  const at = OFFSET.test(written) ? Date.parse(written) : NaN;
  return [{ key, sort: "time", value: Number.isFinite(at) ? wallOf(at, zone) : written.slice(0, 16) }];
}

const guestOf = (value: JsonValue): string => text(object(value)?.email) || text(value);
const eventName = (editable: readonly string[]): "event" | "patch" | null => (editable.includes("event") ? "event" : editable.includes("patch") ? "patch" : null);

/** The fields a person may change in this very call, as they stand. `zone` is
 *  the one its times are shown in. */
export function letterDraft({ input, editable = [] }: Pick<PermissionInputDto, "input" | "editable">, zone: string): LetterDraft {
  const may = new Set(editable);
  const fields: LetterField[] = [];
  const name = eventName(editable);
  if (name) {
    const event = object(input[name]) ?? {};
    const add = (key: LetterFieldKey, sort: LetterField["sort"], from: string, value: string): void => {
      if (name === "event" || from in event) fields.push({ key, sort, value });
    };
    add("what", "line", "summary", text(event.summary));
    fields.push(...timeField("start", event.start, zone), ...timeField("end", event.end, zone));
    add("where", "line", "location", text(event.location));
    add("guests", "people", "attendees", list(event.attendees).map(guestOf).join(", "));
    add("about", "words", "description", text(event.description));
  } else {
    if (may.has("to")) fields.push({ key: "to", sort: "people", value: list(input.to).map(text).join(", ") });
    for (const key of ["cc", "bcc"] as const) if (may.has(key) && list(input[key]).length) fields.push({ key, sort: "people", value: list(input[key]).map(text).join(", ") });
    if (may.has("subject")) fields.push({ key: "subject", sort: "line", value: text(input.subject) });
    if (may.has("body")) fields.push({ key: "body", sort: "words", value: text(input.body) });
    if (may.has("comment")) fields.push({ key: "comment", sort: "words", value: text(input.comment) });
  }
  return { fields, files: may.has("attachments") ? list(input.attachments).map(text) : null };
}

export const sameDraft = (a: LetterDraft, b: LetterDraft): boolean => JSON.stringify(a) === JSON.stringify(b);
const valueOf = ({ fields }: LetterDraft, key: LetterFieldKey): string | undefined => fields.find((field) => field.key === key)?.value;

/** A field's new value. An end keeps its distance when the start is moved. */
export function withField(draft: LetterDraft, key: LetterFieldKey, value: string): LetterDraft {
  const was = valueOf(draft, key);
  const end = valueOf(draft, "end");
  const minutes = key === "start" && was && value && end ? Date.parse(`${value}${value.length > 10 ? "Z" : ""}`) - Date.parse(`${was}${was.length > 10 ? "Z" : ""}`) : NaN;
  return {
    ...draft,
    fields: draft.fields.map((field) => (field.key === key ? { ...field, value }
      : field.key === "end" && Number.isFinite(minutes) ? { ...field, value: new Date(Date.parse(`${end}${end!.length > 10 ? "Z" : ""}`) + minutes).toISOString().slice(0, end!.length) } : field)),
  };
}

/** Addresses as they are written: "Ada <ada@example.com>, bob@example.com". A comma in a quoted name parts nothing. */
export const peopleOf = (value: string): string[] => (value.match(/(?:"[^"]*"|[^,;\n"])+/g) ?? []).map((one) => one.trim()).filter(Boolean);
const mailOf = (person: string): string => /<([^<>]*)>\s*$/.exec(person)?.[1]?.trim() ?? person;
const isMail = (person: string): boolean => /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;.]+$/.test(mailOf(person));

/** The first thing that would be refused, so that it is said beside its field. */
export function letterProblem({ fields }: LetterDraft, action: unknown): LetterProblem | null {
  for (const { key, sort, value } of fields) {
    if (sort === "people") {
      const people = peopleOf(value);
      if (key === "to" && !people.length) return { key, what: "empty" };
      const bad = people.find((one) => !isMail(one));
      if (bad) return { key, what: "address", value: bad };
    }
    const needed = key === "subject" || key === "what" || key === "start" || key === "end" || (key === "body" && action !== "forward");
    if (needed && !value.trim()) return { key, what: "empty" };
  }
  const [start, end] = [valueOf({ fields, files: null }, "start"), valueOf({ fields, files: null }, "end")];
  if (start && end && (end.length > 10 ? end <= start : end < start)) return { key: "end", what: "order" };
  return null;
}

/** The arguments an edit changes, whole and ready for the server; nothing when it changes none. */
export function letterChanges({ input, editable = [] }: Pick<PermissionInputDto, "input" | "editable">, draft: LetterDraft, zone: string): JsonObject {
  const was = letterDraft({ input, editable }, zone);
  const changed = draft.fields.filter(({ key, value }) => valueOf(was, key) !== value);
  const out: JsonObject = {};
  if (draft.files && JSON.stringify(draft.files) !== JSON.stringify(was.files)) out.attachments = draft.files;
  if (!changed.length) return out;
  const name = eventName(editable);
  if (!name) {
    for (const { key, sort, value } of changed) out[key] = sort === "people" ? peopleOf(value) : sort === "line" ? value.replace(/\s+/g, " ").trim() : value.trimEnd();
    return out;
  }
  const event: JsonObject = { ...object(input[name]) };
  const put = (key: string, value: string): void => {
    // A change says "none" with empty words; a new event just goes without.
    if (value || name === "patch") event[key] = value; else delete event[key];
  };
  for (const { key, sort, value } of changed) {
    if (key === "start" || key === "end") {
      const own = object(event[key]) ?? {};
      if (sort === "day") event[key] = { date: key === "end" ? dayBeside(value, 1) : value };
      else event[key] = { dateTime: `${value}:00`, timeZone: OFFSET.test(text(own.dateTime)) || !text(own.timeZone) ? zone : text(own.timeZone) };
    } else if (key === "guests") {
      const known = new Map(list(event.attendees).map((one) => [guestOf(one).toLowerCase(), one]));
      event.attendees = peopleOf(value).map(mailOf).map((mail) => known.get(mail.toLowerCase()) ?? { email: mail });
    } else if (key === "what") put("summary", value.replace(/\s+/g, " ").trim());
    else if (key === "where") put("location", value.replace(/\s+/g, " ").trim());
    else if (key === "about") put("description", value.trimEnd());
  }
  out[name] = event;
  return out;
}
