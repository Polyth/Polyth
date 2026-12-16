import type { ReactNode } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { IncidentProblem, MonitoringIncident } from "../src/contracts.ts";
import { clockText, whole } from "./format.ts";
import { cardStateOf, dayOf, newsOf, type CurrentProblem } from "./incidentModel.ts";
import { fill } from "./model.ts";
import type { Words } from "./strings.ts";

export const SparkleGlyph = () => <svg className="ui-icon ui-icon--sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
  <path d="M12 3l1.9 5.1a2 2 0 0 0 1.2 1.2L20 11l-4.9 1.7a2 2 0 0 0-1.2 1.2L12 19l-1.9-5.1a2 2 0 0 0-1.2-1.2L4 11l4.9-1.7a2 2 0 0 0 1.2-1.2z" />
</svg>;

/** "06:34", "yesterday at 06:34" or "3 Dec, 06:34": a time never reads as later today. */
export function whenText(at: number, now: number, locale: string, t: Words): string {
  const day = dayOf(at, now);
  if (day === "today") return clockText(at, locale);
  if (day === "yesterday") return fill(t("yesterday at {time}", "учора о {time}"), { time: clockText(at, locale) });
  try { return new Date(at).toLocaleString(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); }
  catch { return new Date(at).toISOString().slice(0, 16).replace("T", " "); }
}

const problemName = (problem: Pick<IncidentProblem, "kind" | "subject">, t: Words): string =>
  problem.kind === "disk" ? (problem.subject ? fill(t("disk {mount}", "диск {mount}"), { mount: problem.subject }) : t("the disk", "диск"))
    : problem.kind === "load" ? t("load", "навантаження")
      : problem.kind === "memory" ? t("memory", "пам’ять")
        : problem.kind === "endpoint" ? fill(t("address {name}", "адреса {name}"), { name: problem.subject ?? "" })
          : fill(t("service {unit}", "служба {unit}"), { unit: problem.subject ?? "" });

/** What the agent was asked about: "load", "disk /tmp and load". */
const topicsOf = (keys: readonly string[], t: Words, locale: string): string => {
  const names = keys.map((key) => {
    const [kind, ...rest] = key.split(":");
    return problemName({ kind: kind as IncidentProblem["kind"], ...(rest.length ? { subject: rest.join(":") } : {}) }, t);
  });
  try { return new Intl.ListFormat(locale, { type: "conjunction" }).format(names); }
  catch { return names.join(", "); }
};

const newsText = (news: readonly CurrentProblem[], locale: string, t: Words): string => news.map((problem) =>
  problem.value !== undefined && problem.kind !== "load" ? `${problemName(problem, t)} — ${whole(problem.value, locale)}%` : problemName(problem, t)).join(", ");

export interface IncidentCardProps {
  host: WebPackageHost;
  incident: MonitoringIncident | null;
  current: readonly CurrentProblem[];
  locale: string;
  t: Words;
  now: number;
  busy: boolean;
  /** Start a chat, or send the chat what it has not been told. */
  onAsk: () => void;
}

/** Who is on the incident, what they last said and the one next step. */
export function IncidentCard({ host, incident, current, locale, t, now, busy, onAsk }: IncidentCardProps) {
  const { Button } = host.ui.components;
  const Spinner = host.ui.components.Spinner;
  const icons = host.ui.iconSet;
  const news = newsOf(incident, current);
  const state = cardStateOf(incident, news);
  const agent = incident?.agent ?? null;
  const open = () => { if (agent?.sessionId) void host.conversation.openSession(agent.sessionId); };
  // The Space's Monitoring agent: its own page, and a chat only once it has started one.
  const agentId = agent?.agentId;
  const openAgent = () => { if (agentId) host.navigation.openPage?.("agents", agentId, agent?.projectId ? { projectId: agent.projectId } : {}); };
  const chatButton = (key: string, variant: "primary" | "ghost"): ReactNode => agent?.sessionId
    ? <Button key={key} variant={variant} onClick={open}>{t("Open the chat", "Відкрити чат")}</Button>
    : agentId ? <Button key={key} variant={variant} onClick={openAgent}>{t("Open agent", "Відкрити агента")}</Button> : null;

  let head: ReactNode; let meta = ""; let body: ReactNode = null; let tone: "wait" | undefined;
  let primary: ReactNode = null; const quiet: ReactNode[] = [];
  if (state === "none") {
    const where = incident?.rules?.projectName;
    head = t("No agent on it", "Агента не запускали");
    meta = incident?.rules?.agent === false ? t("auto-start is off", "автозапуск вимкнено") : "";
    body = incident?.rules?.agentName ? fill(t("{agent} will look into it.", "{agent} розбереться з цим."), { agent: incident.rules.agentName })
      : where ? fill(t("Its chat will open in {project}.", "Чат відкриється в проєкті {project}."), { project: where }) : null;
    primary = <Button variant="primary" busy={busy} iconStart={SparkleGlyph} onClick={onAsk}>{t("Ask an agent to look", "Попросити агента")}</Button>;
  } else if (state === "running") {
    head = <>{Spinner && <Spinner size="sm" />}{t("The agent is checking", "Агент перевіряє")}</>;
    meta = fill(t("sent at {time}", "надіслано о {time}"), { time: clockText(agent!.told.at, locale) });
    body = agent!.told.keys.length ? fill(t("It has: {problems}.", "Отримав: {problems}."), { problems: topicsOf(agent!.told.keys, t, locale) }) : null;
    quiet.push(chatButton("open", "ghost"));
  } else if (state === "waiting") {
    tone = "wait";
    head = t("The agent is waiting for you", "Агент чекає на вас");
    meta = agent!.reply ? whenText(agent!.reply.at, now, locale, t) : "";
    body = agent!.reply?.text ?? null;
    primary = chatButton("open", "primary");
  } else {
    // An incident from before stage 1 does not know what its chat was told.
    head = agent!.told.keys.length ? fill(t("The agent answered about {topics}", "Агент відповів про {topics}"), { topics: topicsOf(agent!.told.keys, t, locale) })
      : t("The agent answered", "Агент відповів");
    meta = agent!.reply ? whenText(agent!.reply.at, now, locale, t) : "";
    body = agent!.reply?.text ?? null;
    if (state === "news") {
      primary = <Button variant="primary" busy={busy} iconStart={icons?.SendIcon} onClick={onAsk}>{t("Send to the agent", "Надіслати агенту")}</Button>;
      quiet.push(chatButton("open", "ghost"));
    } else {
      primary = chatButton("open", "primary");
      quiet.push(<Button key="again" variant="ghost" busy={busy} onClick={onAsk}>{t("Check again", "Перевірити ще раз")}</Button>);
    }
  }

  if (agentId && agent?.sessionId) quiet.push(<Button key="agent" variant="ghost" onClick={openAgent}>{t("Open agent", "Відкрити агента")}</Button>);

  return <div className="pkg-monitoring-incident" data-state={state}>
    <div className="pkg-monitoring-thread" {...(tone ? { "data-tone": tone } : {})}>
      {agent?.agentName && <p className="pkg-monitoring-thread-title">{agent.agentName}</p>}
      <p className="pkg-monitoring-thread-head"><span>{head}</span>{meta && <span className="ui-meta">{meta}</span>}</p>
      {body && <p className="pkg-monitoring-thread-body">{body}</p>}
      {state === "news" && <p className="pkg-monitoring-thread-news"><strong>{t("New since then:", "Нове відтоді:")}</strong> {newsText(news, locale, t)}</p>}
    </div>
    {(primary || quiet.some(Boolean)) && <div className="pkg-monitoring-incident-actions">
      {primary}
      {quiet.some(Boolean) && <div className="pkg-monitoring-incident-quiet">{quiet}</div>}
    </div>}
  </div>;
}
