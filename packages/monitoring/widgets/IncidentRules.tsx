import type { WebPackageHost } from "@polyth/web-sdk";
import type { IncidentRules, MonitoringAgentState } from "../src/contracts.ts";
import type { Words } from "./strings.ts";
import { Row, Section, Toggle } from "../../../apps/web/src/components/settings/parts.tsx";

export interface IncidentRulesProps {
  host: WebPackageHost;
  /** The Space's Monitoring agent; absent until read. */
  agent?: MonitoringAgentState | undefined;
  rules: IncidentRules;
  metricsAllowed: boolean;
  locked: boolean;
  onChange: (patch: Partial<IncidentRules>) => void;
  t: Words;
}

/** "When something is wrong": whether an agent starts by itself when an incident opens. */
export function IncidentRulesSection({ agent, rules, metricsAllowed, locked, onChange, t }: IncidentRulesProps) {
  // Without the Agents package, or after the agent was removed, an incident opens a chat in the machine's project.
  const chat = agent?.state === "unavailable" || agent?.state === "removed";
  const label = chat ? t("Open a chat for each incident", "Відкривати чат для кожного інциденту") : t("Hand incidents to the Monitoring agent", "Передавати інциденти агенту моніторингу");
  return <Section title={t("When something is wrong", "Коли щось не так")} itemId="monitoring.incidents">
    <Row label={label} disabled={locked || !metricsAllowed}
      hint={metricsAllowed ? chat ? t("Each incident opens a chat titled “Monitoring · …” in this project.", "Кожен інцидент відкриває чат «Monitoring · …» у цьому проєкті.")
        : t("It looks into the problem and reports what it found.", "Він розбирається з проблемою й повідомляє, що знайшов.")
        : t("Allow agents to read host metrics first.", "Спершу дозвольте агентам читати показники хоста.")}>
      <Toggle label={label} on={rules.agent && metricsAllowed} disabled={locked || !metricsAllowed} onChange={(on) => onChange({ agent: on })} />
    </Row>
  </Section>;
}
