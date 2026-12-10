// One-line chat finder query shared by the Polyth control tool (`session.find`),
// the CLI (`polyth find`) and the summaries route (`?find=`). Words match a
// chat's title, branch or worktree path; `key:value` filters narrow by state.
// Pure: it names no store, package or Space.

import type { SessionProjection, SessionStatus, SessionSummaryQuery } from "./index.ts";

/** Store-level narrowing of a summaries read (`SessionSummaryQuery.find`). */
export interface SessionFindFilter {
  /** Any of these statuses. */
  statuses?: SessionStatus[];
  /** None of these statuses. */
  notStatuses?: SessionStatus[];
  /** true: failed, or at rest after a turn that ended in an error. false: neither. */
  errored?: boolean;
  /** false: not pinned for the reader (true rides on `SessionSummaryQuery.pinned`). */
  unpinned?: true;
  /** true: has its own git worktree; false: works in a shared checkout. */
  isolated?: boolean;
  /** Isolation lifecycle states (`active`, `merge-ready`, `conflict`, `missing`…). */
  isolationStates?: string[];
  /** true: a chat of its own; false: a sub-session. */
  topLevel?: boolean;
  parentId?: string;
  paused?: boolean;
  /** Label names, every one, ignoring case. */
  labels?: string[];
  /** Pinned or resolved harness id. */
  harness?: string;
  /** Part of the model id, ignoring case. */
  model?: string;
  /** Leading characters of the session id. */
  idPrefix?: string;
  /** Words found together in one message of the chat. */
  text?: string;
}

/** What a finder read learned beyond the summary row, by session id. */
export interface SessionFoundFacts {
  isolation?: string;
  labels?: string[];
  /** The error the last turn ended with, shortened. */
  error?: string;
}

export interface ParsedSessionFind {
  /** Plain words for `SessionSummaryQuery.query`. */
  words: string;
  find: SessionFindFilter;
  /** For `SessionSummaryQuery.archived`: undefined lists both. */
  archived?: boolean;
  attentionOnly?: true;
  pinned?: true;
  fromTime?: number;
  cursor?: { updatedAt: number; id: string };
}

export type SessionFindParse = { ok: true; query: ParsedSessionFind } | { ok: false; error: string };

const STATUS_WORDS: Record<string, SessionStatus[]> = {
  working: ["working"], running: ["working"], busy: ["working"],
  waiting: ["waiting"],
  idle: ["idle"],
  finished: ["finished"],
};

const STATUSES: readonly SessionStatus[] = ["idle", "working", "waiting", "reconciling", "epoch-pending", "unknown", "finished", "failed", "archived"];

const IS_VALUES = "working|waiting|idle|done|failed|finished|archived|pinned|isolated|paused|attention|top|child";
const FILTER_KEYS = "is:, status:, iso:, label:, harness:, model:, parent:, id:, since:, text:, in:all, before:";

const DURATION = /^(\d{1,5})([mhdw])$/;
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** Builds the `before:` value that continues a listing after `row`. */
export const sessionFindCursor = (row: { updatedAt: number; id: string }): string => `${row.updatedAt}~${row.id}`;

/** Splits on spaces, keeping `"quoted phrases"` (also as a filter value) whole. */
const tokens = (raw: string): string[] => raw.match(/-?[a-z]+:"[^"]*"|"[^"]*"|\S+/gi) ?? [];

/**
 * Parses a finder query. `self` answers `parent:me`; `now` anchors `since:3d`.
 * Archived chats are left out unless the query asks for them (`is:archived`,
 * `in:all` or `status:archived`).
 */
export function parseSessionFind(
  raw: string,
  options: { self?: string; now?: number } = {},
): SessionFindParse {
  const find: SessionFindFilter = {};
  const words: string[] = [];
  const query: Omit<ParsedSessionFind, "words" | "find"> = {};
  let archived: boolean | undefined = false;
  const push = (key: "statuses" | "notStatuses" | "labels" | "isolationStates", ...values: string[]): void => {
    (find as Record<string, string[]>)[key] = [...new Set([...(find[key] ?? []), ...values])];
  };
  const fail = (error: string): SessionFindParse => ({ ok: false, error });
  for (const token of tokens(raw.slice(0, 500))) {
    const facet = /^(-?)([a-z]+):(.+)$/i.exec(token);
    if (!facet) { words.push(token); continue; }
    const negated = facet[1] === "-";
    const key = facet[2]!.toLowerCase();
    const value = facet[3]!.replace(/^"(.*)"$/, "$1").trim();
    if (!value) return fail(`${key}: needs a value`);
    if (negated && key !== "is" && key !== "status") return fail(`only is: and status: can be negated (-${key}:${value})`);
    const lower = value.toLowerCase();
    switch (key) {
      case "is": {
        const statuses = STATUS_WORDS[lower];
        if (statuses) { push(negated ? "notStatuses" : "statuses", ...statuses); break; }
        if (lower === "failed" || lower === "error" || lower === "errored") { find.errored = !negated; break; }
        if (lower === "done" || lower === "completed") {
          if (negated) return fail("-is:done is not supported; use is:working, is:waiting or is:failed");
          push("statuses", "idle", "finished");
          find.errored = false;
          break;
        }
        if (lower === "archived") { archived = !negated; break; }
        if (lower === "pinned") { if (negated) find.unpinned = true; else query.pinned = true; break; }
        if (lower === "isolated") { find.isolated = !negated; break; }
        if (lower === "paused") { find.paused = !negated; break; }
        if (lower === "top" || lower === "root") { find.topLevel = !negated; break; }
        if (lower === "child" || lower === "sub" || lower === "subagent") { find.topLevel = negated; break; }
        if (lower === "attention" || lower === "unread") {
          if (negated) return fail(`-is:${lower} is not supported`);
          query.attentionOnly = true;
          break;
        }
        return fail(`unknown is:${value}; use is:${IS_VALUES} (negate with -is:)`);
      }
      case "status":
        if (!STATUSES.includes(lower as SessionStatus)) return fail(`unknown status:${value}; use ${STATUSES.join("|")}`);
        push(negated ? "notStatuses" : "statuses", lower);
        break;
      case "iso":
        find.isolated = true;
        push("isolationStates", lower);
        break;
      case "label": push("labels", value); break;
      case "harness": find.harness = value; break;
      case "model": find.model = value; break;
      case "parent":
        if (lower === "me" && !options.self) return fail("parent:me needs a calling chat");
        find.parentId = lower === "me" ? options.self : value;
        break;
      case "id":
        if (!/^[\w-]{2,64}$/.test(value)) return fail("id: takes the leading characters of a session id");
        find.idPrefix = lower;
        break;
      case "since": {
        const duration = DURATION.exec(lower);
        const time = duration ? (options.now ?? Date.now()) - Number(duration[1]) * UNIT_MS[duration[2]!]! : Date.parse(value);
        if (!Number.isFinite(time)) return fail(`since: takes 30m, 6h, 3d, 2w or a date, not ${value}`);
        query.fromTime = Math.max(0, time);
        break;
      }
      case "before": {
        const cursor = /^(\d{1,15})~(.+)$/.exec(value);
        if (!cursor) return fail("before: takes the cursor a listing printed");
        query.cursor = { updatedAt: Number(cursor[1]), id: cursor[2]! };
        break;
      }
      case "text": find.text = find.text ? `${find.text} ${value}` : value; break;
      case "in":
        if (lower !== "all") return fail("in: takes all (archived chats too)");
        archived = undefined;
        break;
      case "marker":
        return fail("markers (needs review, reply later, important) are listed by the polyth_session_markers tool; label: finds labels");
      default:
        return fail(`unknown filter ${key}:; use ${FILTER_KEYS}`);
    }
  }
  // A status filter that names archived chats asks for them.
  if (find.statuses?.includes("archived") && archived === false) archived = undefined;
  return {
    ok: true,
    query: {
      words: words.join(" "),
      find,
      ...(archived !== undefined ? { archived } : {}),
      ...query,
    },
  };
}

/** The summaries read a parsed finder query asks for, without its scope and page size. */
export function sessionFindSummaryQuery(parsed: ParsedSessionFind): Omit<SessionSummaryQuery, "projectId" | "limit"> {
  return {
    find: parsed.find,
    ...(parsed.words ? { query: parsed.words } : {}),
    ...(parsed.archived !== undefined ? { archived: parsed.archived } : {}),
    ...(parsed.attentionOnly ? { attentionOnly: true } : {}),
    ...(parsed.pinned ? { pinned: true } : {}),
    ...(parsed.fromTime !== undefined ? { fromTime: parsed.fromTime } : {}),
    ...(parsed.cursor ? { cursor: parsed.cursor } : {}),
  };
}

/** A page's `found`, narrowed to the rows its reader keeps: nothing about a
 *  chat the reader cannot see leaves with it. */
export function keepFound(
  found: Readonly<Record<string, SessionFoundFacts>> | undefined,
  sessions: readonly { id: string }[],
): { found?: Record<string, SessionFoundFacts> } {
  if (!found) return {};
  return { found: Object.fromEntries(sessions.flatMap((session) => found[session.id] ? [[session.id, found[session.id]!]] : [])) };
}

/** 5m, 3h, 4d: how long ago, in the fewest characters. */
const sinceText = (time: number, now: number): string => {
  const minutes = Math.max(0, Math.round((now - time) / 60_000));
  return minutes < 60 ? `${minutes}m` : minutes < 2_880 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1_440)}d`;
};

/** One finder row: id, status, age and title, then only the facts it has. */
export function sessionFoundLine(
  session: SessionProjection,
  facts: SessionFoundFacts | undefined,
  options: { now?: number; project?: string } = {},
): string {
  const title = (session.title || "(untitled)").replace(/\s+/g, " ").trim();
  const attention = session.attention && (session.attention.permissions || session.attention.questions);
  return [
    session.id,
    session.status,
    sinceText(session.updatedAt, options.now ?? Date.now()),
    title.length > 80 ? `${title.slice(0, 79)}…` : title,
    options.project ? `@${options.project}` : "",
    session.parentId ? "sub" : "",
    session.pinned ? "pinned" : "",
    session.paused ? "paused" : "",
    attention ? "needs-you" : "",
    facts?.isolation ? `iso:${facts.isolation}` : "",
    ...(facts?.labels ?? []).map((label) => `#${label.replace(/\s+/g, "-")}`),
    facts?.error ? `error: ${facts.error}` : "",
  ].filter(Boolean).join(" · ");
}

/** A finder page as text: a head line, then one line per chat. `where`
 *  names the scope ("in Polyth"); `projects` names each row's project when
 *  the page spans several. */
export function sessionFindText(
  page: { sessions: readonly SessionProjection[]; found?: Readonly<Record<string, SessionFoundFacts>>; next?: { updatedAt: number; id: string } },
  where: string,
  options: { now?: number; projects?: ReadonlyMap<string, string> } = {},
): string {
  const now = options.now ?? Date.now();
  const count = page.sessions.length;
  const more = page.next ? ` · more: add before:${sessionFindCursor(page.next)}` : "";
  const head = count ? `${count} chat${count === 1 ? "" : "s"} ${where}${more}` : `No chats match ${where}${more}.`;
  return [head, ...page.sessions.map((session) => sessionFoundLine(session, page.found?.[session.id], {
    now,
    ...(options.projects ? { project: options.projects.get(session.projectId) ?? session.projectId } : {}),
  }))].join("\n");
}
