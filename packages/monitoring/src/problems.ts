// The problems a reading shows, keyed the way an incident record keeps them.
// The browser has its own twin (`widgets/incidentModel.ts`); keep the keys equal.
import { diskPercent, loadRatio, memoryPercent, type IncidentProblem, type MonitoringPolicy, type MonitoringSnapshot } from "./contracts.ts";

/** A problem over its limit now. `value` is percent, or load per CPU. */
export interface ProblemReading {
  key: string;
  kind: IncidentProblem["kind"];
  subject?: string;
  value?: number;
}

export function problemsOf(snapshot: MonitoringSnapshot, policy: Pick<MonitoringPolicy, "diskWarningPercent"> | undefined): ProblemReading[] {
  const out: ProblemReading[] = [];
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
  return out;
}

/** One line per problem for a prompt: `disk /tmp 94%`, `load 3.2 per CPU`. */
export function describeProblem(problem: Pick<ProblemReading, "kind" | "subject" | "value">): string {
  const value = problem.value;
  if (problem.kind === "disk") return `disk ${problem.subject ?? ""}${value === undefined ? "" : ` ${Math.round(value)}% full`}`.replace(/\s+/g, " ").trim();
  if (problem.kind === "memory") return `memory${value === undefined ? "" : ` ${Math.round(value)}% in use`}`;
  if (problem.kind === "load") return `load${value === undefined ? "" : ` ${value.toFixed(2)} per CPU`}`;
  return `service ${problem.subject ?? ""} not active`.replace(/\s+/g, " ").trim();
}
