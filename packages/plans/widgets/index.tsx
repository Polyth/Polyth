import "./styles.css";
import { defineWebPackage, type Unregister } from "@polyth/web-sdk";
import { PLANS_PACKAGE_ID, PLANS_START_STEP_ID } from "../src/model.ts";
import { connectPlans, getUi, linkChat, takePendingLink, updateUi } from "./client.ts";
import { PhonePill, PlansLayer } from "./PlansLayer.tsx";
import { plansStrings } from "./strings.ts";

/** The rail mark: a checklist with one round check. */
function PlansIcon({ size = 18, strokeWidth = 1.75 }: { size?: number; strokeWidth?: number; "aria-hidden"?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="6" cy="7" r="2.5" />
      <path d="M4.9 7.1l.8.8 1.5-1.6" />
      <circle cx="6" cy="16.5" r="2.5" />
      <path d="M11.5 7h8.5M11.5 16.5h8.5" />
    </svg>
  );
}

const isPhone = (): boolean => typeof matchMedia === "function" && matchMedia("(max-width: 559px)").matches;

export default defineWebPackage((host) => () => {
  const t = plansStrings(host.ui.locale.get());
  const off: Unregister[] = [
    connectPlans(host),
    // The floating card (desktop) and the sheet (phone) live over the shell.
    host.slots.register({
      slot: "app.layers",
      id: "plans.layer",
      order: 40,
      render: () => <PlansLayer host={host} t={t} />,
    }),
    // Phone: one thin line above the composer while this chat has a plan.
    host.slots.register({
      slot: "session.composer.before",
      id: "plans.pill",
      order: 880,
      meta: { title: t("title") },
      render: (props) => <PhonePill host={host} t={t} sessionId={typeof props.sessionId === "string" ? props.sessionId : null} />,
    }),
    // Rail icon: show or hide the card (desktop), open or close the sheet (phone).
    host.capabilities.register({
      id: PLANS_PACKAGE_ID,
      label: t("railLabel"),
      plainDescription: t("railDescription"),
      keywords: ["plans", "plan", "checklist", "todo", "steps", "launch", "release", "плани", "план", "чеклист", "кроки"],
      icon: PlansIcon,
      kind: "command",
      standardTier: "more",
      standardRank: 16,
      open: () => {
        if (isPhone()) updateUi({ sheet: getUi().sheet === "closed" ? "half" : "closed" });
        else updateUi({ shown: !getUi().shown });
      },
      available: () => true,
    }),
  ];

  // "Start chat" from a step: the new chat's server start step links it to
  // the step, so the chat's agent knows its step and can check it.
  const start = host.composer?.registerSessionStartExtension?.({
    id: PLANS_START_STEP_ID,
    collect: ({ projectId }) => {
      const link = takePendingLink(projectId);
      return link ? { planId: link.planId, itemId: link.itemId } : undefined;
    },
    legacy: async ({ projectId, sessionId }, payload) => {
      if (typeof payload.planId === "string" && typeof payload.itemId === "string") {
        await linkChat(projectId, payload.planId, payload.itemId, sessionId);
      }
    },
  });
  if (start) off.push(start);
  else {
    const hook = host.composer?.registerSessionCreatedHook?.({
      id: PLANS_START_STEP_ID,
      run: async ({ projectId, sessionId }) => {
        const link = takePendingLink(projectId);
        // Linking is a convenience: never block the first message on it.
        if (link) await linkChat(projectId, link.planId, link.itemId, sessionId).catch(() => undefined);
      },
    });
    if (hook) off.push(hook);
  }

  return () => { for (const dispose of off.toReversed()) dispose(); };
});
