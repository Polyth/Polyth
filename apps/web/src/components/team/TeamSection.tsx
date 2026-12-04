// The navigator's Team section: the other people of the open Space above the
// projects, and under them the chats that belong to no project. A person's row
// is their direct chat with the reader; with a chat being addressed it adds
// or removes them instead. Nothing renders for someone alone in the Space.
// A person whose account is disabled is listed only when the reader asked
// for it (the navigator's list options), gray and tagged, and cannot be
// written to; hidden, their direct chat is hidden with them.
// The wide navigator draws Team as a row of its header block, a peer of the
// Agents row: the same pill, glyph and trailing chevron, and its people hang
// under it as the agents hang under theirs.
import { useId, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { SessionProjection } from "@polyth/contracts";
import { tr } from "../../i18n/index.ts";
import { readNavigatorState, TEAM_FOLDED_KEY, writeNavigatorState } from "../../navigatorState.ts";
import { conversationUnread, personInitials, unreadBadgeText } from "../../sessionPeople.ts";
import { useStore } from "../../store.ts";
import {
  directChatsByPerson,
  directPartner,
  teamListing,
  toggleNewChatPerson,
  useNewChatPeople,
  usePeopleRoom,
  useShowDisabledPeople,
  useTeam,
  workingChatOf,
  type TeamPerson,
} from "../../team.ts";
import { Badge, CheckIcon, ChevronRightIcon, Icon, PeopleIcon } from "../ui/index.ts";
import PersonChatMenu from "./PersonChatMenu.tsx";
import "./team.css";

interface TeamSectionProps {
  /** Opens a chat the person picked (and closes a drawer navigator). */
  onOpenChat: (sessionId: string) => void;
  /** Shows the unsent chat so the picked people have somewhere to land. */
  onStartChat: () => void;
  /** The chats of the people room that are not a person's row, drawn by the
   *  navigator with its own list so filters and selection apply. */
  renderChats?: (roomId: string, hidden: (session: SessionProjection) => boolean) => ReactNode;
  /** The phone navigator has its own project head and body; Team wears them.
   *  "action": a row of the wide navigator's header block, beside Agents. */
  layout?: "desktop" | "phone" | "action";
}

export default function TeamSection({ onOpenChat, onStartChat, renderChats, layout = "desktop" }: TeamSectionProps) {
  const regionId = useId();
  const { people, selfId } = useTeam();
  const room = usePeopleRoom();
  const sessions = useStore((state) => state.sessions);
  const activeSessionId = useStore((state) => state.activeSessionId);
  const picked = useNewChatPeople();
  const [folded, setFolded] = useState(() => readNavigatorState(TEAM_FOLDED_KEY) === "1");
  // The person whose row menu is open; the row keeps its trigger on screen.
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const showDisabled = useShowDisabledPeople();
  const direct = useMemo(() => directChatsByPerson(sessions, room?.id, selfId), [sessions, room?.id, selfId]);
  const { rows, hasRoomChats } = useMemo(
    () => teamListing(people, sessions, room?.id, selfId, showDisabled),
    [people, sessions, room?.id, selfId, showDisabled],
  );
  const hidden = useMemo(
    () => (session: SessionProjection) => directPartner(session, selfId) !== undefined,
    [selfId],
  );
  if (people.length === 0 || (rows.length === 0 && !hasRoomChats)) return null;

  const toggleFold = () => {
    setFolded((value) => {
      writeNavigatorState(TEAM_FOLDED_KEY, value ? "" : "1");
      return !value;
    });
  };
  const addressing = picked.length > 0 && activeSessionId === null;
  const choose = (person: TeamPerson, event: MouseEvent) => {
    const chat = direct.get(person.userId);
    // A disabled account is never addressed: its row only reopens what was said.
    if (person.disabled) {
      if (chat) onOpenChat(chat.id);
      return;
    }
    // While a chat is being addressed, a person is a recipient to add or drop.
    // Land on the unsent chat first: recipients end the moment a chat is open.
    if (addressing || event.metaKey || event.ctrlKey) {
      onStartChat();
      toggleNewChatPerson(person.userId);
      return;
    }
    if (chat) { onOpenChat(chat.id); return; }
    onStartChat();
    toggleNewChatPerson(person.userId);
  };
  const waiting = folded ? rows.reduce((sum, person) => sum + conversationUnread(direct.get(person.userId)), 0) : 0;

  const unreadMark = waiting > 0 && (
    <span className="session-unread-count team-head-unread" role="img" aria-label={tr("sidebar.sessionlist.unreadMessages", { count: waiting })}>
      {unreadBadgeText(waiting)}
    </span>
  );
  const phone = layout === "phone";
  const action = layout === "action";
  // The Agents row's disclosure keys: left folds, right unfolds.
  const foldKeys = (event: KeyboardEvent) => {
    if ((event.key === "ArrowLeft" && !folded) || (event.key === "ArrowRight" && folded)) {
      event.preventDefault();
      toggleFold();
    }
  };
  // One control: the whole row folds the people away, and the chevron only
  // shows which way, standing where the Agents row's own chevron stands.
  const head = action ? (
    <>
      <button
        type="button"
        className="sidebar-nav-row sidebar-nav-action team-head"
        aria-expanded={!folded}
        {...(folded ? {} : { "aria-controls": regionId })}
        title={tr(folded ? "contextrail.expandValue" : "contextrail.collapseValue", { value: tr("team.title") })}
        onClick={toggleFold}
        onKeyDown={foldKeys}
      >
        <span className="sidebar-nav-glyph" aria-hidden="true"><PeopleIcon size={15} strokeWidth={1.8} /></span>
        <span className="sidebar-nav-label">{tr("team.title")}</span>
        {unreadMark && <span className="sidebar-nav-summary">{unreadMark}</span>}
      </button>
      <span className="sidebar-nav-disclosure team-nav-chevron" aria-hidden="true">
        <ChevronRightIcon />
      </span>
    </>
  ) : phone ? (
    <div className="mobile-nav-project-head team-head">
      <span className="project-glyph"><Icon icon={PeopleIcon} size="sm" /></span>
      <button type="button" className="mobile-nav-project-main" aria-expanded={!folded} onClick={toggleFold}>
        <span className="mobile-nav-project-name">{tr("team.title")}</span>
        {unreadMark}
      </button>
    </div>
  ) : (
    <div className="project-card-shell">
      <button type="button" className="project-card team-head" aria-expanded={!folded} onClick={toggleFold}>
        <span className="project-glyph"><Icon icon={PeopleIcon} size="sm" /></span>
        <span className="project-meta">
          <span className="project-name-line"><span className="project-name">{tr("team.title")}</span></span>
        </span>
        {unreadMark}
      </button>
    </div>
  );

  const bodyClass = phone ? "mobile-nav-project-body team-people"
    : action ? "team-nav-people team-people"
      : "project-tree-sessions team-people";
  const body = !folded && (
    <div className={bodyClass}>
      <div className={phone ? "team-people-list" : "session-org"}>
        <div className={phone ? "team-people-list" : "session-project-sessions"}>
          <div className={phone ? "team-people-list" : "session-date-group"} role="list" aria-label={tr("team.people")}>
            {rows.map((person) => {
              const off = person.disabled === true;
              const chat = direct.get(person.userId);
              const isPicked = !off && addressing && picked.includes(person.userId);
              const isOpen = chat !== undefined && chat.id === activeSessionId;
              const unread = conversationUnread(chat);
              const working = off || unread > 0 || isPicked ? undefined : workingChatOf(sessions, person.userId);
              const label = off
                ? tr("team.disabledPerson", { name: person.name })
                : addressing
                  ? tr(isPicked ? "team.removeFromChat" : "team.addToChat", { name: person.name })
                  : tr("team.openChatWith", { name: person.name });
              const mark = (
                <span className="person-mark team-person-mark" data-person-tone={person.tone} aria-hidden="true">
                  {personInitials(person.name)}
                </span>
              );
              const trailing = isPicked ? (
                <span className="team-person-picked" aria-hidden="true"><Icon icon={CheckIcon} size="sm" /></span>
              ) : unread > 0 ? (
                <span className="session-unread-count" role="img" title={tr("sidebar.sessionlist.unreadMessages", { count: unread })} aria-label={tr("sidebar.sessionlist.unreadMessages", { count: unread })}>
                  {unreadBadgeText(unread)}
                </span>
              ) : working ? (
                <span className="team-person-note ui-meta" data-private="" title={tr("team.workingOn", { title: working.title ?? "" })}>
                  {working.title}
                </span>
              ) : null;
              // The tag says it in words; the gray row only echoes it.
              const tag = off && (
                <Badge className="team-person-tag">{tr("settings.users.disabled")}</Badge>
              );
              const press = (
                <button
                  type="button"
                  className={phone ? "mobile-nav-session-main" : "session-btn"}
                  aria-label={label}
                  aria-current={isOpen ? "true" : undefined}
                  aria-pressed={addressing && !off ? isPicked : undefined}
                  disabled={off && !chat}
                  onClick={(event) => choose(person, event)}
                />
              );
              const menu = chat && (
                <PersonChatMenu
                  chat={chat}
                  name={person.name}
                  layout={phone ? "phone" : "desktop"}
                  open={menuFor === person.userId}
                  onOpenChange={(next) => setMenuFor(next ? person.userId : null)}
                />
              );
              if (phone) {
                return (
                  <div key={person.userId} className="mobile-nav-session-swipe team-person" role="listitem" data-disabled={off ? "" : undefined}>
                    <div className={`mobile-nav-session-row${isPicked || isOpen ? " is-active" : ""}${unread > 0 ? " is-unread" : ""}`} data-lead="mark">
                      {press}
                      <span className="mobile-nav-session-body">
                        <span className="mobile-nav-session-lead" aria-hidden="true">{mark}</span>
                        <span className="mobile-nav-session-heading">
                          <span className="mobile-nav-session-title" dir="auto" data-private="">{person.name}</span>
                        </span>
                        <span className="mobile-nav-session-trailing">
                          <span className="mobile-nav-session-flags">{tag}{trailing}</span>
                        </span>
                      </span>
                      {menu}
                    </div>
                  </div>
                );
              }
              return (
                <div key={person.userId} className="session-subagent-parent team-person" role="listitem" data-disabled={off ? "" : undefined}>
                  <div
                    className={`session-row regular${isPicked || isOpen ? " active" : ""}${unread > 0 ? " unread" : ""}${menu ? " has-menu" : ""}${menu && menuFor === person.userId ? " menu-open" : ""}`}
                    data-lead="mark"
                  >
                    {press}
                    <span className="session-row-body">
                      <span className="session-lead">{mark}</span>
                      <span className="session-title">
                        <span className="session-title-text" data-private="">{person.name}</span>
                      </span>
                      <span className="session-status-zone">
                        <span className="session-identity">{tag}{trailing}</span>
                      </span>
                    </span>
                    {menu}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {room && hasRoomChats && renderChats?.(room.id, hidden)}
    </div>
  );

  if (action) {
    return (
      <div className="sidebar-nav-item team-section" data-team-section="" data-placement="action" data-folded={folded || undefined}>
        {head}
        {/* Scrolls in place under its row, as the Agents section does. */}
        {body && <div id={regionId} className="sidebar-nav-section">{body}</div>}
      </div>
    );
  }
  return (
    <div
      className={phone ? `mobile-nav-project team-section${folded ? "" : " is-expanded"}` : "team-section"}
      data-team-section=""
    >
      {head}
      {body}
    </div>
  );
}
