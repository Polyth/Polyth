// The way back to the day from outside the Coach page: a short menu under the project
// in the navigator (the conversation, Path, About me, Chats; folded, how much of the day is done)
// and one quiet line above the composer of an open chat.
// Neither polls, and neither mounts for another project.
import { useEffect, useSyncExternalStore } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { COACH_HOME_PAGE_ID } from "../src/template.ts";
import type { CoachScope } from "./coachScope.ts";
import { CircleCheckGlyph } from "./glyphs.tsx";
import type { CoachPlaceId } from "./place.ts";
import { useCoach } from "./store.ts";
import { t } from "./strings.ts";

type Navigation = Pick<WebPackageHost["navigation"], "openPage" | "setActiveView">;
type NavigatorProps = { scope: CoachScope; navigation: Navigation; ui: Pick<WebPackageHost["ui"], "components"> };

function CountLink({ scope, projectId, navigation }: { scope: CoachScope; projectId: string; navigation: Navigation }) {
  const count = useCoach(scope.entry(projectId).client).home?.today.count;
  return <button type="button" className="personal-coach-root coach-link" data-variant="chat" onClick={() => navigation.openPage?.(COACH_HOME_PAGE_ID, "today", { projectId })}>
    <CircleCheckGlyph size={16} className="coach-link-glyph" />
    <span>{count && count.total > 0 ? t("coach.day.todayCount", { done: count.done, total: count.total }) : t("coach.tab.today")}</span>
  </button>;
}

/** How much of the day is done, on the project's folded row. Nothing on a day that asks for nothing. */
function DayCount({ scope, projectId }: { scope: CoachScope; projectId: string }) {
  const count = useCoach(scope.entry(projectId).client).home?.today.count;
  if (!count || count.total === 0) return null;
  const done = { done: count.done, total: count.total };
  return <span role="img" aria-label={t("coach.day.todayCount", done)}>{t("coach.day.count", done)}</span>;
}

/** The menu under a Coach project in the navigator (the project opens on its home page, with no chat list). Nothing for any other project. */
export function NavigatorToday({ context, ...host }: NavigatorProps & { context: Record<string, unknown> }) {
  const { scope } = host;
  const projectId = typeof context.projectId === "string" ? context.projectId : "";
  const mine = scope.isCoachProject(projectId);
  useEffect(() => { if (mine) scope.learnMatters(projectId); }, [scope, projectId, mine]);
  if (!mine || context.query) return null;
  if (context.folded === true) return <DayCount key={projectId} scope={scope} projectId={projectId} />;
  const onNavigate = typeof context.onNavigate === "function" ? context.onNavigate as () => void : undefined;
  return <NavigatorMenu key={projectId} {...host} projectId={projectId} surface={context.surface === "phone" ? "phone" : "desktop"} {...(onNavigate ? { onNavigate } : {})} />;
}

function NavigatorMenu({ scope, projectId, navigation, ui, surface, onNavigate }: NavigatorProps & { projectId: string; surface: "desktop" | "phone"; onNavigate?: () => void }) {
  const Row = ui.components.NavigatorRow!;
  const { place } = scope.entry(projectId);
  const here = useSyncExternalStore(place.subscribe, place.get, place.get);
  const rows: Array<{ id: CoachPlaceId; label: string }> = [
    { id: "talk", label: t("coach.view.talk") },
    { id: "path", label: t("coach.view.path") },
    { id: "about", label: t("coach.view.about") },
    { id: "chats", label: t("coach.view.chats") },
  ];
  return <nav aria-label={t("coach.workspace.title")}>
    {rows.map(({ id, label }) => (
      <Row
        key={id}
        label={label}
        current={here === id}
        surface={surface}
        // `today`, not the bare page: the page may still stand on another view.
        onClick={() => { navigation.openPage?.(COACH_HOME_PAGE_ID, id === "talk" ? "today" : id, { projectId }); onNavigate?.(); }}
      />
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
