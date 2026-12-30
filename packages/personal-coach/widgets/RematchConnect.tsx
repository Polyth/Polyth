import { useCallback, useEffect, useState } from "react";
import type { CoachApi, CoachRematchDto } from "./api.ts";
import type { CoachUi } from "./parts.tsx";
import { qrModules } from "./qr.ts";
import { currentLocale, t } from "./strings.ts";

const LOOK_MS = 3_000;

function QrCode({ text }: { text: string }) {
  const rows = qrModules(text);
  if (!rows) return null;
  const size = rows.length + 8; // four light modules around it, as the standard asks
  const path = rows.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x + 4} ${y + 4}h1v1h-1z`] : []))).join("");
  return (
    <svg className="coach-rematch-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={t("coach.rematch.qr")} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

/** Settings: the phones with REMATCH that share workouts with this coach. */
export function RematchConnect({ api, ui, friendlyError }: { api: CoachApi; ui: CoachUi; friendlyError(action: string, cause: unknown): string }) {
  const { Button } = ui;
  const [state, setState] = useState<CoachRematchDto | null>(null);
  const [offer, setOffer] = useState<{ link: string; expiresAt: number; known: string[] } | null>(null);
  const [expired, setExpired] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const act = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await work(); } catch (cause) { setError(friendlyError(t("coach.error.rematch"), cause)); } finally { setBusy(false); }
  }, [friendlyError]);

  useEffect(() => { void act(async () => setState(await api.rematch())); }, [api, act]);

  // While a code is shown, look for the phone that used it.
  useEffect(() => {
    if (!offer) return undefined;
    const timer = setInterval(() => {
      if (Date.now() >= offer.expiresAt) { setOffer(null); setExpired(true); return; }
      void api.rematch().then((next) => {
        setState(next);
        if (next.devices.some(({ id }) => !offer.known.includes(id))) setOffer(null);
      }).catch(() => undefined); // the next look tries again
    }, LOOK_MS);
    return () => clearInterval(timer);
  }, [api, offer]);

  const connect = () => act(async () => {
    setExpired(false);
    setCopied(false);
    const known = (await api.rematch()).devices.map(({ id }) => id);
    setOffer({ ...await api.rematchCode(), known });
  });
  const when = (at: number) => new Date(at).toLocaleString(currentLocale(), { dateStyle: "medium", timeStyle: "short" });

  return (
    <div className="coach-rematch" data-settings-item="personal-coach-rematch">
      <div className="coach-rematch-row">
        <div className="set-row-text">
          <div className="set-row-label">{t("coach.rematch.title")}</div>
          <div className="set-row-hint">{t("coach.rematch.hint")}</div>
        </div>
        <Button variant="ghost" busy={busy} onClick={() => void (offer ? setOffer(null) : connect())}>{offer ? t("coach.rematch.close") : t("coach.rematch.connect")}</Button>
      </div>
      {error && <div className="form-error" role="alert">{error}</div>}
      {expired && <p className="set-row-hint" role="status">{t("coach.rematch.expired")}</p>}
      {offer && (
        <div className="coach-rematch-offer">
          <QrCode text={offer.link} />
          <div className="coach-rematch-ways">
            <p className="set-row-hint">{t("coach.rematch.scan")}</p>
            <code>{offer.link}</code>
            <div className="coach-rematch-actions">
              <Button variant="ghost" onClick={() => void act(async () => { await navigator.clipboard.writeText(offer.link); setCopied(true); })}>{copied ? t("coach.rematch.copied") : t("coach.rematch.copy")}</Button>
              <a href={offer.link}>{t("coach.rematch.open")}</a>
            </div>
          </div>
        </div>
      )}
      {state?.devices.map((device) => (
        <div className="coach-rematch-row" key={device.id}>
          <div className="set-row-text">
            <div>{device.name}</div>
            <div className="set-row-hint">{t("coach.rematch.seen", { when: when(device.lastSeenAt) })}</div>
          </div>
          <Button variant="ghost" disabled={busy} onClick={() => void act(async () => {
            const { devices } = await api.rematchDisconnect(device.id);
            setState((current) => (current ? { ...current, devices } : current));
          })}>{t("coach.rematch.disconnect")}</Button>
        </div>
      ))}
      {!!state?.devices.length && <p className="set-row-hint">{t("coach.rematch.kept")}</p>}
    </div>
  );
}
