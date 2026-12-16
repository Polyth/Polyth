import { useCallback, useEffect, useState } from "react";
import { formatDate, tr } from "../../../apps/web/src/i18n/index.ts";
import { Button } from "../../../apps/web/src/components/ui/index.ts";
import { estimateKeepAlives, KEEP_WARM_PERIODS, type KeepWarmStatus } from "../src/keepWarm.ts";
import { loadKeepWarm, setKeepWarm, type KeepWarmView } from "./keepWarmClient.ts";

const STATUS_POLL_MS = 15_000;

/** "30 min", "2 h": whole minutes below two hours, hours above. */
export const periodLabel = (minutes: number): string =>
  minutes % 60 === 0 && minutes >= 60
    ? tr("keepWarm.optionHours", { count: minutes / 60 })
    : tr("keepWarm.optionMinutes", { count: minutes });

const stoppedLabel = (status: KeepWarmStatus): string | null => {
  const reason = status.stopped?.reason;
  // A chat finished by its merge simply has nothing left to keep warm.
  if (!reason || reason === "cancelled" || reason === "finished") return null;
  if (reason === "period-ended") return tr("keepWarm.ended");
  if (reason === "miss") return tr("keepWarm.missed");
  if (reason === "no-cache" || reason === "unknown-ttl") return tr("keepWarm.unavailable");
  return tr("keepWarm.failed");
};

/** Keep-warm state of one chat, refreshed while the card is open. */
function useKeepWarm(sessionId: string | null) {
  const [view, setView] = useState<KeepWarmView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async (signal?: AbortSignal) => {
    if (!sessionId) return;
    const next = await loadKeepWarm(sessionId, signal);
    if (!signal?.aborted) setView(next);
  }, [sessionId]);
  useEffect(() => {
    setView(null);
    setError(null);
    const controller = new AbortController();
    void load(controller.signal).catch(() => {});
    return () => controller.abort();
  }, [load]);
  useEffect(() => {
    if (!view?.active) return;
    const timer = setInterval(() => { void load().catch(() => {}); }, STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [view?.active, load]);
  const set = async (minutes: number) => {
    if (!sessionId) return;
    setBusy(true);
    setError(null);
    try {
      setView(await setKeepWarm(sessionId, minutes));
    } catch {
      setError(tr("keepWarm.error"));
      void load().catch(() => {});
    } finally {
      setBusy(false);
    }
  };
  return { view, busy, error, set };
}

/** The Keep-warm row of the composer's context card: the running state with
 *  Stop, or the period choices with their keep-alive estimates. */
export function KeepWarmCard({ sessionId }: { sessionId: string | null }) {
  const keepWarm = useKeepWarm(sessionId);
  const view = keepWarm.view;
  // A chat that never reported cache has nothing to keep warm.
  if (!view?.cache) return null;
  const now = Date.now();
  const canKeepWarm = view.cache.ttlMs !== null;
  const stopped = !view.active ? stoppedLabel(view) : null;
  return (
    <div className="keep-warm" data-active={view.active ? "true" : undefined}>
      <span className="keep-warm-label" title={tr("keepWarm.hint")}>{tr("keepWarm.label")}</span>
      {view.active ? (
        <>
          <span className="keep-warm-state">
            {view.cold
              ? tr("keepWarm.cold")
              : tr(view.origin === "auto" ? "keepWarm.activeAuto" : "keepWarm.active", {
                time: formatDate(view.until ?? now, { hour: "2-digit", minute: "2-digit" }),
                count: view.sent ?? 0,
              })}
          </span>
          <Button type="button" size="sm" variant="ghost" busy={keepWarm.busy} onClick={() => { void keepWarm.set(0); }}>
            {tr("keepWarm.stop")}
          </Button>
        </>
      ) : canKeepWarm ? (
        <div className="keep-warm-periods" role="group" aria-label={tr("keepWarm.label")}>
          {KEEP_WARM_PERIODS.map((minutes) => {
            const estimate = estimateKeepAlives(view.cache!, now + minutes * 60_000, now);
            const label = periodLabel(minutes);
            const hint = estimate === null ? label : `${label} · ${tr("keepWarm.estimate", { count: estimate })}`;
            return (
              <Button
                key={minutes}
                type="button"
                size="sm"
                variant="ghost"
                title={hint}
                aria-label={`${tr("keepWarm.label")} ${hint}`}
                disabled={keepWarm.busy}
                onClick={() => { void keepWarm.set(minutes); }}
              >
                {label}
              </Button>
            );
          })}
        </div>
      ) : (
        <span className="keep-warm-state">{tr("keepWarm.unavailable")}</span>
      )}
      {(keepWarm.error ?? stopped) && <small className="keep-warm-note">{keepWarm.error ?? stopped}</small>}
    </div>
  );
}
