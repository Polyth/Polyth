// How the navigator lists a project made from a template that asked for it
// (`ProjectTemplateDefinition.navigator: "home"`, @polyth/web-sdk): the project
// is an entry into its package's page, not a list of chats. Its row opens the
// page, under it only that package's `sidebar.project.leading` rows show, and
// New chat opens the page with `PROJECT_HOME_COMPOSE` so the page decides where
// the person writes. The host never names the package. Kept free of JSX so
// node:test can import it.
import { useSyncExternalStore } from "react";
import type { ProjectComposition } from "@polyth/contracts";
import { getPage, pagesVersion, subscribePages } from "./pages.ts";
import { getProjectTemplate, projectTemplatesVersion, subscribeProjectTemplates } from "./projectTemplates.ts";
import { newChatOptions } from "./repositoryFilter.ts";
import { listSlots } from "./slots.ts";
import { getState, openPage, startFreshSession } from "./store.ts";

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

function subscribe(listener: () => void): () => void {
  const offTemplates = subscribeProjectTemplates(listener);
  const offPages = subscribePages(listener);
  return () => { offTemplates(); offPages(); };
}

function version(): string {
  return `${projectTemplatesVersion()}:${pagesVersion()}`;
}

/** Re-render when a template or a page registers or leaves. */
export function useProjectNavigatorVersion(): string {
  return useSyncExternalStore(subscribe, version, version);
}
