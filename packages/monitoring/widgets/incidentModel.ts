// What the incident card says, without a DOM: which problems are over their
// limit now, which of them the agent has not been told about, and which of
// the card's states applies.
import { diskPercent, loadRatio, memoryPercent, type IncidentProblem, type MonitoringIncident, type MonitoringPolicy, type MonitoringSnapshot } from "../src/contracts.ts";

/** A problem in the current reading, keyed like `IncidentProblem.key`. */
export interface CurrentProblem {
  key: string;
  kind: IncidentProblem["kind"];
  subject?: string;
  /** Percent, or load per CPU. */
  value?: number;
  /** An address check's short reason: `timeout`, `status 503`. */
  detail?: string;
}

export function currentProblems(snapshot: MonitoringSnapshot, policy: MonitoringPolicy | undefined): CurrentProblem[] {
  const out: CurrentProblem[] = [];
  const { metrics, warnings } = snapshot;
  if (warnings.includes("disk")) {
    const limit = policy?.diskWarningPercent ?? 90;
    const over = (metrics.disks ?? []).filter((disk) => diskPercent(disk) >= limit).sort((a, b) => diskPercent(b) - diskPercent(a));
    for (const disk of over) out.push({ key: `disk:${disk.mount}`, kind: "disk", subject: disk.mount, value: diskPercent(disk) });
    if (!over.length) out.push({ key: "disk", kind: "disk" });
  }
  if (warnings.includes("load")) out.push({ key: "load", kind: "load", value: loadRatio(metrics) });
  if (warnings.includes("memory")) out.push({ key: "memory", kind: "memory", value: memoryPercent(metrics) });
  if (warnings.includes("service")) {
    for (const service of snapshot.services.filter((item) => item.state !== "active")) out.push({ key: `service:${service.unit}`, kind: "service", subject: service.unit });
  }
  if (warnings.includes("endpoint")) {
    const names = new Map((policy?.endpoints ?? []).map((check) => [check.id, check.name]));
    for (const result of (snapshot.endpoints ?? []).filter((item) => item.state !== "up")) {
      out.push({ key: `endpoint:${result.id}`, kind: "endpoint", subject: names.get(result.id) ?? result.name ?? result.id, ...(result.reason ? { detail: result.reason } : {}) });
    }
  }
  return out;
}

/** Problems over their limit now that the incident's agent was never sent. */
export const newsOf = (incident: MonitoringIncident | null, current: readonly CurrentProblem[]): CurrentProblem[] => {
  const told = incident?.agent?.told.keys;
  return told ? current.filter((problem) => !told.includes(problem.key)) : [];
};

export type CardState =
  /** No chat yet: the person may ask for one. */
  | "none"
  /** The agent is working. */
  | "running"
  /** The chat needs the person: a question or a permission. */
  | "waiting"
  /** The agent answered and nothing new came up since. */
  | "replied"
  /** The agent answered, but something it was never told is over its limit now. */
  | "news";

export function cardStateOf(incident: MonitoringIncident | null, news: readonly CurrentProblem[]): CardState {
  const agent = incident?.agent;
  if (!agent) return "none";
  if (agent.status === "running") return "running";
  if (agent.status === "waiting") return "waiting";
  return news.length ? "news" : "replied";
}

/** The earliest start among the incident's problems still open. */
export const openSince = (incident: MonitoringIncident | null): number | undefined => {
  const open = (incident?.problems ?? []).filter((problem) => problem.clearedAt === undefined);
  return open.length ? Math.min(...open.map((problem) => problem.since)) : undefined;
};

/** Calendar distance of `at` from `now`, in the reader's own time zone. */
export function dayOf(at: number, now: number): "today" | "yesterday" | "earlier" {
  const start = (value: number) => { const date = new Date(value); date.setHours(0, 0, 0, 0); return date.getTime(); };
  const days = Math.round((start(now) - start(at)) / 86_400_000);
  return days <= 0 ? "today" : days === 1 ? "yesterday" : "earlier";
}
