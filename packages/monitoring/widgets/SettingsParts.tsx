// Settings → Monitoring: the list of machines, the collapsible rule groups and the overview's look.
import { useState, type ReactNode } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { MonitoringHost } from "../src/contracts.ts";
import type { Words } from "./strings.ts";
import { setOverviewPrefs, useOverviewPrefs } from "./overviewPrefs.ts";
import { Row, Section, Toggle } from "../../../apps/web/src/components/settings/parts.tsx";

const SEARCH_FROM = 9;

/** Every machine whose rules can be set, projects first, then the servers projects watch. */
export function MachineList({ host, hosts, value, onChange, projectNameOf, t }: {
  host: WebPackageHost; hosts: readonly MonitoringHost[]; value: string; onChange: (projectId: string) => void;
  projectNameOf: (projectId: string | undefined) => string; t: Words;
}) {
  const { TextInput } = host.ui.components;
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const shown = needle ? hosts.filter((item) => `${item.name} ${projectNameOf(item.homeProjectId)}`.toLocaleLowerCase().includes(needle)) : hosts;
  const groups = [
    { id: "projects", label: t("Projects", "Проєкти"), items: shown.filter((item) => !item.server) },
    { id: "servers", label: t("Servers", "Сервери"), items: shown.filter((item) => item.server) },
  ].filter((group) => group.items.length > 0);
  const detailOf = (item: MonitoringHost) => [
    item.server ? `SSH · ${projectNameOf(item.homeProjectId)}` : item.kind === "ssh" ? "SSH" : t("This machine", "Цей комп’ютер"),
    ...(item.supported ? [] : [t("unavailable", "недоступно")]),
  ].join(" · ");
  return <nav className="pkg-monitoring-machines" aria-label={t("Machines", "Машини")}>
    {hosts.length >= SEARCH_FROM && <TextInput uiSize="sm" type="search" value={query} placeholder={t("Find a machine", "Знайти машину")}
      aria-label={t("Find a machine", "Знайти машину")} onChange={(event) => setQuery(event.target.value)} />}
    {groups.map((group) => <div key={group.id} className="pkg-monitoring-machines-group" role="group" aria-label={group.label}>
      <span className="pkg-monitoring-machines-label">{group.label}</span>
      {group.items.map((item) => {
        const on = item.projectId === value;
        return <button key={item.projectId} type="button" className="pkg-monitoring-machine" aria-pressed={on} onClick={() => onChange(item.projectId)}
          {...(item.supported ? {} : { "data-off": "" })}>
          <strong>{item.name}</strong>
          <small>{detailOf(item)}</small>
        </button>;
      })}
    </div>)}
    {!groups.length && <p className="pkg-monitoring-note">{t("Nothing matches", "Нічого не знайдено")}</p>}
  </nav>;
}

/** One group of rules: closed, it still says what it is set to. */
export function RuleGroup({ id, itemId, title, summary, open, onToggle, host, children }: {
  id: string; itemId?: string; title: string; summary: ReactNode; open: boolean; onToggle: (id: string, open: boolean) => void; host: WebPackageHost; children: ReactNode;
}) {
  return <details className="pkg-monitoring-group" open={open} onToggle={(event) => onToggle(id, event.currentTarget.open)} {...(itemId ? { "data-settings-item": itemId } : {})}>
    <summary>
      <span className="pkg-monitoring-group-title">{title}</span>
      <span className="pkg-monitoring-group-summary">{summary}</span>
      <span className="pkg-monitoring-chevron" aria-hidden="true">{host.ui.icons.chevronDown?.()}</span>
    </summary>
    <div className="pkg-monitoring-group-body">{children}</div>
  </details>;
}

/** How the all-servers overview looks on this device. */
export function OverviewLookSection({ t }: { t: Words }) {
  const prefs = useOverviewPrefs();
  return <Section title={t("All servers", "Усі сервери")} hint={t("How the Monitoring panel lists a project's servers on this device.", "Як панель Моніторингу показує сервери проєкту на цьому пристрої.")}>
    <Row label={t("Problems first", "Спершу проблеми")} hint={t("Off: sorted by name.", "Вимкнено: за назвою.")}>
      <Toggle label={t("Problems first", "Спершу проблеми")} on={prefs.sort === "problems"} onChange={(on) => setOverviewPrefs({ sort: on ? "problems" : "name" })} />
    </Row>
    <Row label={t("Last hour of load", "Навантаження за останню годину")} hint={t("A small chart next to each server.", "Маленький графік біля кожного сервера.")}>
      <Toggle label={t("Last hour of load", "Навантаження за останню годину")} on={prefs.sparkline} onChange={(on) => setOverviewPrefs({ sparkline: on })} />
    </Row>
    <Row label={t("Summary line", "Рядок підсумку")} hint={t("“All good” or how many servers need a look.", "«Усе добре» або скільки серверів потребують уваги.")}>
      <Toggle label={t("Summary line", "Рядок підсумку")} on={prefs.summary} onChange={(on) => setOverviewPrefs({ summary: on })} />
    </Row>
  </Section>;
}
