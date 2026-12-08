import "./styles.css";
import { createElement } from "react";
import { defineWebPackage } from "@polyth/web-sdk";
import { CONTEXT_PACKAGE_ID } from "../src/types.ts";
import { ContextCard } from "./ContextCard.tsx";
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
    order: 36,
    component: () => createElement(ContextSettingsPage, { host }),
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
  return () => { offPage(); offCard(); };
});
