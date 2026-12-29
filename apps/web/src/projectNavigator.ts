// How the navigator lists a project made from a template that asked for it
// (`ProjectTemplateDefinition.navigator: "home"`, @polyth/web-sdk): the project
// is an entry into its package's page, not a list of chats. Its row opens the
// page together with its menu (only that package's `sidebar.project.leading`
// rows), the next press folds the menu, and New chat opens the page with
// `PROJECT_HOME_COMPOSE` so the page decides where the person writes. The host
// never names the package. Kept free of JSX so node:test can import it.
import { useSyncExternalStore } from "react";
import type { ProjectComposition } from "@polyth/contracts";
import { getExpandedProjects, setExpandedProjects } from "./expandedProjects.ts";
import { getPage, pagesVersion, subscribePages } from "./pages.ts";
import { rootProjects } from "./privateRoom.ts";
import { rankProjectsByRecentSessions, spaceActivity, withSpaceActivity } from "./projectRecency.ts";
import { getProjectTemplate, projectTemplatesVersion, subscribeProjectTemplates } from "./projectTemplates.ts";
import { newChatOptions } from "./repositoryFilter.ts";
import { listingClaimsPending, subscribeSessionListing } from "./sessionListing.ts";
import { listSlots } from "./slots.ts";
import { getSpacesState } from "./spaces.ts";
import { activateProject, getState, openPage, startFreshSession } from "./store.ts";

/** The page resource New chat opens a home-navigator project with. */
export const PROJECT_HOME_COMPOSE = "compose";

export interface ProjectHomeNavigator {
  pageId: string;
  /** The package whose rows the project keeps in the navigator. */
  ownerPackageId: string | undefined;
}

type TemplateProject = { composition?: Pick<ProjectComposition, "template"> | undefined };
type ChatProject = TemplateProject & Parameters<typeof newChatOptions>[0] & { id: string };

/** The home page a project's navigator entry opens, or undefined for an
 *  ordinary project: its template asks for it and names a registered page of
 *  the SAME package (an unknown template or page leaves the project ordinary,
 *  so its chats are never unreachable). */
export function projectHomeNavigator(project: TemplateProject | null | undefined): ProjectHomeNavigator | undefined {
  const template = getProjectTemplate(project?.composition?.template);
  if (template?.navigator !== "home" || template.homePageId === undefined) return undefined;
  const page = getPage(template.homePageId);
  if (page === undefined || page.ownerPackageId !== template.ownerPackageId) return undefined;
  return { pageId: page.id, ownerPackageId: template.ownerPackageId };
}

/** `sidebar.project.leading` contributions a home-navigator project leaves out:
 *  everything another package (or the host) put there. */
export function foreignLeadingSections(home: ProjectHomeNavigator): string[] {
  return listSlots("sidebar.project.leading")
    .filter((item) => home.ownerPackageId === undefined || item.ownerPackageId !== home.ownerPackageId)
    .map((item) => item.id);
}

/** Open the project's home page. False for an ordinary project. */
export function openProjectHome(project: (TemplateProject & { id: string }) | null | undefined, resource: string | null = null): boolean {
  const home = projectHomeNavigator(project);
  return home !== undefined && project != null && openPage(home.pageId, resource, { projectId: project.id });
}

/** At launch, a project whose template's package has not loaded yet: whether
 *  it keeps a menu or a list of chats is not known, so neither is shown. */
export function projectHomePending(project: TemplateProject | null | undefined): boolean {
  const template = project?.composition?.template;
  return template !== undefined && listingClaimsPending() && getProjectTemplate(template) === undefined;
}

/** The entry of the open-projects set (expandedProjects.ts) that keeps a
 *  project's fold. A home-navigator project has one of its own: entering it
 *  (the rail, a notice) opens a project's list of chats, but a menu stays
 *  folded until the person unfolds it. */
export function projectFoldId(project: TemplateProject & { id: string }): string {
  return projectHomeNavigator(project) || projectHomePending(project) ? `${project.id}#menu` : project.id;
}

/** Whether a project's list, or its menu, shows under its row. */
export function projectShowsOpen(project: TemplateProject & { id: string }, expanded: ReadonlySet<string>): boolean {
  return expanded.has(projectFoldId(project)) && !projectHomePending(project);
}

/** A press on the row of a project with its own menu. Folded, it opens the
 *  page and the menu under the row; open, it only folds the menu and the
 *  person stays where they are. A project still pending is entered: its page
 *  comes on screen with its package. Returns whether the press went anywhere,
 *  so a drawer gets out of the way. */
export function pressProjectHome(project: TemplateProject & { id: string }): boolean {
  const fold = projectFoldId(project);
  const next = new Set(getExpandedProjects());
  const folds = projectShowsOpen(project, next);
  if (folds) next.delete(fold);
  else next.add(fold);
  setExpandedProjects(next);
  if (folds) return false;
  if (openProjectHome(project)) return true;
  activateProject(project.id);
  return true;
}

/** Such a project's row was pressed where its menu cannot show (the group of a
 *  closed Space): the menu is open once the project is. */
export function unfoldProjectHome(project: TemplateProject & { id: string }): void {
  const fold = projectFoldId(project);
  if (fold !== project.id) setExpandedProjects((current) => (current.has(fold) ? current : new Set(current).add(fold)));
}

/** New chat from a navigator: the home page's composer for a home-navigator
 *  project, the new-chat screen for every other one. */
export function startProjectChat(project: ChatProject): void {
  if (openProjectHome(project, PROJECT_HOME_COMPOSE)) return;
  startFreshSession(project.id, newChatOptions(project));
}

/** New chat where only the project's id is known (the phone header's button). */
export function startChatInProject(projectId: string): void {
  const project = getState().projectRegistry.projects.find((candidate) => candidate.id === projectId);
  if (openProjectHome(project, PROJECT_HOME_COMPOSE)) return;
  startFreshSession(projectId);
}

/** The projects the new-chat screen offers. A home-navigator project is
 *  written to on its own page, which is another screen, so it is never one of
 *  them, nor is a project whose package has yet to say which it is. */
export function newChatProjects<T extends TemplateProject>(projects: readonly T[]): T[] {
  return projects.filter((project) => !projectHomeNavigator(project) && !projectHomePending(project));
}

/** New chat that names no project (the command and its shortcut, a chat with a
 *  person) is always an ordinary one: in the project the person is in, or from
 *  a home-navigator project in the ordinary one used last, the first the
 *  new-chat screen lists. With no ordinary project it opens the page's own
 *  composer. `options` are for the project it was asked from. */
export function startNewChat(
  projectId: string | null = getState().activeProjectId,
  options: Parameters<typeof startFreshSession>[1] = {},
): void {
  if (!projectId) return;
  const { projectRegistry: { projects }, sessions } = getState();
  if (newChatProjects(projects).some((project) => project.id === projectId)) {
    startFreshSession(projectId, options);
    return;
  }
  const recent = withSpaceActivity(sessions, spaceActivity(getSpacesState().activeSpaceId ?? ""));
  const target = rankProjectsByRecentSessions(newChatProjects(rootProjects(projects)), recent)[0];
  if (target) startFreshSession(target.id, newChatOptions(target));
  else startChatInProject(projectId);
}

function subscribe(listener: () => void): () => void {
  const offTemplates = subscribeProjectTemplates(listener);
  const offPages = subscribePages(listener);
  const offLaunch = subscribeSessionListing(listener);
  return () => { offTemplates(); offPages(); offLaunch(); };
}

function version(): string {
  return `${projectTemplatesVersion()}:${pagesVersion()}:${listingClaimsPending()}`;
}

/** Re-render when a template or a page registers or leaves, and when the
 *  launch has heard every package. */
export function useProjectNavigatorVersion(): string {
  return useSyncExternalStore(subscribe, version, version);
}
