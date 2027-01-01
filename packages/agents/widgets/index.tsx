// The base's own first: what this package says about it comes after.
import "@polyth/standing-chat/widgets/standing.css";
import "./styles.css";
import "./standing-agent.css";
import "./agent-file.css";
import "./agent-letter.css";
import "./agent-plan.css";
import "./agent-tasks.css";
import "./agent-control.css";
import { createElement } from "react";
import { defineWebPackage, type NavigatorSectionSlotMeta } from "@polyth/web-sdk";
import { onPackageIntent } from "@polyth/web-sdk/package-intents";
import AgentsPage from "./AgentsPage.tsx";
import AgentNavSection, { type AgentNavContext } from "./AgentNavSection.tsx";
import AgentsRow from "./AgentsRow.tsx";
import MakeAgentAction from "./MakeAgentAction.tsx";
import AgentSessionChip, { AgentPageBack } from "./AgentSessionChip.tsx";
import AgentFutureApproval, { type PolicyEffect } from "./AgentFutureApproval.tsx";
import { bindAgentsHost } from "./agentsStore.ts";
import { registerAgentPlaces } from "./agentGuidePlaces.ts";
import { agentProjectStatusSource } from "./agentProjectStatus.ts";
import { AGENTS_PAGE_ID, openAgentIntent, openAgentNotice, openAgentsHome } from "./agentActions.ts";
import { AGENT_MATTER_PURPOSE, AGENT_REVIEW_PURPOSE, AGENT_SESSION_PURPOSE } from "../src/agentSession.ts";
import { REVIEW_BLOCK } from "../src/agentReview.ts";
import { AgentChangesBlock } from "./AgentChangesBlock.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";

export default defineWebPackage((host) => () => {
  const off = [
    registerAgentPlaces(host),
    // An agent opens in place of Chat, like a chat does: its own screen,
    // reached from its row in the navigator.
    ...(host.pages ? [host.pages.register({
      id: AGENTS_PAGE_ID,
      title: tr("agents.navSection"),
      component: ({ resource }) => createElement(AgentsPage, { host, resource }),
      back: (props) => createElement(AgentPageBack, props),
    })] : []),
    host.capabilities.register({
      id: "schedule",
      label: tr("agents.navSection"),
      plainDescription: tr("agents.capability.description"),
      keywords: ["agents", "agent", "schedule", "planner", "planned", "recurring", "automation", "heartbeat", "proactive"],
      standardTier: "more",
      standardRank: 14,
      defaultRails: { general: "right", operations: "top", home: "top", wellbeing: "top", finance: "top", personal: "right" },
      open: () => { openAgentsHome(host); },
      available: () => typeof host.navigation.openPage === "function",
    }),
    host.widgets.registerPlugin({
      id: "schedule",
      name: tr("agents.navSection"),
      widgets: [{
        id: "schedule.main",
        title: tr("agents.navSection"),
        description: tr("agents.capability.description"),
        defaultSlot: "workspace.main",
        supportedSlots: ["workspace.main", "workspace.bottom"],
        defaultSize: { w: 12, h: 6 },
        render: () => <AgentsPage host={host} resource={null} />,
      }, {
        // On the new-chat screen from the start; moved or switched off there.
        id: "schedule.row",
        title: tr("agents.navSection"),
        description: tr("agents.rowDescription"),
        kind: "mini-widget",
        defaultSlot: "session.empty.widgets",
        supportedSlots: ["session.empty.widgets"],
        defaultVisible: true,
        render: ({ editing }) => <AgentsRow host={host} editing={editing} />,
      }],
    }),
    // Agents live among a project's sessions, above its pinned chats. The list
    // options can hide them, or draw every project's agents once at the top of
    // the navigator; while the Agents row (capability `schedule`) is shown
    // above the list they unfold from that row instead.
    host.slots.register({
      slot: "sidebar.project.leading",
      id: "schedule.agents",
      order: 10,
      meta: {
        navigatorSection: {
          label: () => tr("agents.navSection"),
          capability: "schedule",
          navigatorTop: true,
        } satisfies NavigatorSectionSlotMeta,
      },
      // Above the new chat's full project list there is room for one row only.
      render: (context) => context.placement === "picker"
        ? createElement(AgentsRow, { host, placement: "picker", query: context.query as string, onNavigate: context.onNavigate as () => void })
        : createElement(AgentNavSection, { host, context: context as AgentNavContext }),
    }),
    // An agent's own session, opened in Chat, leads its header with Back to
    // the agent: the host's Back control, named and marked as the agent.
    host.slots.register({
      slot: "session.header.back",
      id: "schedule.agent-session",
      order: 15,
      render: ({ sessionId, presentation }) => typeof sessionId === "string"
        ? createElement(AgentSessionChip, {
          key: sessionId,
          host,
          sessionId,
          presentation: presentation === "island" ? "island" : "bar",
        })
        : null,
    }),
    // A decision on an agent's own session can hold for its next sessions too.
    host.slots.register({
      slot: "session.permission.notes",
      id: "schedule.future-approval",
      order: 60,
      render: ({ sessionId, sourceSessionId, policyLevel, addPolicyEffect }) =>
        typeof sessionId === "string" && !sourceSessionId
        && (policyLevel === "routine" || policyLevel === "all") && typeof addPolicyEffect === "function"
          ? createElement(AgentFutureApproval, {
            key: sessionId,
            host,
            sessionId,
            level: policyLevel,
            addPolicyEffect: addPolicyEffect as (effect: PolicyEffect) => () => void,
          })
          : null,
    }),
    host.slots.register({
      slot: "sidebar.session.actions",
      id: "schedule.make-agent",
      order: 40,
      render: ({ sessionId, closeMenu }) => typeof sessionId === "string"
        ? createElement(MakeAgentAction, {
          key: sessionId,
          host,
          sessionId,
          closeMenu: typeof closeMenu === "function" ? closeMenu as () => void : undefined,
        })
        : null,
    }),
    ...(host.markdown ? [host.markdown.registerFence({ languages: [REVIEW_BLOCK], component: (props) => createElement(AgentChangesBlock, { ...props, host }) })] : []),
    // An agent's own sessions are read from its page, not the session list.
    ...(host.sessions.claimListing ? [AGENT_SESSION_PURPOSE, AGENT_MATTER_PURPOSE, AGENT_REVIEW_PURPOSE].map((purpose) => host.sessions.claimListing!(purpose)) : []),
    // ...and their work still shows on the project's icon, in agents' terms.
    ...(host.sessions.contributeProjectStatus ? [host.sessions.contributeProjectStatus(agentProjectStatusSource)] : []),
    bindAgentsHost(host),
    ...(host.sessions.registerNoticeOpener ? [host.sessions.registerNoticeOpener({ open: (notice) => openAgentNotice(host, notice) })] : []),
    // One pressed while Polyth was closed waits for this.
    onPackageIntent("agents", (intent) => { openAgentIntent(host, intent); }),
  ];
  return () => off.toReversed().forEach((dispose) => dispose());
});
