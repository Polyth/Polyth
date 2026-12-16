// Every web package is bundled on its own, so a module another package
// imports through a workspace export (`@polyth/harness-runtime/relay-ui`) is
// copied into that package's bundle. Module-level state would then split in
// two: one copy registers, the other never sees it. State such a module
// shares across packages lives here instead, once per page, under a key.

/** The page's one state object for `key`, created by `init` on first use. */
export function sharedPageState<T extends object>(key: string, init: () => T): T {
  const slot = Symbol.for(key);
  const store = globalThis as unknown as Record<symbol, T | undefined>;
  return store[slot] ??= init();
}
