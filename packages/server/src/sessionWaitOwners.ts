// Host side of `SERVER_SESSION_WAIT_OWNERS`: finds who armed a wait a chat
// shows when a person cancels it there (`SessionService.cancelWait`).
import type { ServerSessionWaitOwners, ServerSessionWaitRef } from "@polyth/plugins";

type Release = (wait: ServerSessionWaitRef) => Promise<boolean>;

export function createSessionWaitOwners(): ServerSessionWaitOwners & { release: Release } {
  const owners = new Set<Release>();
  return {
    register(release) {
      owners.add(release);
      return { dispose: () => { owners.delete(release); } };
    },
    /** False when nobody holds it: it has just ended, or its package is off. */
    async release(wait) {
      for (const owner of owners) if (await owner(wait)) return true;
      return false;
    },
  };
}
