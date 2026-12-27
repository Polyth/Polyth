// A package-embeddable conversation (web-sdk `conversation.View`): the host's
// own Timeline for one session plus a lean composer, filling its container.
// It renders a background session the way the split view's companion pane does
// (timelineSession.ts scope, backgroundSessionFeed.ts live feed), so it can sit
// beside the same chat open in the main view without a second socket or an
// active-session change. Reading follows exactly what openSession allows: a
// session that is absent or not the reader's never loads and shows one neutral
// empty state. The full Composer is a singleton bound to the active chat, so
// this view writes in the lean one (the same card, LeanComposer.tsx) and sends
// through `send` (the package's path) or the host's sendToConversation;
// docs/architecture/adr-conversation-view.md. What is sent stands in the
// transcript at once and moves the way it does in the chat. Words selected here
// are quoted into this view's own field, never into the open chat's.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Timeline from "./Timeline.tsx";
import LeanComposer from "./LeanComposer.tsx";
import { beginPendingSend, endPendingSend, getState, setUiError, useSessionModel, useStore } from "../store.ts";
import { isLiveStatus, useBackgroundSessionFeed } from "../backgroundSessionFeed.ts";
import { TimelineSessionProvider } from "../timelineSession.ts";
import { canCollaborateSession } from "../sessionSharing.ts";
import { revealConversationMoment, type ConversationMoment } from "../conversationMoment.ts";
import { quoteForReply } from "../selectionActions.ts";
import { SelectionCommandsContext, type SelectionCommands } from "../selectionCommands.ts";
import { sendToConversation } from "../workbench/profileNavigation.ts";
import { friendlyError } from "../settings.ts";
import { tr } from "../i18n/index.ts";
import "./ConversationView.css";

export interface ConversationViewProps {
  sessionId: string;
  placeholder?: string;
  send?: (input: { text: string; clientId: string }) => Promise<void>;
  className?: string;
  /** Opens at what was said then instead of at the end. */
  moment?: ConversationMoment;
}

function newClientId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `cv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export default function ConversationView({ sessionId, placeholder, send, className, moment }: ConversationViewProps) {
  const session = useStore((state) => state.sessions.find((candidate) => candidate.id === sessionId));
  const feed = useBackgroundSessionFeed(sessionId, session);
  const model = useSessionModel(sessionId);
  const [draft, setDraft] = useState("");
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const shown = useRef(sessionId);
  shown.current = sessionId;
  // A new session starts with an empty draft.
  useEffect(() => { setDraft(""); }, [sessionId]);
  // Echoes of messages sent here, until the feed brings their recorded turns.
  const echoes = useRef(new Set<string>());
  useEffect(() => {
    const mine = echoes.current;
    return () => {
      // That feed ends with this view. The open chat has its own.
      if (getState().activeSessionId !== sessionId) for (const id of mine) endPendingSend(id);
      mine.clear();
    };
  }, [sessionId]);

  const { at, by, passage } = moment ?? {};
  useEffect(() => {
    if (feed !== "ready" || at === undefined || !by) return;
    const gone = new AbortController();
    void revealConversationMoment(sessionId, { at, by, ...(passage ? { passage } : {}) }, gone.signal);
    return () => gone.abort();
  }, [feed, sessionId, at, by, passage]);

  const canWrite = feed === "ready" && session?.status !== "archived" && (!session || canCollaborateSession(session));
  // The words leave the field at once. LeanComposer holds Send while this runs;
  // the field stays focused for the next ones.
  const submit = useCallback(async (text: string) => {
    setDraft("");
    // A working agent takes the message from its queue, which has no place
    // here: the message shows once it is admitted.
    const echo = isLiveStatus(session) ? null : beginPendingSend({
      sessionId,
      text,
      attachments: [],
      ...(session?.model ? { model: session.model } : {}),
    });
    if (echo !== null) echoes.current.add(echo);
    try {
      if (send) await send({ text, clientId: newClientId() });
      else if (!(await sendToConversation(sessionId, text))) throw new Error(tr("common.error"));
    } catch (error) {
      if (echo !== null) endPendingSend(echo);
      // Back into the field, ahead of anything typed since.
      if (mounted.current && shown.current === sessionId) setDraft((typed) => typed.trim() ? `${text}\n\n${typed}` : text);
      setUiError(friendlyError(tr("common.error"), error));
    }
  }, [send, session, sessionId]);

  const field = useRef<HTMLTextAreaElement>(null);
  const selection = useMemo<SelectionCommands>(() => ({
    quote: canWrite ? (text) => {
      setDraft((typed) => `${typed.trim() ? `${typed.trimEnd()}\n\n` : ""}${quoteForReply(text)}`);
      field.current?.focus({ preventScroll: true });
    } : null,
    startNew: null,
  }), [canWrite]);

  return (
    <div className={["conversation-view", className].filter(Boolean).join(" ")} data-feed={feed}>
      <TimelineSessionProvider sessionId={sessionId} companion>
        <div className="focus-conversation conversation-view-body">
          <div className="timeline-wrap">
            {feed === "ready" ? <SelectionCommandsContext.Provider value={selection}><Timeline model={model} /></SelectionCommandsContext.Provider> : (
              <div className="conversation-view-empty" role="status">
                {feed === "failed" ? tr("split.unavailable") : (
                  <>
                    <span className="session-split-skeleton" />
                    <span className="session-split-skeleton" />
                    <span className="session-split-skeleton short" />
                    <span className="sr-only">{tr("split.loading")}</span>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </TimelineSessionProvider>
      {canWrite && (
        <LeanComposer
          className="conversation-view-composer"
          value={draft}
          onChange={setDraft}
          onSend={submit}
          placeholder={placeholder}
          inputRef={field}
        />
      )}
    </div>
  );
}
