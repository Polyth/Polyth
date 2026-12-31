import "@polyth/standing-chat/widgets/standing.css";
import "./styles.css";
import "./proposal.css";
import "./settings.css";
import "./sheets.css";
import "./path.css";
import "./run.css";
import "./about.css";
import "./measure.css";
import "./coach.css";
import { createElement, type ReactNode } from "react";
import type { SessionEvent } from "@polyth/contracts";
import { defineWebPackage } from "@polyth/web-sdk";
import { onPackageIntent } from "@polyth/web-sdk/package-intents";
import { createCoachApi } from "./api.ts";
import type { CoachClient } from "./store.ts";
import { createCoachJourneyApi } from "./journeyApi.ts";
import CoachPage from "./CoachPage.tsx";
import type { CoachEntry } from "./coachScope.ts";
import { ActiveCoachGate, CoachProjectGate } from "./ProjectGate.tsx";
import { createCoachScope } from "./coachScope.ts";
import {
  AttentionWidget,
  CheckInWidget,
  GoalWidget,
  NextActionWidget,
  TodayWidget,
} from "./CoachView.tsx";
import CoachSettingsPage from "./CoachSettingsPage.tsx";
import { ChatToday, NavigatorToday } from "./CoachLinks.tsx";
import InsightCard from "./InsightCard.tsx";
import { openCoachIntent } from "./packageIntent.ts";
import ProposalCard from "./ProposalCard.tsx";
import { setCoachTranslator, t } from "./strings.ts";
import { createCoachStatus } from "./coachStatus.ts";
import { COACH_HOME_PAGE_ID, COACH_MATTER_PURPOSE, COACH_TEMPLATE_ID } from "../src/template.ts";
import { registerCoachTemplate } from "./templateRegistration.ts";

export default defineWebPackage((host) => () => {
  setCoachTranslator((key, values) => host.ui.locale.translate(key, values), () => host.ui.locale.get());
  const errorText = host.errors.friendly;
  const ui = host.ui.components;
  const status = createCoachStatus(host.sessions);
  const scope = createCoachScope({
    onMatters: status.learn,
    makeApi: (projectId) => createCoachJourneyApi(createCoachApi(projectId), projectId),
    openSession: host.conversation.openSession,
    ...(host.navigation.openPage ? { openCoach: (projectId: string) => host.navigation.openPage!(COACH_HOME_PAGE_ID, "today", { projectId }) } : {}),
    friendlyError: errorText,
    isCoachProject: (projectId) => host.projectTemplates?.of?.(projectId ?? "")?.id === COACH_TEMPLATE_ID,
    navigationToken: () => {
      const state = host.store.getSnapshot();
      return JSON.stringify([state.activeProjectId, state.activeSessionId, state.activeView, state.overlay, state.railPlugin]);
    },
  });
  const activeCoachProject = (): string | null => {
    const id = host.store.getSnapshot().activeProjectId;
    return scope.isCoachProject(id) ? id : null;
  };

  // Refresh follows normal client lifecycle — focus and opening the surface.
  // There is no Coach poller and no visible Refresh button.
  const onFocus = () => { if (document.visibilityState !== "hidden") scope.refreshAll(); };
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onFocus);
  const isOpen = () => {
    const state = host.store.getSnapshot();
    return state.railPlugin === "personal-coach" || state.activeView === "personal-coach";
  };
  let wasOpen = isOpen();
  // The launcher is offered only while a Coach project is open: the capability
  // is `available()` there and nowhere else, so the rail hides it elsewhere.
  let wasCoach = activeCoachProject() !== null;
  const stopNavigation = host.store.subscribe(() => {
    const open = isOpen();
    const project = activeCoachProject();
    if (open && !wasOpen && project) void scope.entry(project).client.refresh();
    wasOpen = open;
    if ((project !== null) !== wasCoach) {
      wasCoach = project !== null;
      host.capabilities.notify();
    }
  });

  const openCoach = () => {
    const project = activeCoachProject();
    if (!project) return;
    void scope.entry(project).client.refresh();
    host.navigation.openWorkspacePane("personal-coach");
  };
  const openSettings = () => host.navigation.openSettingsPage("personal-coach");

  const pageOf = (entry: CoachEntry, asked: { resource?: string | null; onResourceDone?(): void } = {}) => createElement(CoachPage, {
    key: entry.projectId, entry, ui, friendlyError: errorText, openSettings, ...asked,
    ...(host.ui.useWindowBack ? { useWindowBack: host.ui.useWindowBack } : {}),
    openProvider: (sourceId: string) => host.navigation.openSettingsPage(sourceId),
  });
  // A dashboard widget shows its project's data inside a Coach project and one
  // quiet line everywhere else.
  const widget = (Component: (props: { client: CoachClient; ui: typeof ui }) => ReactNode) =>
    (context: { projectId: string | null }) => createElement(CoachProjectGate, {
      scope,
      projectId: context.projectId,
      children: (entry) => createElement(Component, { client: entry.client, ui }),
    });

  const off = [
    // Its matters stand on its page; the project's mark still tells about them.
    ...(host.sessions.claimListing ? [host.sessions.claimListing(COACH_MATTER_PURPOSE)] : []),
    ...(host.sessions.contributeProjectStatus ? [host.sessions.contributeProjectStatus(status.source)] : []),
    ...registerCoachTemplate(host, (props) => createElement(CoachProjectGate, {
      scope,
      projectId: props.projectId,
      children: (entry) => pageOf(entry, {
        resource: props.resource,
        onResourceDone: () => { if (props.projectId) host.navigation.openPage?.(COACH_HOME_PAGE_ID, null, { projectId: props.projectId }); },
      }),
    })),
    host.surfaces.register({
      id: "personal-coach",
      title: t("coach.workspace.title"),
      description: t("coach.workspace.description"),
      capabilityId: "personal-coach",
      order: 34,
      component: () => createElement(ActiveCoachGate, { scope, store: host.store, children: (entry) => pageOf(entry) }),
      presentation: {
        kind: "workspace",
        // Coach is the surface the user works in, with the conversation as its
        // companion rather than the other way round: it takes the majority of
        // the workspace on a wide screen and the host keeps Chat above its
        // floor. Below `minWidth` the host promotes it to full screen, which is
        // what a phone and a narrow window get.
        defaultRatio: 0.62,
        minWidth: 380,
        minHeight: 320,
        preferredMaxWidth: 1280,
        keepAlive: true,
        escape: "close",
        dock: "side",
      },
    }),
    host.capabilities.register({
      id: "personal-coach",
      label: t("coach.workspace.title"),
      plainDescription: t("coach.capability.description"),
      keywords: ["coach", "goals", "commitments", "today", "focus", "routines", "review"],
      standardTier: "primary",
      standardRank: 16,
      defaultRails: { wellbeing: "top" },
      open: openCoach,
      available: () => activeCoachProject() !== null,
    }),
    host.settings.registerPage({
      id: "personal-coach",
      packageId: "personal-coach",
      label: t("coach.settings.title"),
      group: "Workspace",
      icon: "coach",
      order: 80,
      component: () => createElement(ActiveCoachGate, {
        scope,
        store: host.store,
        children: (entry) => createElement(CoachSettingsPage, {
          api: entry.api,
          client: entry.client,
          ui,
          confirm: host.ui.confirm,
          friendlyError: errorText,
        }),
      }),
      settingsItems: [
        {
          id: "personal-coach-behavior",
          pageId: "personal-coach",
          label: t("coach.settings.item.behavior"),
          description: t("coach.settings.item.behaviorDescription"),
          keywords: ["coach", "tone", "initiative", "timezone", "style"],
          focusTarget: "personal-coach-behavior",
        },
        {
          id: "personal-coach-reminders",
          pageId: "personal-coach",
          label: t("coach.settings.item.reminders"),
          description: t("coach.settings.item.remindersDescription"),
          keywords: ["coach", "reminder", "daily", "weekly", "review", "schedule"],
          focusTarget: "personal-coach-reminders",
        },
        {
          id: "personal-coach-data",
          pageId: "personal-coach",
          label: t("coach.settings.item.data"),
          description: t("coach.settings.item.dataDescription"),
          keywords: ["coach", "reset", "data", "forget", "clear", "privacy"],
          focusTarget: "personal-coach-data",
        },
      ],
    }),
    host.widgets.registerPlugin({
      id: "personal-coach",
      name: t("coach.settings.title"),
      widgets: [
        {
          id: "personal-coach.today",
          // Shown on a fresh phone Workspace of these project kinds (rank, lower first).
          panelDefaultRanks: { wellbeing: 0 },
          title: t("coach.tab.today"),
          description: t("coach.widget.todayDescription"),
          defaultSlot: "workspace.main",
          supportedSlots: ["workspace.main", "workspace.right", "workspace.bottom"],
          defaultSize: { w: 6, h: 3 },
          minSize: { w: 3, h: 2 },
          scope: "global",
          recommended: true,
          defaultVisible: false,
          render: widget(TodayWidget),
        },
        {
          id: "personal-coach.next-action",
          title: t("coach.upcoming.title"),
          description: t("coach.widget.nextDescription"),
          defaultSlot: "workspace.right",
          supportedSlots: ["workspace.main", "workspace.right", "workspace.bottom"],
          defaultSize: { w: 3, h: 2 },
          minSize: { w: 2, h: 2 },
          scope: "global",
          recommended: true,
          defaultVisible: false,
          render: widget(NextActionWidget),
        },
        {
          id: "personal-coach.attention",
          title: t("coach.attention.title"),
          description: t("coach.widget.attentionDescription"),
          defaultSlot: "workspace.right",
          supportedSlots: ["workspace.main", "workspace.right", "workspace.bottom"],
          defaultSize: { w: 3, h: 2 },
          minSize: { w: 2, h: 2 },
          scope: "global",
          defaultVisible: false,
          render: widget(AttentionWidget),
        },
        {
          id: "personal-coach.goal",
          // Shown on a fresh phone Workspace of these project kinds (rank, lower first).
          panelDefaultRanks: { wellbeing: 2 },
          title: t("coach.goals.title"),
          description: t("coach.widget.goalDescription"),
          defaultSlot: "workspace.right",
          supportedSlots: ["workspace.main", "workspace.right", "workspace.bottom"],
          defaultSize: { w: 4, h: 2 },
          minSize: { w: 3, h: 2 },
          scope: "global",
          defaultVisible: false,
          render: widget(GoalWidget),
        },
        {
          id: "personal-coach.check-in",
          // Shown on a fresh phone Workspace of these project kinds (rank, lower first).
          panelDefaultRanks: { wellbeing: 1 },
          title: t("coach.checkin.title"),
          description: t("coach.widget.checkinDescription"),
          defaultSlot: "workspace.right",
          supportedSlots: ["workspace.main", "workspace.right", "workspace.bottom"],
          defaultSize: { w: 4, h: 3 },
          minSize: { w: 3, h: 2 },
          scope: "global",
          defaultVisible: false,
          render: widget(CheckInWidget),
        },
      ],
    }),
    // The way back to the day: a menu under a Coach project in the navigator and
    // one line above the composer of its chats (the chat title is hidden by default,
    // so a header phrase was never seen). Both stay empty for any other project.
    host.slots.register({
      id: "personal-coach.navigator-today",
      slot: "sidebar.project.leading",
      order: 5,
      render: (context) => createElement(NavigatorToday, { scope, navigation: host.navigation, ui: host.ui, context: context as Record<string, unknown> }),
    }),
    host.slots.register({
      id: "personal-coach.chat-today",
      slot: "session.composer.before",
      order: 880,
      meta: { title: t("coach.link.chatTitle") },
      render: ({ sessionId }) => typeof sessionId === "string"
        ? createElement(ChatToday, { key: sessionId, scope, host, sessionId })
        : null,
    }),
    host.slots.register({
      id: "personal-coach.proposal-card",
      slot: "session.timeline.event",
      order: 30,
      meta: { eventTypes: ["coach/proposal-created"] },
      render: (props) => createElement(ActiveCoachGate, {
        scope,
        store: host.store,
        quiet: true,
        children: (entry) => createElement(ProposalCard, {
          event: props.event as SessionEvent,
          api: entry.api, client: entry.client, ui,
          friendlyError: errorText,
        }),
      }),
    }),
    host.slots.register({
      id: "personal-coach.insight-card",
      slot: "session.timeline.event",
      order: 31,
      meta: { eventTypes: ["coach/insight-created"] },
      render: (props) => createElement(ActiveCoachGate, {
        scope,
        store: host.store,
        quiet: true,
        children: (entry) => createElement(InsightCard, {
          event: props.event as SessionEvent,
          api: entry.api, client: entry.client, ui,
          friendlyError: errorText,
        }),
      }),
    }),
    // A notice's button. One pressed while Polyth was closed waits for this.
    onPackageIntent("personal-coach", (intent) => { openCoachIntent(host, intent); }),
  ];

  return () => {
    scope.dispose();
    status.dispose();
    stopNavigation();
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onFocus);
    off.toReversed().forEach((dispose) => dispose?.());
  };
});
