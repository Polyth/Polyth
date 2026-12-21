// The way back to the day from outside the Coach page: a short menu under the project
// in the navigator (Today, Path, Week, Chats) and one quiet line above the composer of an open chat. Both read the same
// per-project client as the page (`home.today.count`), so the number is one
// number everywhere; neither polls, and neither mounts for another project.
import { useSyncExternalStore } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { COACH_HOME_PAGE_ID } from "../src/template.ts";
import type { CoachScope } from "./coachScope.ts";
import { CalendarGlyph, CircleCheckGlyph, MessageGlyph, TargetGlyph } from "./glyphs.tsx";
import { useCoach } from "./store.ts";
import { t } from "./strings.ts";

type Navigation = Pick<WebPackageHost["navigation"], "openPage" | "setActiveView">;

function CountLink({ scope, projectId, navigation, variant, onNavigate }: {
  scope: CoachScope;
  projectId: string;
  navigation: Navigation;
  variant: "nav" | "chat";
  onNavigate?: () => void;
}) {
  const entry = scope.entry(projectId);
  const home = useCoach(entry.client).home;
  const count = home?.today.count;
  const label = count && count.total > 0 ? t("coach.day.todayCount", { done: count.done, total: count.total }) : t("coach.tab.today");
  const go = () => { navigation.openPage?.(COACH_HOME_PAGE_ID, "today", { projectId }); onNavigate?.(); };
  return <button type="button" className="personal-coach-root coach-link" data-variant={variant} onClick={go}>
    <CircleCheckGlyph size={variant === "chat" ? 16 : 18} className="coach-link-glyph" />
    <span>{label}</span>
  </button>;
}

/** The menu under a Coach project in the navigator (the project opens on its home page, with no chat list): Today, Path, Week, Chats. Nothing for any other project. */
export function NavigatorToday({ scope, navigation, context }: { scope: CoachScope; navigation: Navigation; context: Record<string, unknown> }) {
  const projectId = typeof context.projectId === "string" ? context.projectId : "";
  if (!scope.isCoachProject(projectId) || context.query) return null;
  const onNavigate = typeof context.onNavigate === "function" ? context.onNavigate as () => void : undefined;
  return <NavigatorMenu scope={scope} projectId={projectId} navigation={navigation} phone={context.surface === "phone"} {...(onNavigate ? { onNavigate } : {})} />;
}

function NavigatorMenu({ scope, projectId, navigation, phone, onNavigate }: { scope: CoachScope; projectId: string; navigation: Navigation; phone: boolean; onNavigate?: () => void }) {
  const count = useCoach(scope.entry(projectId).client).home?.today.count;
  const rows: Array<{ resource: string; label: string; Glyph: typeof CircleCheckGlyph }> = [
    // `today`, not the bare page: the page may still stand on another tab.
    { resource: "today", label: count && count.total > 0 ? t("coach.day.todayCount", { done: count.done, total: count.total }) : t("coach.tab.today"), Glyph: CircleCheckGlyph },
    { resource: "path", label: t("coach.tab.path"), Glyph: TargetGlyph },
    { resource: "week", label: t("coach.tab.week"), Glyph: CalendarGlyph },
    { resource: "chats", label: t("coach.tab.chats"), Glyph: MessageGlyph },
  ];
  return <nav className="personal-coach-root coach-links" data-surface={phone ? "phone" : undefined} aria-label={t("coach.workspace.title")}>
    {rows.map(({ resource, label, Glyph }) => (
      <button
        key={resource}
        type="button"
        className="personal-coach-root coach-link"
        data-variant="nav"
        onClick={() => { navigation.openPage?.(COACH_HOME_PAGE_ID, resource, { projectId }); onNavigate?.(); }}
      >
        <Glyph size={18} className="coach-link-glyph" />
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
  return <CountLink scope={scope} projectId={projectId} navigation={host.navigation} variant="chat" />;
}
