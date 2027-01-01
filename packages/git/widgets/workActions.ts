// What can be done with an isolated chat's work from a page that asks for it
// (`session.work.actions`: an agent's "Needs you"): look at the changes and
// integrate them, in the words and order of the chat's own isolation card.
import type { IsolationStatusDto, SessionProjection } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import type { SessionWorkAction, SessionWorkActionsSlotMeta } from "@polyth/web-sdk";
import { openSession } from "../../../apps/web/src/init.ts";
import { getState, openChanges, workspacePresentationKey } from "../../../apps/web/src/store.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { CombineIcon } from "../../../apps/web/src/components/ui/index.ts";
import { reportGitError } from "./gitRefusal.ts";
import { integrateIsolation, isIsolated, isolationMenuChoice } from "./IsolationMenuAction.tsx";
import { handoffReviewScope } from "./reviewScopeHandoff.ts";

const rowOf = (sessionId: string): SessionProjection | undefined => getState().sessions.find(({ id }) => id === sessionId);

/** The chat with its own changes open; Back leads to the page that asked. */
async function reviewWork(sessionId: string): Promise<void> {
  try {
    await openSession(sessionId, { back: true });
  } catch (cause) {
    reportGitError(tr("common.error"), cause);
    return;
  }
  const row = rowOf(sessionId);
  // They went somewhere else while it opened: nothing is laid over that.
  if (!row || getState().activeSessionId !== sessionId) return;
  handoffReviewScope(workspacePresentationKey("git-review-handoff", row.projectId, sessionId), "branch");
  openChanges();
}

/** Only what a press can finish. A conflict, delegated work or a destination
 *  that is away has to be explained first, and the chat's own card does that. */
function actionsOf(sessionId: string, status: IsolationStatusDto): readonly SessionWorkAction[] {
  const choice = isolationMenuChoice(status, rowOf(sessionId)?.status);
  if (choice?.kind !== "integrate") return [];
  return [
    ...(status.actions?.canReview ? [{ id: "review", label: tr("isolation.reviewChanges"), leads: true, run: () => reviewWork(sessionId) }] : []),
    { id: "integrate", label: tr("isolation.integrateInto", { branch: choice.branch }), icon: CombineIcon, main: true, run: () => integrateIsolation(sessionId, choice.branch) },
  ];
}

export const isolationWorkActions: SessionWorkActionsSlotMeta = {
  read: (sessionId) => {
    const row = rowOf(sessionId);
    // A chat the list knows to be ordinary holds no work of its own.
    if (row && !isIsolated(row)) return [];
    return api.isolationStatus(sessionId).then((status) => actionsOf(sessionId, status));
  },
};
