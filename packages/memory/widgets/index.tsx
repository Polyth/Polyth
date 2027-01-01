import "./styles.css";
import { defineWebPackage } from "@polyth/web-sdk";
import MemoryOverviewPage from "./MemoryOverviewPage.tsx";
import MemorySettings from "./MemorySettings.tsx";
import { ChatMemoryScope, InvitationNotice, ShareOffer, type Notify } from "./MyNotes.tsx";
import { reflectStrings } from "./reflectStrings.ts";
import { MemoryUiContext, type MemoryUi } from "./ui.tsx";

export default defineWebPackage((host) => () => {
  const translate = host.ui.locale.translate;
  const notify: Notify = (input) => host.notifications?.show(input);
  // The page is drawn with the shell's own controls.
  const ui: MemoryUi = { components: host.ui.components, icons: host.ui.icons, ...(host.ui.confirm ? { confirm: host.ui.confirm } : {}) };
  const slots = [
    host.slots.register({
      id: "memory.chat-scope",
      slot: "composer.context.details",
      order: 20,
      // Only among other people: alone, there is nothing to tell apart.
      render: (props) => typeof props.privateChat === "boolean"
        ? <ChatMemoryScope
            privateChat={props.privateChat}
            translate={translate}
            onOpenNotes={typeof props.projectId === "string" ? () => {
              if (typeof props.closeCard === "function") props.closeCard();
              host.projectSettings.open?.(props.projectId as string, "memory");
            } : undefined}
          />
        : null,
    }),
    host.slots.register({
      id: "memory.share-offer",
      slot: "session.timeline.after",
      order: 3,
      render: (props) => props.privateAmongOthers === true && typeof props.projectId === "string" && typeof props.sessionId === "string"
        ? <ShareOffer
            projectId={props.projectId}
            sessionId={props.sessionId}
            settled={props.turnStatus !== "working"}
            latestPromptAt={typeof props.latestPromptAt === "number" ? props.latestPromptAt : 0}
            translate={translate}
            notify={notify}
          />
        : null,
    }),
    host.slots.register({
      id: "memory.invitation-notice",
      slot: "settings.users.invite.notice",
      render: () => <InvitationNotice translate={translate} />,
    }),
  ];
  // Settings → Memory: the Space's tidying rules, the projects they apply to
  // and the person's own notes. Each project's notes stay in its own dialog.
  const unregisterPage = host.settings.registerPage({
    id: "memory",
    packageId: "memory",
    words: reflectStrings,
    label: translate("memory.name"),
    group: "Workspace",
    icon: "brain",
    component: () => (
      <MemoryUiContext.Provider value={ui}>
        <MemoryOverviewPage
          t={host.ui.locale.translate}
          locale={host.ui.locale.get()}
          {...(host.projectSettings.open ? { openProject: (projectId: string) => host.projectSettings.open?.(projectId, "memory") } : {})}
          announce={(text) => notify({ kind: "success", title: text })}
        />
      </MemoryUiContext.Provider>
    ),
    settingsItems: [
      { id: "memory.upkeep.schedule", pageId: "memory", label: translate("memory.upkeep.whenHeading"), description: translate("memory.overview.searchSchedule"), keywords: ["memory", "upkeep", "cleanup", "schedule", "threshold", "notes", "tidy"], focusTarget: "memory.upkeep.schedule" },
      { id: "memory.upkeep.personal", pageId: "memory", label: translate("memory.upkeep.personalHeading"), description: translate("memory.upkeep.personalDescription"), keywords: ["memory", "personal", "notes", "upkeep"], focusTarget: "memory.upkeep.personal" },
    ],
  });
  const unregister = host.projectSettings.register({
    id: "memory",
    order: 30,
    label: host.ui.locale.translate("memory.name"),
    description: host.ui.locale.translate("memory.description"),
    icon: "brain",
    visible: () => true,
    render: ({ projectId, project, mobile, onBack, onClose }) => (
      <MemoryUiContext.Provider value={ui}>
        <MemorySettings
          projectId={projectId}
          project={project}
          mobile={mobile}
          locale={host.ui.locale.get()}
          translate={host.ui.locale.translate}
          notify={notify}
          onBack={onBack}
          onClose={onClose}
          openRules={() => host.navigation.openSettingsPage("memory", { itemId: "memory.upkeep.schedule" })}
        />
      </MemoryUiContext.Provider>
    ),
  });
  // Early in the first-open tour: what memory is for and where it lives
  // (each project's menu → Project settings → Memory, in the project list).
  const unregisterIntro = host.onboarding?.registerShellIntroStep?.({
    id: "memory.where",
    after: "start",
    title: "memory.intro.title",
    body: "memory.intro.body",
    anchors: [".sidebar:not(.collapsed) .sidebar-expanded-shell", ".sidebar-collapsed-rail", ".header-drawer-btn"],
    prefer: "right",
    phone: { body: "memory.intro.phoneBody", anchors: [".mobile-float-navigation"] },
  });
  return () => {
    unregisterPage();
    unregister();
    unregisterIntro?.();
    for (const dispose of slots) dispose();
  };
});
