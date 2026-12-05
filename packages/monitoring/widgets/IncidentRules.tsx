import type { WebPackageHost } from "@polyth/web-sdk";
import type { IncidentRules } from "../src/contracts.ts";
import type { Words } from "./strings.ts";
import { Row, Section, Toggle } from "../../../apps/web/src/components/settings/parts.tsx";

export interface IncidentRulesProps {
  host: WebPackageHost;
  rules: IncidentRules;
  metricsAllowed: boolean;
  locked: boolean;
  onChange: (patch: Partial<IncidentRules>) => void;
  t: Words;
}

/** "When something is wrong": whether an agent starts by itself when an incident opens. */
export function IncidentRulesSection({ rules, metricsAllowed, locked, onChange, t }: IncidentRulesProps) {
  return <Section title={t("When something is wrong", "Коли щось не так")} itemId="monitoring.incidents">
    <Row label={t("Start an agent", "Запускати агента")} disabled={locked || !metricsAllowed}
      hint={metricsAllowed ? t("It checks the machine and reports what it found. If another problem appears during the incident, its chat gets a mark and you decide whether to send it.", "Він перевіряє машину й пише, що знайшов. Якщо під час інциденту з’явиться ще проблема, на чаті буде позначка, а надсилати її агенту чи ні — вирішуєте ви.")
        : t("Allow agents to read host metrics first.", "Спершу дозвольте агентам читати показники хоста.")}>
      <Toggle label={t("Start an agent", "Запускати агента")} on={rules.agent && metricsAllowed} disabled={locked || !metricsAllowed} onChange={(on) => onChange({ agent: on })} />
    </Row>
  </Section>;
}
