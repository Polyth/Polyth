// Why an agent does not wake, or could not work, in its own words and with the
// one thing to do about it: the same in the conversation and among the cards
// of what waits for the person.
import { useState } from "react";
import type { StandingAnswer } from "@polyth/standing-chat/widgets";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { pauseAgent, runAgent } from "./agentActions.ts";
import type { AttentionItem } from "./agentFailure.ts";
import { backupOf } from "./agentModel.ts";
import { useAgentPage } from "./agentPage.tsx";
import { pinnedHarnessOf } from "./agentSignIn.tsx";

type NoticeItem = Exclude<AttentionItem, { kind: "need" }>;

export function useNotice(item: NoticeItem | undefined) {
  const { agent, host, openSession, main } = useAgentPage();
  const [busy, setBusy] = useState(false);
  if (!item) return null;
  const accent = main === item.key;
  let title: string;
  let detail = "";
  let answers: StandingAnswer[] = [];
  const harness = item.kind === "route" ? (item.run.light && !item.run.backup ? agent.beatModel?.harnessId : agent.fallbackModels?.[backupOf(item.run, agent) - 1]?.harnessId) ?? pinnedHarnessOf(agent) : undefined;
  if (item.kind === "stopped") {
    const budget = item.reason === "budget";
    title = budget ? tr("agents.trippedBudget") : tr("agents.attention.stoppedTitleValue", { count: item.count });
    detail = budget ? `${item.detail ?? ""} ${tr("agents.attention.budgetDetail")}`.trim() : tr("agents.attention.stoppedDetail");
    if (!budget) answers = [{ id: "resume", label: tr("agents.resume"), main: accent }];
  } else if (item.kind === "route") {
    title = tr("agents.attention.routeTitle");
    detail = item.detail;
    if (host && harness) answers = [{ id: "harness", label: tr("agents.signIn.settings"), main: accent }];
  } else {
    title = tr("agents.attention.approvalMissed");
    answers = [{ id: "again", label: tr("agents.attention.runAgain"), main: accent }, ...(item.run.sessionId ? [{ id: "open", label: tr("agents.openSession"), skip: true }] : [])];
  }
  return {
    title, detail, answers, busy,
    /** The answer opens another place of the app rather than doing something here. */
    leads: (id: string): boolean => id === "harness" || id === "open",
    /** False when it could not be done: the server's words say why. */
    async act(id: string): Promise<boolean> {
      if (id === "harness") { host?.navigation.openSettingsPage("harnesses", { itemId: harness! }); return true; }
      if (id === "open" && item.kind === "approval") { openSession(item.run.sessionId!); return true; }
      setBusy(true);
      try {
        return await (id === "resume" ? pauseAgent(agent, false) : runAgent(agent));
      } finally {
        setBusy(false);
      }
    },
  };
}
