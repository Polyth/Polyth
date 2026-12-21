// Follow-ups sent while a new chat is still being created. The chat has no id
// until its create answers (an isolated chat waits for its worktree first), so
// there is nothing to send to yet: Send takes the words at once, the timeline
// shows them under the first prompt (an echo the start adopts, store.ts
// `adoptSpawnFollowUp`), and the start that made the chat sends them, in
// order, the moment it has the id. Held here, not in a Composer instance: a
// start swaps composers (hero, transcript without an id, transcript with it).

export interface SpawnFollowUp {
  text: string;
  /** Its echo in `state.pendingSends`. */
  echoId: string;
}

/** By the start's `SessionSpawn.requestId`. */
const held = new Map<number, SpawnFollowUp[]>();

export function holdSpawnFollowUp(requestId: number, followUp: SpawnFollowUp): void {
  const list = held.get(requestId);
  if (list) list.push(followUp);
  else held.set(requestId, [followUp]);
}

/** Everything still held for this start; nothing is held after. */
export function dropSpawnFollowUps(requestId: number): SpawnFollowUp[] {
  const list = held.get(requestId) ?? [];
  held.delete(requestId);
  return list;
}

/** Send what is held, oldest first, including follow-ups held while an
 *  earlier one is on its way. A message that does not go stops the run, so
 *  nothing overtakes it: it comes back with every later one. */
export async function deliverSpawnFollowUps(
  requestId: number,
  send: (followUp: SpawnFollowUp) => Promise<boolean>,
): Promise<SpawnFollowUp[]> {
  for (;;) {
    const next = held.get(requestId)?.shift();
    if (!next) {
      held.delete(requestId);
      return [];
    }
    const sent = await send(next).catch(() => false);
    if (!sent) return [next, ...dropSpawnFollowUps(requestId)];
  }
}

/** Unsent follow-ups as draft text: after the message they followed (a
 *  create that failed gives its first prompt back too), ahead of whatever was
 *  typed since. */
export function spawnFollowUpDraft(before: string, unsent: readonly SpawnFollowUp[], after = ""): string {
  return [before, ...unsent.map((followUp) => followUp.text), after]
    .filter((part) => part.trim() !== "")
    .join("\n\n");
}
