// A list filter's message hits, listed in place (the phone navigator): the
// chats a title filter cannot show, each with the excerpts that matched, in
// the same rows as the full search, then a way into that search for its
// facets and scope. The lookup is the list filter's own (useChatSearchHits).
import { useEffect, useMemo, useState } from "react";
import type { SessionProjection } from "@polyth/contracts";
import type { SessionSearchResult } from "@polyth/session/web-api";
import { searchTerms } from "@polyth/session/search-text";
import { useStore } from "../store.ts";
import { deriveSessionTitle } from "../format.ts";
import { firstUserTextCached } from "../utils.ts";
import { draftTitleSource } from "../sessionDraft.ts";
import { tr } from "../i18n/index.ts";
import { messageOnlyHits, type ChatSearchHits } from "../chatSearchHits.ts";
import { ChatSearchLink, foundInMessagesLabel } from "./ChatSearchMessagesRow.tsx";
import {
  SessionSearchChatRow,
  SessionSearchMessageRow,
  VISIBLE_MESSAGE_HITS,
  messageMatches,
  searchHitSession,
} from "./SessionSearchRows.tsx";

/** Opens a found chat; `seq` names the message to reveal in it. */
export type OpenChatSearchHit = (sessionId: string, seq?: number) => void;

function HitChat({ result, known, terms, projectName, onOpen }: {
  result: SessionSearchResult;
  known: SessionProjection | undefined;
  terms: readonly string[];
  projectName: string | undefined;
  onOpen: OpenChatSearchHit;
}) {
  const firstText = useStore((s) => firstUserTextCached(s.events[result.sessionId]));
  const session = searchHitSession(result, known);
  return (
    <>
      <SessionSearchChatRow
        session={session}
        title={deriveSessionTitle(session.title, firstText ?? draftTitleSource(session))}
        terms={terms}
        matches={result.matches}
        messageHits={result.messageHits}
        projectName={projectName}
        onActivate={() => onOpen(session.id)}
      />
      {messageMatches(result.matches).slice(0, VISIBLE_MESSAGE_HITS).map((match) => (
        <SessionSearchMessageRow key={match.seq} match={match} onActivate={() => onOpen(session.id, match.seq)} />
      ))}
    </>
  );
}

export function ChatSearchMessageHits({ hits, onOpen, className = "", headingClassName = "chat-search-hits-heading", linkClassName = "" }: {
  hits: ChatSearchHits;
  onOpen: OpenChatSearchHit;
  className?: string;
  headingClassName?: string;
  linkClassName?: string;
}) {
  const projects = useStore((s) => s.projectRegistry.projects);
  const sessions = useStore((s) => s.sessions);
  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.id, s] as const)), [sessions]);
  const projectName = useMemo(() => new Map(projects.map((p) => [p.id, p.name] as const)), [projects]);
  // While the next keystroke's answer is on its way the last one stays, so
  // the list does not blink empty between keystrokes.
  const [settled, setSettled] = useState(hits);
  useEffect(() => { if (!hits.pending) setSettled(hits); }, [hits]);
  const shown = hits.pending && hits.query ? settled : hits;
  if (!shown.query || !hits.query) return null;
  if (shown.failed) {
    return <ChatSearchLink query={hits.query} label={tr("sidebar.searchInMessages", { query: hits.query })} className={linkClassName} />;
  }
  const found = messageOnlyHits(shown.results);
  if (found.length === 0) return null;
  const terms = searchTerms(shown.query);
  const label = foundInMessagesLabel(shown, found.length);
  return (
    <div className={`chat-search-hits ${className}`.trim()} role="group" aria-label={label} aria-busy={hits.pending}>
      <div className={headingClassName} role="separator"><span>{label}</span></div>
      {found.map((result) => (
        <HitChat
          key={result.sessionId}
          result={result}
          known={sessionsById.get(result.sessionId)}
          terms={terms}
          projectName={projectName.get(result.projectId)}
          onOpen={onOpen}
        />
      ))}
      <ChatSearchLink query={hits.query} label={tr("commandpalette.allChatResults", { query: hits.query })} className={linkClassName} />
    </div>
  );
}
