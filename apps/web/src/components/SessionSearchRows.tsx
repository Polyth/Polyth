// The rows of the one chat search: a chat row and the message excerpts under
// it. The full search (SessionSearch) lists them as listbox options; the phone
// navigator lists a query's message hits with the same rows, so a chat found
// by what was said in it reads the same everywhere.
import type { ReactNode } from "react";
import type { SessionProjection } from "@polyth/contracts";
import type { SessionSearchMatch, SessionSearchResult } from "@polyth/session/web-api";
import { getState } from "../store.ts";
import { openSession } from "../init.ts";
import { requestConversationReveal } from "../conversationReveal.ts";
import { ago } from "../format.ts";
import { tr } from "../i18n/index.ts";
import { highlightRanges, segmentHighlights } from "../sessionSearchQuery.ts";

/** Message excerpts shown under a chat before "+N more". */
export const VISIBLE_MESSAGE_HITS = 3;

export type SessionSearchMessageMatch = SessionSearchMatch & { seq: number };

export function Highlighted({ text, ranges }: { text: string; ranges: ReadonlyArray<readonly [number, number]> }): ReactNode {
  if (ranges.length === 0) return text;
  return segmentHighlights(text, ranges).map((seg, i) =>
    seg.hit ? <mark key={i} className="session-search-mark">{seg.text}</mark> : <span key={i}>{seg.text}</span>);
}

/** A result's message matches that can open the chat at that message. */
export function messageMatches(matches: readonly SessionSearchMatch[]): SessionSearchMessageMatch[] {
  return matches.filter((m): m is SessionSearchMessageMatch => m.field === "message" && typeof m.seq === "number");
}

/** The chat a server hit names: the client's own copy, or — for a chat this
 *  client has not paged in yet — one built from the server's row, so search
 *  still finds what the list hides. */
export function searchHitSession(result: SessionSearchResult, known: SessionProjection | undefined): SessionProjection {
  return known ?? {
    id: result.sessionId,
    projectId: result.projectId,
    title: result.title,
    status: result.status as SessionProjection["status"],
    createdAt: result.updatedAt,
    updatedAt: result.updatedAt,
  };
}

/** Opens a found chat; with a message `seq`, reveals that message in it. */
export function openSearchHit(sessionId: string, seq?: number): Promise<void> {
  return openSession(sessionId).then(() => {
    if (seq === undefined) return;
    requestConversationReveal(sessionId, seq, { current: () => getState().activeSessionId === sessionId });
  });
}

/** Listbox wiring of a row inside the full search; rows elsewhere are plain buttons. */
interface SearchRowOption {
  id: string;
  selected: boolean;
  onHover: () => void;
}

function optionProps(option: SearchRowOption | undefined) {
  return option
    ? { id: option.id, role: "option" as const, "aria-selected": option.selected, onMouseMove: () => { if (!option.selected) option.onHover(); } }
    : {};
}

export function SessionSearchChatRow({
  session,
  title,
  terms,
  matches,
  messageHits,
  projectName,
  option,
  onActivate,
}: {
  session: SessionProjection;
  title: string;
  terms: readonly string[];
  matches: readonly SessionSearchMatch[];
  messageHits: number;
  /** Shown when the results span projects. */
  projectName?: string | undefined;
  option?: SearchRowOption;
  onActivate: () => void;
}) {
  const labels = matches.filter((m) => m.field === "label");
  const hidden = Math.max(0, messageHits - Math.min(VISIBLE_MESSAGE_HITS, matches.filter((m) => m.field === "message").length));
  return (
    <button
      type="button"
      className={`session-search-row session-search-row--session${option?.selected ? " active" : ""}`}
      {...optionProps(option)}
      onClick={onActivate}
    >
      <span className={`dot ${session.status}`} aria-hidden="true" />
      <span className="session-search-row-main">
        <span className="session-search-title"><Highlighted text={title} ranges={highlightRanges(title, terms)} /></span>
        <span className="session-search-sub ui-meta">
          {projectName && <span className="session-search-project">{projectName}</span>}
          {session.branch && <span className="session-search-branch"><Highlighted text={session.branch} ranges={highlightRanges(session.branch, terms)} /></span>}
          {labels.map((m, k) => (
            <span key={k} className="session-search-label"><Highlighted text={m.snippet} ranges={highlightRanges(m.snippet, terms)} /></span>
          ))}
          {session.status === "archived" && <span className="session-search-archived">{tr("sessionsearch.facetArchived")}</span>}
        </span>
      </span>
      <span className="session-search-row-meta">
        {hidden > 0 && <span className="session-search-more">{tr("sessionsearch.moreMatches", { count: hidden })}</span>}
        <time className="session-search-time">{ago(session.lastTurnAt ?? session.updatedAt ?? session.createdAt)}</time>
      </span>
    </button>
  );
}

export function SessionSearchMessageRow({
  match,
  option,
  onActivate,
}: {
  match: SessionSearchMessageMatch;
  option?: SearchRowOption;
  onActivate: () => void;
}) {
  return (
    <button
      type="button"
      className={`session-search-row session-search-row--message${option?.selected ? " active" : ""}`}
      {...optionProps(option)}
      title={tr("sessionsearch.openMessage")}
      onClick={onActivate}
    >
      {/* The speaker leads the excerpt inline, so the text starts right
          after it instead of after a fixed column. */}
      <span className="session-search-snippet">
        <span className={`session-search-role session-search-role--${match.role ?? "assistant"}`}>
          {match.role === "user" ? tr("sessionsearch.you") : tr("sessionsearch.agent")}
          <span className="sr-only">: </span>
        </span>
        <Highlighted text={match.snippet} ranges={match.ranges ?? []} />
      </span>
      {typeof match.time === "number" && <time className="session-search-time">{ago(match.time)}</time>}
    </button>
  );
}
