import { useStore } from "../../../apps/web/src/store.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { useSessionCache } from "./cacheUsage.ts";

/** Cache warmth inside the composer's context card: the same countdown and
 *  re-write warning as the Usage session card, from the loaded event tail.
 *  The keep-warm row under it belongs to the keep-warm package. */
export function ContextCacheLine({ sessionId }: { sessionId: string | null }) {
  const session = useStore((state) => state.sessions.find((item) => item.id === sessionId) ?? null);
  const cache = useSessionCache(session, undefined);
  if (!cache) return null;
  const { warmth } = cache;
  return (
    <div className="usage-context-cache" data-tone={warmth.tone}>
      <span>{tr("usage.cacheWarmth")}</span>
      <strong>{warmth.value}</strong>
      <small>{warmth.detail}</small>
    </div>
  );
}
