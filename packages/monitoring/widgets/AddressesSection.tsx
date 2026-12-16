import { useEffect, useRef, useState } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { ENDPOINT_LIMIT, type EndpointCheck, type MonitoringPolicy } from "../src/contracts.ts";
import type { Words } from "./strings.ts";
import { Section, Toggle, type SettingsDocumentBinding } from "../../../apps/web/src/components/settings/parts.tsx";

const ID = /^[a-z0-9-]{1,40}$/;
/** An id for a new check that no other check in the list uses. */
export function newCheckId(checks: readonly EndpointCheck[]): string {
  const taken = new Set(checks.map((check) => check.id));
  for (let n = checks.length + 1; n < checks.length + ENDPOINT_LIMIT + 2; n += 1) { const id = `check-${n}`; if (!taken.has(id)) return id; }
  return `check-${Date.now().toString(36)}`;
}
/** What a person edits; the server-owned `network` never leaves the browser. */
export const withoutNetwork = (check: EndpointCheck): EndpointCheck => { const { network: _network, ...rest } = check; return rest; };
export const sentChecks = (checks: readonly EndpointCheck[] | undefined): EndpointCheck[] => (checks ?? []).map(withoutNetwork);
export const addressesInvalid = (checks: readonly EndpointCheck[] | undefined, t: Words): string | null =>
  (checks ?? []).length > ENDPOINT_LIMIT || (checks ?? []).some((check) => !ID.test(check.id) || !check.name.trim() || !check.target.trim())
    ? t("Each address needs a name and a target; up to 16 addresses.", "Кожна адреса потребує назви й цілі; не більше 16 адрес.") : null;

type Draft = Pick<EndpointCheck, "name" | "target" | "expectText">;
const numberOf = (text: string, min: number, max: number): number | undefined => {
  const value = Number(text.trim());
  return text.trim() === "" || !Number.isFinite(value) ? undefined : Math.min(max, Math.max(min, Math.round(value)));
};

function AddressRow({ host, check, locked, update, remove, hold, release, t }: {
  host: WebPackageHost; check: EndpointCheck; locked: boolean; update: (id: string, patch: Partial<EndpointCheck>, unset?: (keyof EndpointCheck)[]) => void;
  remove: (id: string) => void; hold: () => void; release: () => void; t: Words;
}) {
  const { Button, TextInput, Select } = host.ui.components;
  const [draft, setDraft] = useState<Draft>({ name: check.name, target: check.target, expectText: check.expectText ?? "" });
  useEffect(() => setDraft({ name: check.name, target: check.target, expectText: check.expectText ?? "" }), [check.name, check.target, check.expectText]);
  const typed = useRef<Partial<Draft>>({});
  const latest = useRef({ check, update });
  latest.current = { check, update };
  const flush = () => {
    const pending = typed.current; typed.current = {};
    if (!Object.keys(pending).length) return;
    const { expectText, ...rest } = pending;
    latest.current.update(latest.current.check.id, { ...rest, ...(expectText !== undefined && expectText.trim() ? { expectText: expectText.trim() } : {}) },
      expectText !== undefined && !expectText.trim() ? ["expectText"] : []);
  };
  useEffect(() => () => flush(), []);
  const field = (key: keyof Draft) => ({
    value: draft[key] ?? "", disabled: locked, onFocus: hold,
    onBlur: () => { flush(); release(); },
    onChange: (event: { target: { value: string } }) => { typed.current[key] = event.target.value; setDraft((current) => ({ ...current, [key]: event.target.value })); },
  });
  const [more, setMore] = useState(false);
  const http = check.kind === "http";
  const numeric = (key: "expectStatus" | "slowMs" | "certDays", label: string, min: number, max: number, unit?: string) => <label className="pkg-monitoring-address-field">
    <span>{label}</span>
    <TextInput uiSize="sm" type="number" inputMode="numeric" min={min} max={max} disabled={locked} aria-label={unit ? `${label} (${unit})` : label} defaultValue={check[key] ?? ""} key={`${key}:${check[key] ?? ""}`}
      onFocus={hold} onBlur={(event: { target: { value: string } }) => {
        const next = numberOf(event.target.value, min, max);
        if (next !== check[key]) update(check.id, next === undefined ? {} : { [key]: next }, next === undefined ? [key] : []);
        release();
      }} />
    {unit && <small>{unit}</small>}
  </label>;
  return <div className="pkg-monitoring-address" data-off={check.enabled ? undefined : ""}>
    <div className="pkg-monitoring-address-main">
      <TextInput uiSize="sm" aria-label={t("Name", "Назва")} placeholder={t("Name", "Назва")} {...field("name")} />
      <Select label={t("Type", "Тип")} value={check.kind} disabled={locked} options={[{ value: "http", label: "HTTP" }, { value: "tcp", label: "TCP" }]}
        onChange={(value: string) => update(check.id, { kind: value as EndpointCheck["kind"] }, value === "tcp" ? ["expectStatus", "expectText", "certDays"] : [])} />
      <TextInput uiSize="sm" aria-label={t("Address", "Адреса")} placeholder={http ? "https://example.com/health" : "db.example.com:5432"} spellCheck={false} {...field("target")} />
      <Toggle label={t("Enabled", "Увімкнено")} on={check.enabled} disabled={locked} onChange={(on) => update(check.id, { enabled: on })} />
      <Button size="sm" variant="ghost" disabled={locked} aria-label={t("Remove", "Видалити")} onClick={() => remove(check.id)}>{t("Remove", "Видалити")}</Button>
    </div>
    <Button size="sm" variant="ghost" className="pkg-monitoring-address-more" aria-expanded={more} onClick={() => setMore(!more)}>{t("More", "Більше")}</Button>
    {more && <div className="pkg-monitoring-address-extra">
      {http && numeric("expectStatus", t("Expected status", "Очікуваний статус"), 100, 599)}
      {http && <label className="pkg-monitoring-address-field"><span>{t("Page must contain", "Сторінка має містити")}</span>
        <TextInput uiSize="sm" maxLength={200} aria-label={t("Page must contain", "Сторінка має містити")} {...field("expectText")} /></label>}
      {/* A TCP check is slow when the connection takes longer than this. */}
      {numeric("slowMs", t("Slow above", "Повільно понад"), 100, 60000, t("ms", "мс"))}
      {http && check.target.startsWith("https:") && numeric("certDays", t("Certificate warning", "Попередження про сертифікат"), 0, 365, t("days", "дн."))}
    </div>}
  </div>;
}

/** Address checks run from the Polyth server: sites, APIs and ports on any machine. */
export function AddressesSection({ host, doc, policy, locked, t }: { host: WebPackageHost; doc: SettingsDocumentBinding<MonitoringPolicy>; policy: MonitoringPolicy; locked: boolean; t: Words }) {
  const { Button } = host.ui.components;
  const checks = policy.endpoints ?? [];
  const set = (map: (current: EndpointCheck[]) => EndpointCheck[]) => doc.set((current) => ({ ...current, endpoints: sentChecks(map(current.endpoints ?? [])) }));
  const update = (id: string, patch: Partial<EndpointCheck>, unset: (keyof EndpointCheck)[] = []) => set((list) => list.map((check) => {
    if (check.id !== id) return check;
    const next: Record<string, unknown> = { ...check, ...patch };
    for (const key of unset) delete next[key];
    return next as unknown as EndpointCheck;
  }));
  const add = () => set((list) => list.length >= ENDPOINT_LIMIT ? list : [...list, { id: newCheckId(list), name: "", kind: "http", target: "", enabled: true }]);
  const invalid = addressesInvalid(policy.endpoints, t);
  return <Section title={t("Addresses", "Адреси")} itemId="monitoring.addresses"
    hint={t("Checked from this Polyth server every minute: sites, APIs and ports on any machine. Only the instance owner can check loopback or private addresses.", "Перевіряються з цього сервера Polyth щохвилини: сайти, API та порти на будь-якому комп’ютері. Перевіряти loopback чи приватні адреси може лише власник екземпляра.")}>
    {checks.map((check) => <AddressRow key={check.id} host={host} check={check} locked={locked} update={update}
      remove={(id) => set((list) => list.filter((item) => item.id !== id))} hold={() => doc.hold("endpoints")} release={() => doc.release("endpoints")} t={t} />)}
    {!locked && <div className="pkg-monitoring-address-add"><Button size="sm" disabled={checks.length >= ENDPOINT_LIMIT} onClick={add}>{t("Add address", "Додати адресу")}</Button></div>}
    {invalid && doc.invalid === invalid && <p className="pkg-monitoring-error" role="alert">{invalid}</p>}
  </Section>;
}
