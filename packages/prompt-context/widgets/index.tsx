import "./styles.css";
import { createElement, type ReactNode } from "react";
import { defineWebPackage } from "@polyth/web-sdk";
import { CONTEXT_PACKAGE_ID } from "../src/types.ts";
import { ChatSourcesMarker, ChatSourcesPanel, ChatSourcesSummary, type ChatSourcesKind } from "./ChatSourcesMenu.tsx";
import { ContextCard, ContextShare } from "./ContextCard.tsx";
import ContextSettingsPage from "./ContextSettingsPage.tsx";
import { contextStrings } from "./strings.ts";

export default defineWebPackage((host) => () => {
  const t = contextStrings(host.ui.locale.get());
  const offPage = host.settings.registerPage({
    id: CONTEXT_PACKAGE_ID,
    packageId: CONTEXT_PACKAGE_ID,
    label: t.settingsTitle,
    group: "Customize",
    icon: "layout-grid",
    component: () => createElement(ContextSettingsPage, { host }),
    words: contextStrings,
    settingsItems: [
      {
        id: "prompt-context.sources",
        pageId: CONTEXT_PACKAGE_ID,
        label: t.sectionSources,
        description: t.pageBlurb,
        keywords: ["context", "prompt", "tokens", "system prompt", "tools", "skills", "instructions", "behavior", "lazy"],
        focusTarget: "prompt-context.sources",
      },
      {
        id: "prompt-context.profiles",
        pageId: CONTEXT_PACKAGE_ID,
        label: t.sectionProfile,
        description: t.scopeHint,
        keywords: ["context", "profile", "project", "harness", "lean"],
        focusTarget: "prompt-context.profiles",
      },
      {
        id: "prompt-context.subagents",
        pageId: CONTEXT_PACKAGE_ID,
        label: t.shortSubagents,
        description: t.shortSubagentsHint,
        keywords: ["subagent", "worker", "delegation", "short", "context", "tokens"],
        focusTarget: "prompt-context.subagents",
      },
    ],
  });
  const offCard = host.slots.register({
    id: "prompt-context.first-prompt",
    slot: "composer.context.details",
    order: 30,
    render: (props) => (
      <ContextCard
        host={host}
        sessionId={typeof props.sessionId === "string" ? props.sessionId : null}
        projectId={typeof props.projectId === "string" ? props.projectId : null}
        onOpen={() => {
          if (typeof props.closeCard === "function") props.closeCard();
          host.navigation.openSettingsPage(CONTEXT_PACKAGE_ID);
        }}
      />
    ),
  });
  const offShare = host.slots.register({
    id: "prompt-context.share",
    slot: "composer.context.share",
    render: (props) => (
      <ContextShare
        host={host}
        sessionId={typeof props.sessionId === "string" ? props.sessionId : null}
        projectId={typeof props.projectId === "string" ? props.projectId : null}
      />
    ),
  });
  // Tools and Skills head the composer's Add menu: switched per chat.
  // Older hosts have no composer seam: the rows are simply absent there.
  const chatItem = (kind: ChatSourcesKind, order: number, icon: () => ReactNode) =>
    host.composer?.registerAddMenuItem({
      id: `prompt-context.${kind}`,
      section: "agent",
      order,
      label: () => kind === "tools" ? contextStrings(host.ui.locale.get()).chatTools : contextStrings(host.ui.locale.get()).chatSkills,
      description: () => kind === "tools"
        ? contextStrings(host.ui.locale.get()).chatToolsHint
        : contextStrings(host.ui.locale.get()).chatSkillsHint,
      icon,
      // A chat that does not exist yet has nothing to switch.
      isAvailable: (context) => context.sessionId !== null,
      summary: (scope) => <ChatSourcesSummary host={host} kind={kind} {...scope} />,
      panel: (props) => <ChatSourcesPanel host={host} kind={kind} {...props} />,
      ...(kind === "tools" ? { marker: ChatSourcesMarker } : {}),
      // Hosts without submenus open the same content as a dialog.
      activate: (context) => {
        context.openDialog((close) => (
          <ChatSourcesPanel host={host} kind={kind} context={context} back={close} closeMenu={close} />
        ));
      },
    });
  const offTools = chatItem("tools", -20, () => host.ui.icons.plug?.() ?? null);
  const offSkills = chatItem("skills", -10, () => host.ui.icons.book?.() ?? null);
  return () => { offPage(); offCard(); offShare(); offTools?.(); offSkills?.(); };
});
