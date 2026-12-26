// Who hears that an account was closed (paused, disabled) or is being removed,
// and in which order (Spaces §14.5).
import type { Disposable } from "@polyth/contracts";
import type { ServerAccountAccess, ServerAccountRemovalBus, ServerAccountRemovedEvent } from "@polyth/plugins";
import { canonicalSecurity } from "./runtimeSecurity.ts";
import { personAccountDisabled } from "./sessionSharing.ts";

export interface AccountLifecycle extends Disposable {
  access: ServerAccountAccess;
  removal: ServerAccountRemovalBus;
  /** What works in the person's name stops first, or it would write new chats
   *  while the old ones go; then what is theirs is erased; then the rest hears.
   *  Answers how many things could not go. */
  remove(userId: string, erase: () => Promise<{ failed: number }>): Promise<{ failed: number }>;
}

export function createAccountLifecycle(): AccountLifecycle {
  const closing = new Set<(userId: string) => void | Promise<void>>();
  const removing = new Set<(event: ServerAccountRemovedEvent) => void | Promise<void>>();
  const listen = <T>(listeners: Set<T>, listener: T): Disposable => {
    listeners.add(listener);
    return { dispose: () => { listeners.delete(listener); } };
  };
  /** One failure keeps nobody else from hearing. */
  const tell = async (what: string, listeners: Array<() => void | Promise<void>>): Promise<number> => {
    const results = await Promise.allSettled(listeners.map(async (listener) => listener()));
    const failures = results.filter((result) => result.status === "rejected");
    for (const { reason } of failures) console.error(`[polyth] a package failed on an account that was ${what}`, reason);
    return failures.length;
  };
  const close = (userId: string) => tell("closed", [...closing].map((listener) => () => listener(userId)));
  // The person is signed out by now, so the owner's click does not wait for the rest.
  const stopHearing = canonicalSecurity()?.identity.accounts.onClosed((userId) => { void close(userId); });
  return {
    access: { active: (userId) => !personAccountDisabled(userId), onClosed: (listener) => listen(closing, listener) },
    removal: { subscribe: (listener) => listen(removing, listener) },
    async remove(userId, erase) {
      const working = await close(userId);
      const { failed } = await erase();
      return { failed: working + failed + await tell("removed", [...removing].map((listener) => () => listener({ userId }))) };
    },
    dispose: () => { stopHearing?.(); },
  };
}
