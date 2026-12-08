// Message text handed to another surface. Shared by user-message and answer
// quick actions so both roles start a session the same way.
import type { SessionSeed } from "@polyth/contracts";
import { focusComposer, startNewSession } from "../store.ts";

/** Open a new chat in `projectId` that starts from a message: the message
 *  stands at the top of the chat as a folded preview, the composer is empty
 *  and focused, and the first prompt carries the message to the agent. */
export function startSessionFromMessage(
  projectId: string | null | undefined,
  message: SessionSeed,
): boolean {
  if (!projectId || !message.text.trim()) return false;
  startNewSession(projectId, { draft: "", seedMessage: { role: message.role, text: message.text } });
  focusComposer();
  return true;
}
