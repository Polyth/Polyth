import "./styles.css";
import { createElement } from "react";
import { defineWebPackage } from "@polyth/web-sdk";
import CustomTitlesSettingsPage from "./CustomTitlesSettingsPage.tsx";
import RegenerateTitleAction from "./RegenerateTitleAction.tsx";
import RegenerateTitlesBulkAction, { type BulkReport } from "./RegenerateTitlesBulkAction.tsx";
import { customTitlesStrings } from "./strings.ts";

export default defineWebPackage((host) => () => {
  const copy = customTitlesStrings(host.ui.locale.get());
  const off = host.settings.registerPage({
    id: "custom-titles",
    packageId: "custom-titles",
    label: copy.pageLabel,
    group: "Agents",
    icon: "edit",
    order: 70,
    component: () => createElement(CustomTitlesSettingsPage, { host }),
    words: customTitlesStrings,
    settingsItems: [
      {
        id: "custom-titles.mode",
        pageId: "custom-titles",
        label: copy.itemModeLabel,
        description: copy.itemModeDescription,
        keywords: ["title", "session", "fallback", "always"],
        focusTarget: "custom-titles.mode",
      },
      {
        id: "custom-titles.drafts",
        pageId: "custom-titles",
        label: copy.draftTitlesLabel,
        description: copy.draftTitlesHint,
        keywords: ["title", "draft", "unsent", "name"],
        focusTarget: "custom-titles.drafts",
      },
      {
        id: "custom-titles.model",
        pageId: "custom-titles",
        label: copy.itemModelLabel,
        description: copy.itemModelDescription,
        keywords: ["title", "model", "harness", "opencode", "free"],
        focusTarget: "custom-titles.model",
      },
      {
        id: "custom-titles.rules",
        pageId: "custom-titles",
        label: copy.itemRulesLabel,
        description: copy.itemRulesDescription,
        keywords: ["title", "language", "style", "rules"],
        focusTarget: "custom-titles.rules",
      },
      {
        id: "custom-titles.projects",
        pageId: "custom-titles",
        label: copy.itemProjectsLabel,
        description: copy.itemProjectsDescription,
        keywords: ["title", "project", "projects", "rules", "language", "style"],
        focusTarget: "custom-titles.projects",
      },
    ],
  });
  const offAction = host.slots.register({
    slot: "sidebar.session.actions",
    id: "custom-titles.regenerate",
    order: 34,
    render: ({ sessionId, closeMenu }) => typeof sessionId === "string"
      ? createElement(RegenerateTitleAction, {
        key: sessionId,
        host,
        sessionId,
        closeMenu: typeof closeMenu === "function" ? closeMenu as () => void : undefined,
      })
      : null,
  });
  const offBulkAction = host.slots.register({
    slot: "sidebar.sessions.bulk.actions",
    id: "custom-titles.regenerate-selected",
    order: 34,
    render: ({ sessionIds, closeMenu, done, report }) => Array.isArray(sessionIds) && sessionIds.length > 0
      ? createElement(RegenerateTitlesBulkAction, {
        host,
        sessionIds: sessionIds.filter((id): id is string => typeof id === "string"),
        closeMenu: typeof closeMenu === "function" ? closeMenu as () => void : undefined,
        done: typeof done === "function" ? done as () => void : undefined,
        report: typeof report === "function" ? report as BulkReport : undefined,
      })
      : null,
  });
  return () => { offBulkAction(); offAction(); off(); };
});
