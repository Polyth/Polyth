// The phone's head of a page about one chat (`PageDefinition.chat`): the
// islands that chat has, its own menu last, with the page's signs in place of
// the new-chat one. Like the chat's, they float over what scrolls under them.
import { useMemo, useRef, type ReactNode } from "react";
import type { SessionProjection } from "@polyth/contracts";
import { displaySessionTitle } from "../../format.ts";
import { tr } from "../../i18n/index.ts";
import { refreshSessions } from "../../init.ts";
import { resolveSessionStatus } from "../../sessionStatus.ts";
import { useStore } from "../../store.ts";
import { GlassIsland, IconButton, MenuIcon, SessionBackButton } from "../ui/index.ts";
import MobileSessionMenu from "./MobileSessionMenu.tsx";
import { openPhoneNavigator } from "./openPhoneLayer.ts";

export default function ChatPageHeader({ session, back, children }: {
  session: SessionProjection | undefined;
  /** A page under this page leads back to it instead of to the navigator. */
  back?: { label: string; onBack: () => void };
  /** The page's signs: large `IconButton`s. */
  children: ReactNode;
}) {
  const actions = useRef<HTMLDivElement>(null);
  const navigatorOpen = useStore((state) => state.sidebarOpen);
  const sessions = useStore((state) => state.sessions);
  const pinned = useMemo(() => sessions.filter((one) => one.pinned && one.projectId === session?.projectId), [sessions, session?.projectId]);
  return (
    <div className="mobile-session-floats" aria-label={tr("mobile.island.workspaceNavigation")}>
      <GlassIsland className="mobile-float-navigation">
        {back
          ? <SessionBackButton presentation="island" label={back.label} onBack={back.onBack} />
          : <IconButton icon={MenuIcon} label={tr("mobile.island.openNavigation")} size="lg" variant="ghost" aria-expanded={navigatorOpen} onClick={openPhoneNavigator} />}
      </GlassIsland>
      <GlassIsland ref={actions} className="mobile-float-actions">
        {children}
        {session && <MobileSessionMenu
          session={session}
          title={displaySessionTitle(session.title, session.id)}
          status={resolveSessionStatus(session)}
          meta=""
          pinnedSessions={pinned}
          onChanged={() => void refreshSessions(session.projectId)}
          anchorRef={actions}
        />}
      </GlassIsland>
    </div>
  );
}
