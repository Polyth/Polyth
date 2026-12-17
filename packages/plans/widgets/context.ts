// What every Plans view needs, built once per render of the panel.
import { createContext, useContext } from "react";
import type { WebIconComponent, WebIconName, WebPackageHost } from "@polyth/web-sdk";
import { applyOps, type ItemLocation, type Plan, type PlanItem, type PlanOp } from "../src/model.ts";
import { applyPlanOps, setPendingLink } from "./client.ts";
import type { PlansT } from "./strings.ts";

export interface PanelContext {
  host: WebPackageHost;
  t: PlansT;
  projectId: string;
  sessionId: string | null;
  plan: Plan;
  readOnly: boolean;
  /** Apply ops optimistically, then store them. Resolves to the new item ids. */
  apply(ops: PlanOp[]): Promise<string[]>;
  startChat(location: ItemLocation): void;
  copy(text: string): void;
  icon(name: WebIconName): WebIconComponent;
}

export const PanelCtx = createContext<PanelContext | null>(null);

export function usePanel(): PanelContext {
  const value = useContext(PanelCtx);
  if (!value) throw new Error("Plans view outside its panel");
  return value;
}

const NO_ICON: WebIconComponent = () => null;

export function iconFor(host: WebPackageHost): (name: WebIconName) => WebIconComponent {
  return (name) => host.ui.iconSet?.[name] ?? NO_ICON;
}

export function showError(host: WebPackageHost, action: string, cause: unknown): void {
  const message = host.errors.friendly(action, cause);
  if (host.errors.show) host.errors.show(message);
  else console.error("[plans]", message);
}

export function makeApply(host: WebPackageHost, projectId: string, plan: Plan, t: PlansT): PanelContext["apply"] {
  return async (ops) => {
    let optimistic: Plan | undefined;
    try {
      optimistic = applyOps(plan, ops, { actor: "user", now: Date.now() }).plan;
    } catch (cause) {
      showError(host, t("title"), cause);
      return [];
    }
    try {
      const result = await applyPlanOps(projectId, plan, ops, optimistic);
      return result.added;
    } catch (cause) {
      showError(host, t("title"), cause);
      return [];
    }
  };
}

/** The first message of a chat started from a step: the step, its note, data
 *  and files, and where it sits in the plan. The person edits it before Send. */
export function chatDraft(plan: Plan, location: ItemLocation, t: PlansT): string {
  const { item, path } = location;
  const lines = [item.text];
  if (item.note) lines.push("", item.note);
  if (item.fields?.length) lines.push("", ...item.fields.map((field) => `- ${field.name}: ${field.value}`));
  if (item.files?.length) lines.push("", t("draftFiles"), ...item.files.map((file) => `- ${file.path}`));
  const where = [t("draftPlan", { plan: plan.title })];
  const stage = path[path.length - 1];
  if (stage) where.push(t("draftStage", { stage: stage.text }));
  lines.push("", `(${where.join(", ")})`);
  return `${lines.join("\n")}\n`;
}

export function makeStartChat(host: WebPackageHost, projectId: string, plan: Plan, t: PlansT): PanelContext["startChat"] {
  return (location) => {
    setPendingLink({ projectId, planId: plan.id, itemId: location.item.id, at: Date.now() });
    host.conversation.startNewSession(projectId, { title: location.item.text.slice(0, 120), draft: chatDraft(plan, location, t) });
  };
}

export const hasLiveChildren = (item: PlanItem): boolean => item.children.some((child) => !child.removed);
