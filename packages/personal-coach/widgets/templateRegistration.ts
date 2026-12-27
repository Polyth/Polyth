import { createElement, type ReactNode } from "react";
import type { PageComponentProps, WebPackageHost } from "@polyth/web-sdk";
import { COACH_HOME_PAGE_ID, COACH_TEMPLATE_ID } from "../src/template.ts";
import { CoachSign } from "./CoachMark.tsx";
import { t } from "./strings.ts";

type Unregister = () => void;

/**
 * Offer Coach as a project template, with the page its projects open on. Both
 * are optional host seams: on an older host neither is registered and Coach is
 * simply not offered. Returns what to unregister on teardown.
 */
export function registerCoachTemplate(
  host: Pick<WebPackageHost, "projectTemplates" | "pages">,
  renderPage: (props: PageComponentProps) => ReactNode,
): Unregister[] {
  const off: Array<Unregister | undefined> = [
    host.pages?.register({
      id: COACH_HOME_PAGE_ID,
      title: t("coach.workspace.title"),
      component: renderPage,
    }),
    host.projectTemplates?.register({
      id: COACH_TEMPLATE_ID,
      label: () => t("coach.workspace.title"),
      description: () => t("coach.template.description"),
      icon: "target",
      defaultName: () => t("coach.workspace.title"),
      identityTitle: () => t("coach.template.identityTitle"),
      identityNote: () => t("coach.template.identityNote"),
      composition: { directions: ["wellbeing"], packageOverrides: { "personal-coach": "include" } },
      homePageId: COACH_HOME_PAGE_ID,
      mark: () => createElement(CoachSign),
      navigator: "home",
    }),
  ];
  return off.filter((dispose): dispose is Unregister => dispose !== undefined);
}
