// The way back to the day from outside the Coach page: a short menu under the project
// in the navigator (the conversation, Path, About me, Chats) and one quiet line above the composer of an open chat.
// Neither polls, and neither mounts for another project.
import { useEffect, useSyncExternalStore } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { COACH_HOME_PAGE_ID } from "../src/template.ts";
import type { CoachScope } from "./coachScope.ts";
import { CircleCheckGlyph, HistoryGlyph, MessageGlyph, PersonGlyph, TargetGlyph } from "./glyphs.tsx";
import { useCoach } from "./store.ts";
import { t } from "./strings.ts";

type Navigation = Pick<WebPackageHost["navigation"], "openPage" | "setActiveView">;

function CountLink({ scope, projectId, navigation }: { scope: CoachScope; projectId: string; navigation: Navigation }) {
  const count = useCoach(scope.entry(projectId).client).home?.today.count;
  return <button type="button" className="personal-coach-root coach-link" data-variant="chat" onClick={() => navigation.openPage?.(COACH_HOME_PAGE_ID, "today", { projectId })}>
    <CircleCheckGlyph size={16} className="coach-link-glyph" />
    <span>{count && count.total > 0 ? t("coach.day.todayCount", { done: count.done, total: count.total }) : t("coach.tab.today")}</span>
  </button>;
}

/** The menu under a Coach project in the navigator (the project opens on its home page, with no chat list). Nothing for any other project. */
export function NavigatorToday({ scope, navigation, context }: { scope: CoachScope; navigation: Navigation; context: Record<string, unknown> }) {
  const projectId = typeof context.projectId === "string" ? context.projectId : "";
  if (!scope.isCoachProject(projectId) || context.query) return null;
  const onNavigate = typeof context.onNavigate === "function" ? context.onNavigate as () => void : undefined;
  return <NavigatorMenu key={projectId} scope={scope} projectId={projectId} navigation={navigation} phone={context.surface === "phone"} {...(onNavigate ? { onNavigate } : {})} />;
}

function NavigatorMenu({ scope, projectId, navigation, phone, onNavigate }: { scope: CoachScope; projectId: string; navigation: Navigation; phone: boolean; onNavigate?: () => void }) {
  useEffect(() => { scope.learnMatters(projectId); }, [scope, projectId]);
  const rows: Array<{ resource: string; label: string; icon: typeof TargetGlyph }> = [
    // `today`, not the bare page: the page may still stand on another view.
    { resource: "today", label: t("coach.view.talk"), icon: MessageGlyph },
    { resource: "path", label: t("coach.view.path"), icon: TargetGlyph },
    { resource: "about", label: t("coach.view.about"), icon: PersonGlyph },
    { resource: "chats", label: t("coach.view.chats"), icon: HistoryGlyph },
  ];
  return <nav className="personal-coach-root coach-links" data-surface={phone ? "phone" : undefined} aria-label={t("coach.workspace.title")}>
    {rows.map(({ resource, label, icon: Glyph }) => (
      <button
        key={resource}
        type="button"
        className="personal-coach-root coach-link"
        data-variant="nav"
        onClick={() => { navigation.openPage?.(COACH_HOME_PAGE_ID, resource, { projectId }); onNavigate?.(); }}
      >
        <span className="coach-link-glyph" aria-hidden="true"><Glyph size={18} /></span>
        <span>{label}</span>
      </button>
    ))}
  </nav>;
}

/** The line above the composer of a chat that belongs to a Coach project: the whole line is the way back to the day. */
export function ChatToday({ scope, host, sessionId }: { scope: CoachScope; host: WebPackageHost; sessionId: string }) {
  const projectId = useSyncExternalStore(
    host.sessions.subscribe,
    () => host.sessions.get(sessionId)?.projectId,
    () => undefined,
  );
  if (typeof projectId !== "string" || !scope.isCoachProject(projectId)) return null;
  return <CountLink scope={scope} projectId={projectId} navigation={host.navigation} />;
}
