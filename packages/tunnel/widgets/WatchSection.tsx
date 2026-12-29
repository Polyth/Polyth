import { useEffect, useRef, useState } from "react";
import { createApiTransport } from "@polyth/web-sdk";
import type { TunnelWatchCodeDto, TunnelWatchDto, TunnelWatchesDto } from "../src/watchesDto.ts";
import { ErrorState, Section } from "../../../apps/web/src/components/settings/parts.tsx";
import { Button, Dialog, Spinner } from "../../../apps/web/src/components/ui/index.ts";
import CopyButton from "../../../apps/web/src/components/CopyButton.tsx";
import { confirmAlert } from "../../../apps/web/src/alerts.ts";
import { clock } from "./clock.ts";
import type { Translate } from "./i18n.ts";

const api = createApiTransport({
  fetch: (url, init) => fetch(url, { credentials: "include", ...init }),
});

const errorText = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

/** The person's Apple Watches that reach this server themselves, and the code
 *  that connects one without its iPhone. */
export function WatchSection({ data, onChange, t, locale }: {
  data: TunnelWatchesDto;
  /** Reads `data` again: a watch was removed, or one may have connected. */
  onChange: () => Promise<void>;
  t: Translate;
  locale: string;
}) {
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState("");
  const remove = async (watch: TunnelWatchDto) => {
    if (!await confirmAlert(t("tunnel.watch.removeConfirm"), {
      title: t("tunnel.watch.removeTitle"),
      confirmLabel: t("tunnel.watch.remove"),
    })) return;
    try {
      await api.delete(`/api/tunnel/watches/${watch.id}`);
      setError("");
    } catch (cause) {
      setError(errorText(cause));
    }
    await onChange();
  };
  return (
    <Section
      title={t("tunnel.watch.title")}
      hint={t("tunnel.watch.hint")}
      itemId="tunnel.watch"
      action={<Button size="sm" onClick={() => setConnecting(true)}>{t("tunnel.watch.connect")}</Button>}
    >
      {error && <ErrorState compact error={error} />}
      {data.watches.length > 0 && (
        <ul className="pkg-tunnel-devices">
          {data.watches.map((watch) => (
            <li className="pkg-tunnel-device" key={watch.id}>
              <div className="pkg-tunnel-device-head">
                <div className="pkg-tunnel-device-copy">
                  <strong>{watch.label}</strong>
                  <span>{watchStatus(watch, t, locale)}</span>
                </div>
                {!watch.phone && (
                  <Button size="sm" variant="ghost" onClick={() => void remove(watch)}>{t("tunnel.watch.remove")}</Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {connecting && <WatchCodeDialog data={data} onChange={onChange} onClose={() => setConnecting(false)} t={t} />}
    </Section>
  );
}

function watchStatus(watch: TunnelWatchDto, t: Translate, locale: string): string {
  const day = (at: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(at));
  return [
    watch.phone && t("tunnel.watch.throughPhone", { phone: watch.phone }),
    watch.lastUsedAt
      ? t("tunnel.device.lastSeen", { date: day(watch.lastUsedAt) })
      : t("tunnel.watch.connected", { date: day(watch.createdAt) }),
  ].filter(Boolean).join(" · ");
}

/** Shows the address and a one-time code until a watch connects with it. */
function WatchCodeDialog({ data, onChange, onClose, t }: {
  data: TunnelWatchesDto;
  onChange: () => Promise<void>;
  onClose: () => void;
  t: Translate;
}) {
  const [issued, setIssued] = useState<TunnelWatchCodeDto | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  // The watches there were when the dialog opened: one more is the new one.
  const known = useRef(new Set(data.watches.map((watch) => watch.id)));
  const connected = data.watches.some((watch) => !known.current.has(watch.id));
  const reachable = data.address !== null;

  const issue = async () => {
    setIssued(null);
    setError("");
    try {
      setIssued(await api.post<TunnelWatchCodeDto>("/api/tunnel/watches/code"));
      setNow(Date.now());
    } catch (cause) {
      setError(errorText(cause));
    }
  };
  useEffect(() => { if (reachable) void issue(); }, [reachable]);
  useEffect(() => { if (connected) onClose(); }, [connected]);
  useEffect(() => {
    if (!issued) return;
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    // The page hears of a new watch at once; this covers a dropped socket and
    // a code that ended early.
    const check = setInterval(() => void onChange(), 5_000);
    return () => { clearInterval(tick); clearInterval(check); };
  }, [issued]);

  const close = () => {
    if (issued) void api.delete("/api/tunnel/watches/code").catch(() => undefined);
    onClose();
  };
  const seconds = issued ? Math.max(0, Math.ceil((issued.expiresAt - now) / 1_000)) : 0;
  return (
    <Dialog
      title={t("tunnel.watch.dialogTitle")}
      size="sm"
      className="pkg-tunnel-dialog"
      onClose={close}
      footer={(
        <>
          <Button onClick={close}>{t("tunnel.dialog.cancel")}</Button>
          {reachable && (
            <Button variant={issued && seconds === 0 ? "primary" : "ghost"} disabled={!issued && !error} onClick={() => void issue()}>
              {t("tunnel.dialog.newCode")}
            </Button>
          )}
        </>
      )}
    >
      {!reachable && <p className="pkg-tunnel-watch-copy">{t("tunnel.watch.noAddress")}</p>}
      {error && <ErrorState compact error={error} />}
      {reachable && !error && (
        <div className="pkg-tunnel-pair">
          <p className="pkg-tunnel-watch-copy">{t("tunnel.watch.steps")}</p>
          <p className="pkg-tunnel-watch-address">
            <span title={data.address ?? undefined}>{data.address}</span>
            <CopyButton text={data.address ?? ""} label={t("tunnel.hero.copyAddress")} />
          </p>
          {issued
            ? <strong className={`pkg-tunnel-code${seconds === 0 ? " is-expired" : ""}`}>{`${issued.code.slice(0, 4)} ${issued.code.slice(4)}`}</strong>
            : <span className="pkg-tunnel-code" role="status"><Spinner /></span>}
          <p className="pkg-tunnel-meta">
            {issued && (seconds > 0 ? t("tunnel.watch.expiresIn", { time: clock(seconds) }) : t("tunnel.watch.expired"))}
          </p>
        </div>
      )}
    </Dialog>
  );
}
