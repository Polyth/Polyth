// A package-embeddable conversation (web-sdk `conversation.View`): the host's
// own Timeline for one session plus a lean composer, filling its container.
// It renders a background session the way the split view's companion pane does
// (timelineSession.ts scope, backgroundSessionFeed.ts live feed), so it can sit
// beside the same chat open in the main view without a second socket or an
// active-session change. Reading follows exactly what openSession allows: a
// session that is absent or not the reader's never loads and shows one neutral
// empty state. The full Composer is a singleton bound to the active chat, so
// this view sends through `send` (the package's path) or the host's
// sendToConversation; docs/architecture/adr-conversation-view.md.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import Timeline from "./Timeline.tsx";
import { IconButton, SendIcon, Textarea } from "./ui/index.ts";
import { setUiError, useSessionModel, useStore } from "../store.ts";
import { useBackgroundSessionFeed } from "../backgroundSessionFeed.ts";
import { TimelineSessionProvider } from "../timelineSession.ts";
import { canCollaborateSession } from "../sessionSharing.ts";
import { sendToConversation } from "../workbench/profileNavigation.ts";
import { friendlyError } from "../settings.ts";
import { tr } from "../i18n/index.ts";
import "./ConversationView.css";

export interface ConversationViewProps {
  sessionId: string;
  placeholder?: string;
  send?: (input: { text: string; clientId: string }) => Promise<void>;
  className?: string;
}

function newClientId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `cv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export default function ConversationView({ sessionId, placeholder, send, className }: ConversationViewProps) {
  const session = useStore((state) => state.sessions.find((candidate) => candidate.id === sessionId));
  const feed = useBackgroundSessionFeed(sessionId, session);
  const model = useSessionModel(sessionId);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // A new session starts with an empty draft.
  useEffect(() => { setDraft(""); }, [sessionId]);

  const canWrite = feed === "ready" && session?.status !== "archived" && (!session || canCollaborateSession(session));
  const submit = useCallback(async () => {
    const text = draft.trim();
    if (!text || busy) return;
    setBusy(true);
    try {
      if (send) await send({ text, clientId: newClientId() });
      else if (!(await sendToConversation(sessionId, text))) throw new Error(tr("common.error"));
      if (mounted.current) setDraft("");
    } catch (error) {
      setUiError(friendlyError(tr("common.error"), error));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [draft, busy, send, sessionId]);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  };

  return (
    <div className={["conversation-view", className].filter(Boolean).join(" ")} data-feed={feed}>
      <TimelineSessionProvider sessionId={sessionId} companion>
        <div className="focus-conversation conversation-view-body">
          <div className="timeline-wrap">
            {feed === "ready" ? <Timeline model={model} /> : (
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
        <form className="conversation-view-composer" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <Textarea
            autoGrow
            minRows={1}
            maxRows={6}
            value={draft}
            placeholder={placeholder ?? ""}
            aria-label={placeholder || tr("composer.sendMessage")}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            disabled={busy}
          />
          <IconButton
            icon={SendIcon}
            type="submit"
            variant="quiet"
            label={tr("composer.sendMessage")}
            disabled={busy || draft.trim() === ""}
          />
        </form>
      )}
    </div>
  );
}
