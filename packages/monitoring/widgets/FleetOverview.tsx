// Every server of the project on one screen: a row each, the ones that need a look first.
import type { WebPackageHost } from "@polyth/web-sdk";
import type { MetricHistory, MonitoringSnapshot } from "../src/contracts.ts";
import { agoText, fixed, uptimeText, whole } from "./format.ts";
import { chartOf, fill, type Machine, type VitalKind } from "./model.ts";
import type { Words } from "./strings.ts";
import type { MachineReading } from "./useFleet.ts";
import { fleetOf, sortFleet, type FleetRow } from "./widgetModel.ts";
import type { OverviewPrefs } from "./overviewPrefs.ts";

const HOUR_MS = 3_600_000;

const metricLabel = (kind: VitalKind, t: Words) => kind === "load" ? t("Load", "Навантаження") : kind === "memory" ? t("Memory", "Пам’ять") : t("Disk", "Диск");
const metricValue = (kind: VitalKind, value: number, locale: string) => kind === "load" ? `${fixed(value, locale)}×` : `${whole(value, locale)}%`;

/** What is wrong, in a few words: "Disk 93% · A service is down". */
function problemsOf(snapshot: MonitoringSnapshot, row: FleetRow, locale: string, t: Words): string {
  const bar = (kind: VitalKind) => row.bars?.find((item) => item.kind === kind);
  return snapshot.warnings.map((warning) => {
    const value = warning === "load" || warning === "memory" || warning === "disk" ? bar(warning) : undefined;
    if (value) return `${metricLabel(value.kind, t)} ${metricValue(value.kind, value.value, locale)}`;
    if (warning === "service") return t("A service is down", "Служба не працює");
    if (warning === "endpoint") return t("An address is not answering", "Адреса не відповідає");
    return metricLabel(warning as VitalKind, t);
  }).join(" · ");
}

function Sparkline({ history, over, now }: { history: MetricHistory | undefined; over: boolean; now: number }) {
  const W = 96; const H = 24;
  const model = chartOf(history?.points ?? [], "load", 1, history?.stepMs ?? 60_000, HOUR_MS, now);
  const line = model.segments.filter((segment) => segment.length > 1)
    .map((segment) => segment.map(([x, y], i) => `${i ? "L" : "M"}${(x * W).toFixed(1)},${(2 + y * (H - 4)).toFixed(1)}`).join("")).join("");
  return <svg className="pkg-monitoring-spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true" {...(over ? { "data-over": "" } : {})}>
    <line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} vectorEffect="non-scaling-stroke" />
    {line && <path d={line} vectorEffect="non-scaling-stroke" />}
  </svg>;
}

export function FleetOverview({ host, machines, readings, history, prefs, canEdit, live, onOpen, onAdd, onHide, locale, t }: {
  host: WebPackageHost; machines: readonly Machine[]; readings: ReadonlyMap<string, MachineReading<MonitoringSnapshot>>;
  history: ReadonlyMap<string, MachineReading<MetricHistory>>; prefs: OverviewPrefs; canEdit: boolean; live: boolean;
  onOpen: (machine: Machine) => void; onAdd: () => void; onHide: () => void; locale: string; t: Words;
}) {
  const { Button, Menu } = host.ui.components;
  const now = Date.now();
  const rows = sortFleet(fleetOf(machines, readings), prefs.sort);
  const need = rows.filter((row) => row.tone === "warn").length;
  const lost = rows.filter((row) => row.tone === "lost" && readings.has(row.machine.id)).length;
  const waiting = rows.length > 0 && readings.size === 0;
  const summary = waiting ? t("Reading every server…", "Опитую всі сервери…")
    : [need > 0 && fill(t("{count} need a look", "{count} потребують уваги"), { count: need }),
      lost > 0 && fill(t("{count} not responding", "{count} не відповідають"), { count: lost })].filter(Boolean).join(" · ") || t("All good", "Усе добре");
  const tone = waiting ? undefined : need ? "warn" : lost ? "bad" : "ok";
  const columns = [metricLabel("load", t), metricLabel("memory", t), metricLabel("disk", t)];
  return <div className="pkg-monitoring-fleet" {...(prefs.sparkline ? { "data-spark": "" } : {})}>
    <div className="pkg-monitoring-fleet-head">
      <h2>{t("Servers", "Сервери")}<span>{rows.length}</span></h2>
      {live && <span className="pkg-monitoring-live"><i className="pkg-monitoring-dot" data-tone="ok" />{t("Live", "Наживо")}</span>}
      {canEdit && <div className="pkg-monitoring-fleet-actions">
        <Button size="sm" variant="ghost" onClick={onAdd}>{t("Add a server", "Додати сервер")}</Button>
        <Menu label={t("More", "Ще")} entries={[{ id: "hide", label: t("Hide Monitoring in this project", "Сховати Моніторинг у цьому проєкті"), onSelect: onHide }]}>
          {(trigger) => <button type="button" className="pkg-monitoring-icon" aria-label={t("More", "Ще")} {...trigger}>{host.ui.icons.more?.()}</button>}
        </Menu>
      </div>}
    </div>
    {prefs.summary && <p className="pkg-monitoring-fleet-summary" role="status">
      {tone && <i className="pkg-monitoring-dot" data-tone={tone} />}{summary}
    </p>}
    <div className="pkg-monitoring-fleet-cols" aria-hidden="true">
      <span>{t("Server", "Сервер")}</span>
      {columns.map((label) => <span key={label}>{label}</span>)}
      {prefs.sparkline && <span>{t("Last hour", "Остання година")}</span>}
    </div>
    <ul className="pkg-monitoring-fleet-list" aria-label={t("Servers", "Сервери")}>
      {rows.map((row) => {
        const reading = readings.get(row.machine.id);
        const snapshot = reading?.value;
        const where = row.machine.kind === "ssh" ? "SSH" : t("This machine", "Цей комп’ютер");
        const detail = row.tone === "lost"
          ? !reading ? t("Reading…", "Читаю…")
            : row.sampledAt ? fill(t("Not responding · last seen {ago}", "Не відповідає · востаннє {ago}"), { ago: agoText(row.sampledAt, now, locale) })
              : t("Not responding", "Не відповідає")
          : row.tone === "warn" && snapshot ? problemsOf(snapshot, row, locale, t)
            : snapshot ? `${where} · ${fill(t("up {time}", "працює {time}"), { time: uptimeText(snapshot.metrics.uptimeSeconds, locale) })}` : where;
        const name = snapshot?.metrics.hostname && row.machine.kind === "local" ? snapshot.metrics.hostname : row.machine.name;
        const dot = row.tone === "lost" ? (reading ? "bad" : undefined) : row.tone;
        return <li key={row.machine.id}>
          <button type="button" className="pkg-monitoring-fleet-row" data-tone={row.tone} onClick={() => onOpen(row.machine)}
            aria-label={`${name}: ${row.tone === "ok" ? t("All good", "Усе добре") : detail}`}>
            <span className="pkg-monitoring-fleet-name">
              <i className="pkg-monitoring-dot" {...(dot ? { "data-tone": dot } : {})} />
              <span><strong>{name}</strong><small {...(row.tone === "warn" ? { "data-warn": "" } : {})}>{detail}</small></span>
            </span>
            {(["load", "memory", "disk"] as const).map((kind) => {
              const bar = row.bars?.find((item) => item.kind === kind);
              return <span key={kind} className="pkg-monitoring-fleet-metric" {...(bar?.over ? { "data-over": "" } : {})}>
                <small>{metricLabel(kind, t)}</small>
                <b>{bar ? metricValue(kind, bar.value, locale) : "—"}</b>
                <span className="pkg-monitoring-fleet-bar"><i style={{ inlineSize: `${bar?.fill ?? 0}%` }} /></span>
              </span>;
            })}
            {prefs.sparkline && <Sparkline history={history.get(row.machine.id)?.value} now={now}
              over={!!row.bars?.find((item) => item.kind === "load")?.over} />}
            <span className="pkg-monitoring-chevron" aria-hidden="true">{host.ui.icons.chevronRight?.()}</span>
          </button>
        </li>;
      })}
    </ul>
    <p className="pkg-monitoring-note">{t("Load is per CPU core: 1× means every core is busy.", "Навантаження — на одне ядро CPU: 1× означає, що всі ядра зайняті.")}</p>
  </div>;
}
