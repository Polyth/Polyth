import { useState, type ReactNode } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { MonitoringAgentState } from "../src/contracts.ts";
import { fill } from "./model.ts";
import type { Words } from "./strings.ts";
import { Row, Section } from "../../../apps/web/src/components/settings/parts.tsx";

export interface AgentSectionProps {
  host: WebPackageHost;
  agent: MonitoringAgentState | undefined;
  /** The machine the page is showing: a new agent is created in its project. */
  projectId: string;
  canCreate: boolean;
  /** Called with the server's answer so the page and the rules section follow it. */
  onChange: (next: MonitoringAgentState) => void;
  post: (projectId: string) => Promise<MonitoringAgentState>;
  t: Words;
}

/** The Space's Monitoring agent: who it is, where it lives and which machines hand it incidents. */
export function AgentSection({ host, agent, projectId, canCreate, onChange, post, t }: AgentSectionProps) {
  const { Button } = host.ui.components;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!agent) return null;
  const create = async () => {
    setBusy(true); setError("");
    try { onChange(await post(projectId)); }
    catch (cause) { setError(host.errors.friendly(t("Could not create the agent", "Не вдалося створити агента"), cause)); }
    finally { setBusy(false); }
  };
  const open = () => { if (agent.agentId) host.navigation.openPage?.("agents", agent.agentId, agent.projectId ? { projectId: agent.projectId } : {}); };
  const createButton = (label: string) => <Button variant="primary" busy={busy} disabled={!canCreate || !projectId} onClick={() => void create()}>{label}</Button>;
  const names = (agent.machines ?? []).map((machine) => machine.name);
  let body: ReactNode;
  if (agent.state === "unavailable") {
    body = <Row label={t("Not available", "Недоступно")} hint={t("The Agents package is off, so each incident opens a chat titled “Monitoring · …” in the machine's project.", "Пакет «Агенти» вимкнено, тож кожен інцидент відкриває чат «Monitoring · …» у проєкті комп’ютера.")}>{null}</Row>;
  } else if (agent.state === "none") {
    body = <Row label={t("No Monitoring agent yet", "Агента моніторингу ще немає")} hint={t("It is created when a machine hands it incidents.", "Його буде створено, щойно комп’ютер почне передавати йому інциденти.")}>
      {createButton(t("Create agent", "Створити агента"))}
    </Row>;
  } else if (agent.state === "removed") {
    body = <Row label={t("The Monitoring agent was removed. Incidents open chats instead.", "Агента моніторингу видалено. Натомість інциденти відкривають чати.")}>
      {createButton(t("Create again", "Створити знову"))}
    </Row>;
  } else {
    const lives = agent.projectName ? fill(t("Lives in {project}.", "Живе в проєкті {project}."), { project: agent.projectName }) : "";
    const gets = names.length ? fill(t("Gets incidents from {machines}.", "Отримує інциденти від: {machines}."), { machines: names.join(", ") }) : t("No machine hands it incidents yet.", "Жоден комп’ютер ще не передає йому інциденти.");
    body = <Row label={agent.name ?? t("Monitoring agent", "Агент моніторингу")}
      hint={<>{lives} {gets}<br />{t("Its model, approvals and notifications are set on the Agents page.", "Його модель, погодження й сповіщення налаштовуються на сторінці «Агенти».")}
        {agent.state === "paused" && <><br />{t("Paused on the Agents page: incidents are only recorded.", "На паузі на сторінці «Агенти»: інциденти лише записуються.")}</>}</>}>
      <Button onClick={open}>{t("Open agent", "Відкрити агента")}</Button>
    </Row>;
  }
  return <Section title={t("Monitoring agent", "Агент моніторингу")}>
    {body}
    {error && <p className="pkg-monitoring-error" role="alert">{error}</p>}
  </Section>;
}
