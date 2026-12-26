// Who hears that an account is being removed, and in which order (Spaces §14.5).
import type { ServerAccountRemovalBus, ServerAccountRemovedEvent } from "@polyth/plugins";

type Listener = (event: ServerAccountRemovedEvent) => void | Promise<void>;

export interface AccountRemoval {
  bus: ServerAccountRemovalBus;
  /** Tell whatever still works in the person's name to stop, erase what is
   *  theirs, then tell the rest. Answers how many things could not go. */
  run(userId: string, erase: () => Promise<{ failed: number }>): Promise<{ failed: number }>;
}

export function createAccountRemoval(): AccountRemoval {
  const first = new Set<Listener>();
  const rest = new Set<Listener>();
  /** One failure keeps nobody else from hearing. */
  const tell = async (listeners: ReadonlySet<Listener>, userId: string): Promise<number> => {
    const results = await Promise.allSettled([...listeners].map(async (listener) => listener({ userId })));
    const failures = results.filter((result) => result.status === "rejected");
    for (const { reason } of failures) console.error("[polyth] package account removal listener failed", reason);
    return failures.length;
  };
  return {
    bus: {
      subscribe(listener, options) {
        const listeners = options?.first ? first : rest;
        listeners.add(listener);
        return { dispose: () => { listeners.delete(listener); } };
      },
    },
    async run(userId, erase) {
      const working = await tell(first, userId);
      const { failed } = await erase();
      return { failed: working + failed + await tell(rest, userId) };
    },
  };
}
