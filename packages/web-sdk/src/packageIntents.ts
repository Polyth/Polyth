// Intents Polyth hands to a package after opening one of its projects from a
// notification button. The host calls `deliverPackageIntent`; the package's
// own page subscribes with `onPackageIntent`. The broker lives on `globalThis`
// so a package bundle holding its own copy of this module still meets the
// host's. An intent goes to one subscriber of the package id it names, once;
// with none yet it waits (at most 60 s, newest 8) for the page to subscribe.

export interface PackageIntent { projectId: string; intent: string }

const INTENT_TTL_MS = 60_000;
const BUFFER_MAX = 8;
const BROKER = Symbol.for("polyth.web-sdk.package-intents");

type Handler = (intent: PackageIntent) => void;
interface Broker {
  handlers: Map<string, Handler[]>;
  waiting: Map<string, Array<{ at: number; intent: PackageIntent }>>;
}

function broker(): Broker {
  const slot = globalThis as unknown as Record<symbol, Broker | undefined>;
  return slot[BROKER] ??= { handlers: new Map(), waiting: new Map() };
}

const fresh = <T extends { at: number }>(list: T[], now: number): T[] => list.filter((item) => now - item.at <= INTENT_TTL_MS);

/** Host side: hands `intent` to package `packageId` only. */
export function deliverPackageIntent(packageId: string, intent: PackageIntent): void {
  if (!packageId || typeof intent?.intent !== "string" || typeof intent.projectId !== "string") return;
  const { handlers, waiting } = broker();
  const subscribers = handlers.get(packageId);
  const to = subscribers?.[subscribers.length - 1];
  if (to) {
    try { to({ projectId: intent.projectId, intent: intent.intent }); } catch (error) { console.error("[polyth] package intent handler failed", error); }
    return;
  }
  const now = Date.now();
  const kept = fresh(waiting.get(packageId) ?? [], now);
  kept.push({ at: now, intent: { projectId: intent.projectId, intent: intent.intent } });
  waiting.set(packageId, kept.slice(-BUFFER_MAX));
}

/** Intents Polyth hands to package `packageId` after opening one of its
 *  projects from a notification button. One still waiting (at most 60 s old)
 *  arrives right after subscribing. Each intent is delivered once, to one
 *  subscriber (the most recent). Returns the unsubscribe function. */
export function onPackageIntent(packageId: string, handler: (intent: PackageIntent) => void): () => void {
  const { handlers, waiting } = broker();
  const list = handlers.get(packageId) ?? [];
  list.push(handler);
  handlers.set(packageId, list);
  const pending = fresh(waiting.get(packageId) ?? [], Date.now());
  waiting.delete(packageId);
  for (const item of pending) {
    try { handler(item.intent); } catch (error) { console.error("[polyth] package intent handler failed", error); }
  }
  return () => {
    const now = handlers.get(packageId);
    if (!now) return;
    const at = now.lastIndexOf(handler);
    if (at >= 0) now.splice(at, 1);
    if (now.length === 0) handlers.delete(packageId);
  };
}
