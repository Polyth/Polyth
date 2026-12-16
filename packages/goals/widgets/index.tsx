import "./styles.css";
import { createElement, useState } from "react";
import { defineWebPackage, type WidgetRenderContext } from "@polyth/web-sdk";
import { GoalAttachForm, type DraftGoal } from "./GoalStrip.tsx";
import GoalsView from "./GoalsView.tsx";
import { goalIsAttached, useSessionGoal } from "./sessionGoal.ts";
import { Icon, IconButton, TargetIcon } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";

const shortObjective = (objective: string) => objective.length > 80 ? `${objective.slice(0, 77)}…` : objective;

/** The goal button. No goal: open the attach dialog (in a new chat it hands
 *  the objective to the composer, which starts the chat with it). With the
 *  composer's typed draft in a session: attach that text. Attached goal: open
 *  it. */
function GoalAction({ context, openGoal }: { context: WidgetRenderContext; openGoal: () => void }) {
  const [form, setForm] = useState(false);
  const sessionId = typeof context.sessionId === "string" ? context.sessionId : null;
  const goal = useSessionGoal(sessionId);
  const attached = goalIsAttached(goal);
  const saveDraft = !sessionId && typeof context.setDraftGoal === "function"
    ? context.setDraftGoal as (objective: string | null) => void
    : null;
  const draft: DraftGoal | undefined = saveDraft
    ? { objective: typeof context.draftGoal === "string" && context.draftGoal ? context.draftGoal : null, save: saveDraft }
    : undefined;
  const attachTypedDraft = sessionId && typeof context.toggleGoal === "function"
    ? context.toggleGoal as () => void
    : null;
  const typed = typeof context.workflowDraftText === "string" ? context.workflowDraftText.trim() : "";
  const on = attached || draft?.objective != null;
  const label = attached
    ? `${tr("goals.action.openSessionGoal")}: ${shortObjective(goal.objective)}`
    : draft?.objective
      ? `${tr("goals.action.editDraftGoal")}: ${shortObjective(draft.objective)}`
      : tr("goals.action.attachSessionGoal");
  return <>
    <IconButton
      className={`header-action composer-goals${on ? " on" : ""}`}
      icon={TargetIcon}
      size="md"
      variant="ghost"
      label={label}
      disabled={!sessionId && !draft}
      onClick={() => {
        if (attached) openGoal();
        else if (attachTypedDraft) attachTypedDraft();
        else setForm(true);
      }}
    />
    {form && <GoalAttachForm
      sessionId={sessionId}
      {...(draft ? { draft } : {})}
      initialObjective={typed}
      onDone={() => setForm(false)}
    />}
  </>;
}

/** Beside the session title while a goal is attached; opens the goal. */
function GoalHeaderMark({ sessionId, openGoal }: { sessionId: string; openGoal: () => void }) {
  const goal = useSessionGoal(sessionId);
  if (!goalIsAttached(goal)) return null;
  const label = tr("goals.header.attached", { objective: shortObjective(goal.objective) });
  return (
    <button
      type="button"
      className={`goal-header-mark goal-header-mark--${goal.status}`}
      title={label}
      aria-label={label}
      onClick={openGoal}
    >
      <Icon icon={TargetIcon} size="sm" />
    </button>
  );
}

export default defineWebPackage((host) => () => {
  const openGoal = () => { host.navigation.openWorkspacePane("goals"); };
  const renderGoal = (context: WidgetRenderContext) => createElement(GoalAction, { context, openGoal });
  const off = [
    host.surfaces.register({ id: "goals", title: tr("goalsview.sessionGoals"), description: tr("goalsview.attachAnObjectiveAndLetTheAuditor"), capabilityId: "goals", order: 20, component: () => createElement(GoalsView), presentation: { kind: "workspace", defaultRatio: 0.6, minWidth: 380, preferredMaxWidth: 760, keepAlive: false, escape: "close" } }),
    host.capabilities.register({ id: "goals", label: tr("goals.capability.label"), plainDescription: tr("goals.capability.description"), keywords: ["goals", "progress", "status"], standardTier: "primary", standardRank: 3, defaultRails: { wellbeing: "top", finance: "right" }, open: () => host.navigation.openWorkspacePane("goals"), available: () => true }),
    host.slots.register({
      slot: "session.header.status",
      id: "goals.header",
      order: 18,
      render: ({ sessionId }) => typeof sessionId === "string"
        ? createElement(GoalHeaderMark, { key: sessionId, sessionId, openGoal })
        : null,
    }),
    host.widgets.registerPlugin({
      id: "goals",
      name: tr("goals.plugin.name"),
      widgets: [{
        id: "session.goal-action",
        title: tr("goalstrip.goal"),
        description: tr("goals.widget.description"),
        kind: "mini-widget",
        defaultSlot: "session.header.actions",
        supportedSlots: ["session.header.actions"],
        defaultVisible: true,
        order: 30,
        render: renderGoal,
      }, {
        id: "session.goal-composer-action",
        title: tr("goalstrip.goal"),
        description: tr("goals.widget.description"),
        kind: "mini-widget",
        defaultSlot: "composer.leading",
        // Acts on the agent's turn: hidden where the composer writes only to people.
        agentOnly: true,
        supportedSlots: ["composer.leading", "composer.trailing"],
        defaultVisible: true,
        order: 30,
        render: renderGoal,
      }],
    }),
    ...(host.composer
      ? [
          // Composer Add-menu item: open the package-owned attach form.
          host.composer.registerAddMenuItem({
            id: "goals.attach",
            label: () => host.ui.locale.translate("goalsattach.menuLabel"),
            icon: () => host.ui.icons.target?.() ?? null,
            order: 20,
            isAvailable: (context) => context.sessionId !== null,
            activate: (context) => {
              context.openDialog((close) => <GoalAttachForm onDone={close} />);
            },
          }),
        ]
      : []),
  ];
  return () => off.toReversed().forEach((dispose) => dispose());
});
