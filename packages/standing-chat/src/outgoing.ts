// What a call would let out, for the person to see before they press: to whom,
// by which way, what it says. Drawn by the tool where it is known; any other
// one as names and values. What only a number stands for is named by what the
// server has read (`about`); what nobody knows is said as missing. Pure.
import type { JsonObject, JsonValue, OutgoingAbout } from "@polyth/contracts";

export type OutgoingAct = "send" | "invite" | "change" | "answer" | "share" | "unshare" | "move" | "copy" | "remove" | "upload" | "other";
export type OutgoingFactKey = "to" | "cc" | "bcc" | "way" | "subject" | "files" | "what" | "when" | "where" | "guests" | "joins" | "leaves" | "repeats" | "answer"
  | "file" | "copy" | "folder" | "into" | "replaces" | "owner" | "has" | "access" | "told";
/** What is not known, so that nobody takes silence for an empty field. */
export type OutgoingMissing = "reply" | "replyAll" | "original" | "draft" | "event" | "file" | "folder" | "who" | "quiet";
export interface OutgoingFact {
  key?: OutgoingFactKey;
  name?: string;
  value: string;
  /** Its words are on their way; the place is kept. */
  wait?: true;
  /** What it is now, of a thing that would change. "": there was none. */
  was?: string;
  /** `has`: how many have it, and that everybody with the link does. */
  count?: number;
  anyone?: true;
  /** What sort of file it is. */
  kind?: string;
}
export interface OutgoingContent {
  act: OutgoingAct;
  facts: readonly OutgoingFact[];
  text?: string;
  /** The text is not in the call, it was read for it. */
  read?: true;
  /** The words of the letter that is passed on. */
  original?: string;
  /** What it is now, under the words: it comes later than the rest. */
  after: readonly OutgoingFact[];
  missing: readonly OutgoingMissing[];
  /** Not everything of it could be read. */
  more?: true;
}
/** What the server has read of it: not yet, could not, or nothing to add. */
export type OutgoingKnown = OutgoingAbout | "reading" | "failed" | undefined;

const isObject = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "");
const list = (value: unknown): string => (Array.isArray(value) ? value.map((one) => (isObject(one) ? str(one.email) || str(one.name) : str(one))) : [str(value)]).filter(Boolean).join(", ");

const spaced = (name: string): string => name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
/** Every value with the names that lead to it: never the raw input. */
function flat(value: JsonValue | undefined, path: readonly string[] = []): OutgoingFact[] {
  if (value === null || value === undefined || value === "") return [];
  if (Array.isArray(value)) {
    if (value.every((one) => one === null || typeof one !== "object")) return value.length ? [{ name: path.join(", "), value: value.map(String).join(", ") }] : [];
    return value.flatMap((one, index) => flat(one, [...path.slice(0, -1), `${path.at(-1) ?? ""} ${index + 1}`.trim()]));
  }
  if (typeof value === "object") return Object.entries(value).flatMap(([name, one]) => flat(one, [...path, spaced(name)]));
  return [{ name: path.join(", "), value: String(value) }];
}

const TAGS: Readonly<Record<string, string>> = { "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#39;": "'" };
/** The words of a letter, read tag by tag in one pass. A style or script that never closes is shown, not swallowed. */
function wordsOf(html: string): string {
  let out = "";
  let hidden = "";
  let held = "";
  html.split(/(<[^<>]+>)/).forEach((part, index) => {
    const [, slash, tag = ""] = (index % 2 && /^<(\/?)([a-z][a-z\d]*)/i.exec(part)) || [];
    const name = tag.toLowerCase();
    if (hidden) {
      if (slash && name === hidden) hidden = held = "";
      else if (index % 2 === 0) held += part;
    } else if (index % 2 === 0) out += part;
    else if (!slash && (name === "style" || name === "script")) hidden = name;
    else if (name === "br" || (slash && /^(?:p|div|li|h\d|tr)$/.test(name))) out += "\n";
  });
  return (out + held).replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (one) => TAGS[one]!).replace(/\n{3,}/g, "\n\n").trim();
}

type Row = [OutgoingFactKey, unknown];
const rows = (...all: Row[]): OutgoingFact[] => all.flatMap(([key, value]) => { const words = list(value); return words ? [{ key, value: words }] : []; });

export interface OutgoingTime { (value: { date?: string; at?: number; zone?: string }): string }

/** Of a day or a moment, in the reader's words; what cannot be read stays as it was written. */
function moment(value: unknown, say: OutgoingTime): string {
  if (typeof value === "string") return /^\d{4}-\d\d-\d\d$/.test(value) ? say({ date: value }) : moment({ dateTime: value }, say);
  if (!isObject(value)) return str(value);
  if (str(value.date)) return say({ date: str(value.date) });
  const written = str(value.dateTime);
  // Without an offset it is the hour of the zone beside it, not of this device.
  const whole = /(?:Z|[+-]\d\d:?\d\d)$/.test(written) ? Date.parse(written) : NaN;
  return Number.isFinite(whole) ? say({ at: whole }) : [written.replace("T", " "), str(value.timeZone)].filter(Boolean).join(", ");
}

const dateOf = (value: unknown): string => (isObject(value) ? str(value.date) : /^\d{4}-\d\d-\d\d$/.test(str(value)) ? str(value) : "");
/** Of one day the day is said once; a whole day ends before the next begins. */
function span(start: unknown, end: unknown, say: OutgoingTime): string {
  const last = dateOf(start) && dateOf(end) ? new Date(Date.parse(dateOf(end)) - 86_400_000).toISOString().slice(0, 10) : "";
  const from = moment(start, say);
  const to = moment(last || end, say);
  if (last && last <= dateOf(start)) return from;
  const comma = from.lastIndexOf(", ");
  const day = comma < 0 ? "" : from.slice(0, comma + 2);
  return [from, day && to.startsWith(day) ? to.slice(day.length) : to].filter(Boolean).join(" – ");
}

const SHARES: Readonly<Record<string, OutgoingAct>> = { share: "share", unshare: "unshare", move: "move", copy: "copy" };

const INVITES: Readonly<Record<string, OutgoingAct>> = { update: "change", respond: "answer" };

/** What a call does. Null: its name alone does not tell, its input is needed. */
export function actOf(tool: string, action?: string): OutgoingAct | null {
  if (tool.endsWith("gmail_send")) return "send";
  if (tool.endsWith("calendar_send")) return INVITES[action ?? ""] ?? "invite";
  if (tool.endsWith("drive_share")) return action === undefined ? null : SHARES[action] ?? "other";
  if (tool.endsWith("drive_upload")) return "upload";
  return /(?:^|_)delete$/.test(tool) ? "remove" : "other";
}

/** The numbers in it stand for something only the server can name. */
export function hasNumbers(tool: string, input: JsonObject): boolean {
  const action = str(input.action);
  if (tool.endsWith("gmail_send")) return action === "reply" || action === "forward" || action === "send_draft";
  if (tool.endsWith("calendar_send")) return action === "update" || action === "respond";
  return tool.endsWith("drive_share") || /(?:calendar|drive)_delete$/.test(tool) || (tool.endsWith("drive_upload") && !!input.fileId);
}

/** `say` puts a moment into words. */
export function outgoingContent(tool: string, input: JsonObject, say: OutgoingTime, known?: OutgoingKnown): OutgoingContent {
  const action = str(input.action);
  const act = actOf(tool, action)!;
  const about = typeof known === "object" ? known : undefined;
  const reading = known === "reading";
  /** Whether a number may be shown: nobody is still asked for its name. */
  const plain = known === undefined;
  const more = about?.more ? { more: true as const } : {};
  const used = new Set(["action"]);
  const take = (...names: string[]): unknown => { for (const name of names) used.add(name); return input[names[0]!]; };
  /** Whatever the drawing above did not use is told by its name. */
  const rest = (): OutgoingFact[] => flat(Object.fromEntries(Object.entries(input).filter(([name]) => !used.has(name))));
  const wait = (key: OutgoingFactKey): OutgoingFact[] => (reading ? [{ key, value: "", wait: true }] : []);
  /** The first that has words, or its place while they are read. */
  const named = (key: OutgoingFactKey, ...values: unknown[]): OutgoingFact[] => values.map((value) => rows([key, value])).find(({ length }) => length) ?? wait(key);

  if (tool.endsWith("gmail_send")) {
    const body = str(take("body"));
    const html = str(take("html"));
    const [reply, forward, draft] = [action === "reply", action === "forward", action === "send_draft"];
    take("messageId", "draftId", "includeAttachments", "replyAll");
    for (const name of ["draftId", "includeAttachments", "replyAll"]) used.add(name);
    const all = input.replyAll === true;
    const [to, cc, bcc, subject] = [take("to"), take("cc"), take("bcc"), take("subject")];
    const copies = rows(["cc", about?.cc?.length ? about.cc : cc]);
    const text = [body, html && wordsOf(html).replace(/\s+/g, " ") !== body.replace(/\s+/g, " ") ? wordsOf(html) : ""].filter(Boolean).join("\n\n");
    return {
      act,
      facts: [
        ...(reply || draft ? named("to", about?.to, to) : rows(["to", to])),
        // To everybody of that letter: that there is nobody else is told too.
        ...(copies.length ? copies : reply && all ? about ? [{ key: "cc" as const, value: "" }] : wait("cc") : []),
        ...rows(["bcc", about?.bcc?.length ? about.bcc : bcc]), { key: "way", value: "mail" },
        ...(reply || forward || draft ? named("subject", about?.subject, subject) : rows(["subject", subject])),
        ...rows(["files", [...(Array.isArray(take("attachments")) ? input.attachments as JsonValue[] : [input.attachments]), ...about?.files ?? []]]), ...rest(),
      ],
      // Both go out: when they differ, both are seen.
      ...(draft ? about?.text ? { text: about.text, read: true as const } : {} : { text }),
      ...(forward && about?.text ? { original: about.text } : {}),
      after: [],
      missing: [
        ...(reply && (plain || (about && !about.to?.length)) ? [all ? "replyAll" as const : "reply" as const] : []),
        ...(draft && (plain || (about && about.text === undefined)) ? ["draft" as const] : []),
        ...(forward && (plain || (about && about.text === undefined)) ? ["original" as const] : []),
      ],
      ...more,
    };
  }

  if (tool.endsWith("calendar_send") || tool.endsWith("calendar_delete")) {
    const event = isObject(input.event) ? input.event : isObject(input.patch) ? input.patch : {};
    take("event"); take("patch");
    const now = about?.event;
    const [id, , updates, joins, leaves] = [take("eventId"), take("calendarId"), str(take("sendUpdates")) || (act === "remove" ? "none" : "all"), take("addAttendees"), take("removeAttendees")];
    if (act === "invite") { used.delete("eventId"); used.delete("calendarId"); }
    const seen = new Set(["summary", "start", "end", "location", "attendees", "description"]);
    /** A value of the call beside the one there is now. */
    const turned = (key: OutgoingFactKey, next: string, was: string | undefined): OutgoingFact[] => (next ? [{ key, value: next, ...(was !== undefined ? { was } : {}), ...(reading ? { wait: true as const } : {}) }] : []);
    const moves = event.start !== undefined || event.end !== undefined;
    const changed = act === "change";
    const when = moves ? span(event.start ?? now?.start, event.end ?? now?.end, say) : "";
    const response = str(act === "answer" ? take("response") : "");
    const comment = str(act === "answer" ? take("comment") : "");
    const guests = act === "invite" ? (Array.isArray(event.attendees) ? event.attendees.length : 0) : now?.guests.length ?? 0;
    const told = updates === "externalOnly" ? "externalOnly" : act === "invite" ? (updates === "all" && guests ? String(guests) : "") : now?.told ? String(now.told) : "";
    const still = (key: "where" | "guests", value: unknown, unless: unknown): OutgoingFact[] => (unless === undefined ? rows([key, value]) : []);
    return {
      act,
      facts: [
        ...(response ? [{ key: "answer" as const, value: response }] : []),
        ...(act === "invite" ? rows(["what", event.summary]) : changed && str(event.summary) ? turned("what", str(event.summary), now?.title) : now?.title ? rows(["what", now.title]) : plain ? rows(["what", id]) : wait("what")),
        ...(act === "invite" ? rows(["when", when]) : changed && when ? turned("when", when, now && span(now.start, now.end, say)) : now ? rows(["when", span(now.start, now.end, say)]) : wait("when")),
        ...(changed ? turned("where", str(event.location), now && (now.where ?? "")) : rows(["where", event.location])),
        ...(changed ? turned("guests", list(event.attendees), now?.guests.join(", ")) : rows(["guests", event.attendees])),
        ...rows(["joins", joins], ["leaves", leaves]),
        ...flat(Object.fromEntries(Object.entries(event).filter(([name]) => !seen.has(name)))), ...rest(),
        ...(act === "invite" ? rows(["told", told]) : []),
      ],
      ...(str(event.description) || comment ? { text: str(event.description) || comment } : {}),
      after: act === "invite" ? [] : [...still("where", now?.where, event.location), ...still("guests", now?.guests, event.attendees), ...rows(["repeats", now?.repeats], ["told", about ? told : ""])],
      missing: [...(act !== "invite" && (plain || (about && !now?.title)) ? ["event" as const] : []), ...(guests && act !== "answer" && updates === "none" ? ["quiet" as const] : [])],
      ...more,
    };
  }

  if (/drive_(?:share|upload|delete)$/.test(tool)) {
    const now = about?.file;
    const words = str(take("emailMessage"));
    const [id, folder, permission, name, path] = [take("fileId"), take("folderId") ?? take("parentId"), take("permissionId"), take("name"), take("path")];
    used.add("parentId");
    const who = str(take("type")) === "anyone" ? "anyone" : list([take("emailAddress"), take("domain")]);
    const loses = about?.to ?? (about?.access?.anyone && !about.more ? "anyone" : plain ? permission : undefined);
    const upload = act === "upload";
    const numbered = !upload || !!id;
    const file = (key: "file" | "replaces"): OutgoingFact[] => (now?.name ? [{ key, value: now.name, ...(now.kind ? { kind: now.kind } : {}) }] : plain ? rows([key, id]) : wait(key));
    const into = folder ? now?.into ? rows(["into", now.into]) : reading && numbered ? wait("into") : known === "failed" ? [] : rows(["into", folder]) : [];
    return {
      act,
      facts: [
        ...(upload ? [...rows(["file", path], ["copy", name]), ...(id ? file("replaces") : [])] : file("file")),
        ...(act === "unshare" ? named("to", loses) : rows(["to", who])), ...rows(["access", take("role")]),
        ...(upload ? [] : rows(["copy", name])), ...into, ...rest(),
      ],
      ...(words ? { text: words } : {}),
      after: [
        ...rows(["folder", now?.folder], ["owner", now?.owner]),
        ...(about?.access ? [{ key: "has" as const, value: about.access.names.join(", "), count: about.access.count, ...(about.access.anyone ? { anyone: true as const } : {}) }] : []),
      ],
      missing: [
        ...(numbered && (plain || (about && !now?.name)) ? ["file" as const] : []),
        ...(act === "unshare" && about && !loses ? ["who" as const] : []), ...(folder && about && !now?.into ? ["folder" as const] : []),
      ],
      ...more,
    };
  }
  if (act === "remove") return { act, facts: flat(input).filter(({ name }) => name !== "action"), after: [], missing: [] };
  return { act, facts: flat(input), after: [], missing: [] };
}

/** What the thing is called, for the question itself. */
export const nameOf = (known: OutgoingKnown): string => (typeof known === "object" ? (known.file?.name ?? known.event?.title ?? "").trim() : "");

/** The facts that are not what they were before it changed, by their place. */
export function newFacts(facts: readonly OutgoingFact[], before: readonly OutgoingFact[]): ReadonlySet<OutgoingFact> {
  const old = new Set(before.map((fact) => JSON.stringify(fact)));
  return new Set(facts.filter((fact) => !old.has(JSON.stringify(fact))));
}

const bare = (text: string): string => text.replace(/\s+/gu, " ").trim();
const mails = (text: string): string => [...text.toLowerCase().matchAll(/[^\s<>,;]+@[^\s<>,;]+/g)].map(([one]) => one).sort().join(",");

/** Whether the letter on the page is the very one that would go: then it stands once. */
export function isThisLetter({ act, facts, text, original, after, missing, more }: OutgoingContent, value: JsonObject): boolean {
  if (act !== "send" || missing.length || original || after.length || more || facts.some(({ wait }) => wait) || facts.some(({ key }) => !key || !["to", "way", "subject"].includes(key))) return false;
  const of = (key: OutgoingFactKey): string => facts.find((fact) => fact.key === key)?.value ?? "";
  const to = mails(of("to"));
  return !!to && to === mails(isObject(value.to) ? str(value.to.address) : "") && bare(of("subject")) === bare(str(value.subject)) && bare(text ?? "") === bare(str(value.text));
}

/** Words that go to somebody are sent; anything else is done. */
export const isSent = (tool: string): boolean => /(?:gmail|calendar)_send$/.test(tool);
