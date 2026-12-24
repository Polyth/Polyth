// Back from the open chat. A chat a link opened goes back to where the link
// was: the chat it was read in, or the package page (an agent's). Without one, a
// delegated child (a subagent, a workflow unit) goes back to its parent chat,
// and any other chat offers the `session.header.back` slot, where the package
// that owns the session draws its own Back (an agent's session goes back to its
// agent). All of them use one control, `SessionBackButton`, so the way back
// looks the same wherever it leads.
import { createElement, useSyncExternalStore, type ReactNode } from "react";
import { displayWideSessionTitle } from "../format.ts";
import { FenceErrorBoundary } from "../markdown/fenceRenderers.ts";
import { openSession, returnFromSession } from "../init.ts";
import { getPage, pagesVersion, subscribePages } from "../pages.ts";
import { useReferencedChat, type ReferencedChat } from "../sessionRefs.ts";
import { useStore } from "../store.ts";
import { firstUserTextCached } from "../utils.ts";
import SlotHost from "./slots/SlotHost.ts";
import SessionBackButton, { type SessionBackPresentation } from "./ui/SessionBackButton.tsx";

interface SessionBackProps {
  sessionId: string;
  presentation: SessionBackPresentation;
}

export default function SessionBack({ sessionId, presentation }: SessionBackProps) {
  useSyncExternalStore(subscribePages, pagesVersion, pagesVersion);
  const origin = useStore((state) => state.sessionOrigins[sessionId]);
  const owner = <BackToOwner sessionId={sessionId} presentation={presentation} />;
  if (!origin) return owner;
  const onBack = (): void => returnFromSession(sessionId);
  if (origin.kind === "session") {
    return <BackToReading chatId={origin.sessionId} presentation={presentation} onBack={onBack} otherwise={owner} />;
  }
  // A page whose package is gone leads nowhere.
  const page = getPage(origin.pageId);
  if (!page) return owner;
  const plain = <SessionBackButton presentation={presentation} label={page.title} onBack={onBack} />;
  if (!page.back) return plain;
  return (
    <FenceErrorBoundary fallback={plain} resetKey={`${page.id}:${origin.resource ?? ""}:${pagesVersion()}`}>
      {createElement(page.back, { resource: origin.resource, presentation, onBack })}
    </FenceErrorBoundary>
  );
}

function BackToChat({ chat, presentation, onBack }: {
  chat: ReferencedChat;
  presentation: SessionBackPresentation;
  onBack: () => void;
}) {
  const events = useStore((state) => state.events[chat.id]);
  const label = displayWideSessionTitle(chat.title, chat.titleSource, chat.id, firstUserTextCached(events));
  return <SessionBackButton presentation={presentation} label={label} onBack={onBack} />;
}

/** The chat the link was read in, when this person can still open it. */
function BackToReading({ chatId, otherwise, ...back }: {
  chatId: string;
  presentation: SessionBackPresentation;
  onBack: () => void;
  otherwise: ReactNode;
}) {
  const chat = useReferencedChat(chatId, true);
  return chat ? <BackToChat chat={chat} {...back} /> : otherwise;
}

function BackToOwner({ sessionId, presentation }: SessionBackProps) {
  const parentId = useStore((state) => state.sessions.find((session) => session.id === sessionId)?.parentId);
  // Only a parent this person can open: a child whose parent is not in their
  // list (archived, another person's) keeps the package slot instead.
  const parent = useStore((state) => parentId ? state.sessions.find((session) => session.id === parentId) ?? null : null);
  // The parent keeps its own way back: it was left for this chat, not chosen anew.
  if (parent) return <BackToChat chat={parent} presentation={presentation} onBack={() => { void openSession(parent.id, { back: "keep" }); }} />;
  return <SlotHost slot="session.header.back" context={{ sessionId, presentation }} />;
}
