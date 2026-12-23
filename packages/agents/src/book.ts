// One agent's whole history as a standing conversation: its newest runs from
// its document, older ones from the archive.
import type { JsonObject } from "@polyth/contracts";
import type { StandingBook, StandingMatters } from "@polyth/standing-chat/server";
import { dayOf, isTimeZone, monthOf, shiftDay, startOfDay, weekOf } from "@polyth/standing-chat";
import type { ScheduleTask } from "./index.ts";
import type { RunArchive } from "./runArchive.ts";
import { runLines, runRecords, type RunLine } from "./runEntries.ts";

/** The agent's own zone: of its schedule, else of its checks, else this computer's. */
export function agentTimeZone(task: Pick<ScheduleTask, "cadence" | "heartbeat">): string {
  const zones = [task.cadence?.kind === "cron" ? task.cadence.timeZone : undefined, task.heartbeat?.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone];
  return zones.find((zone) => zone !== undefined && isTimeZone(zone)) ?? "UTC";
}

/** What a stretch of time held, and the most telling of it. */
class Stretch {
  private readonly counts = { report: 0, quiet: 0, failed: 0 };
  private best: RunLine | null = null;

  add(line: RunLine): void {
    if (line.kind === "you" || line.kind === "letter") return;
    this.counts[line.kind] += 1;
    if (line.gist && (!this.best || line.weight >= this.best.weight)) this.best = line;
  }

  json(): JsonObject {
    const { report: reports, quiet, failed } = this.counts;
    return { ...(this.best?.gist ? { gist: this.best.gist } : {}), reports, quiet, failed };
  }
}

export function createAgentBook(
  task: Pick<ScheduleTask, "id" | "history" | "cadence" | "heartbeat" | "seenAt">,
  { archive, markSeen, matters }: { archive?: RunArchive; markSeen?(at: number): void; matters?: StandingMatters } = {},
): StandingBook {
  const timeZone = agentTimeZone(task);
  const history = task.history ?? [];
  // A run may stand in both for a moment: the archive is written first.
  const own = new Set(history.map((run) => run.runId));
  const within = (from: number, to: number) => ({ at }: { at: number }): boolean => at >= from && at < to;
  /** Oldest first. */
  const linesIn = (from: number, to: number, worded = false): RunLine[] => [
    ...(archive?.lines(task.id, from, to, worded) ?? []).filter((line) => !own.has(line.runId)),
    ...[...history].reverse().flatMap(runLines).filter(within(from, to)),
  ];
  const since = [archive?.oldest(task.id), ...history.flatMap(runLines).map((line) => line.at)]
    .filter((at): at is number => typeof at === "number");
  return {
    timeZone,
    sessions: [],
    recordsSince: since.length ? Math.min(...since) : null,
    records: ({ from, to, use }) => (use
      ? linesIn(from, to, use === "search").map(({ id, kind, at, text, words }) => ({ id, kind, at, ...(text ? { text } : {}), ...(words ? { words } : {}) }))
      : [...(archive?.runs(task.id, from, to) ?? []).filter((run) => !own.has(run.runId)), ...history].flatMap(runRecords).filter(within(from, to))),
    facts({ from, to }) {
      const days: Record<string, Stretch> = {};
      const spans: Record<string, Stretch> = {};
      for (const line of linesIn(startOfDay(from, timeZone), startOfDay(shiftDay(to, 1), timeZone))) {
        const day = dayOf(line.at, timeZone);
        (days[day] ??= new Stretch()).add(line);
        (spans[`week:${weekOf(day)}`] ??= new Stretch()).add(line);
        (spans[`month:${monthOf(day)}`] ??= new Stretch()).add(line);
      }
      const told = (stretches: Record<string, Stretch>): Record<string, JsonObject> =>
        Object.fromEntries(Object.entries(stretches).map(([key, stretch]) => [key, stretch.json()]));
      return { days: told(days), spans: told(spans) };
    },
    seen: { at: () => task.seenAt, set: (at) => markSeen?.(at) },
    ...(matters ? { matters } : {}),
  };
}
