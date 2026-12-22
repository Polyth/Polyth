import type { WebPackageHost } from "@polyth/web-sdk";
import type { PackageIntent } from "@polyth/web-sdk/package-intents";
import { COACH_HOME_PAGE_ID } from "../src/template.ts";

/** What a notice's button names, on the coach's page of its project. False when it names nothing the page knows. */
export function openCoachIntent(host: Pick<WebPackageHost, "navigation">, { projectId, intent }: PackageIntent): boolean {
  return !!parseCoachIntent(intent) && (host.navigation.openPage?.(COACH_HOME_PAGE_ID, intent, { projectId }) ?? false);
}

export type CoachIntent =
  | { kind: "run"; routineId: string; mode: "full" | "easy" }
  | { kind: "today" }
  | { kind: "week"; weekId?: string }
  /** What the coach wrote first, where it stands: the evening of that day. */
  | { kind: "moment"; day: string; id: string }
  /** A question of the coach's, where it stands. */
  | { kind: "line"; day: string; id: string }
  /** A practice or a task where it stands in the day; nothing is begun. */
  | { kind: "item"; id: string }
  | { kind: "compose" }
  | { kind: "path" }
  | { kind: "about" }
  | { kind: "chats" }
  /** One of the coach's matters, or the list of them. */
  | { kind: "matters"; id?: string };

/**
 * What the page is asked for from outside: the navigator's menu, a link, a notification's button. `today`,
 * `compose` (the field focused), `path`, `about`, `week` or `week:<weekId>`, `chats`, `matters`,
 * `matter:<id>`, `moment:<day>:<outreachId>`, `line:<day>:<lineId>`, `item:<id>`, `run:<routineId>:<full|easy>`.
 * `null` or anything else changes nothing.
 */
export function parseCoachIntent(intent: string | null | undefined): CoachIntent | undefined {
  switch (intent) {
    case "today": case "compose": case "path": case "about": case "week": case "chats": case "matters": return { kind: intent };
    case null: case undefined: return undefined;
  }
  const week = /^week:(.+)$/.exec(intent);
  if (week) return { kind: "week", weekId: week[1]! };
  const moment = /^(moment|line):(\d{4}-\d{2}-\d{2}):(.+)$/.exec(intent);
  if (moment) return { kind: moment[1] as "moment" | "line", day: moment[2]!, id: moment[3]! };
  const item = /^item:(.+)$/.exec(intent);
  if (item) return { kind: "item", id: item[1]! };
  const matter = /^matter:(.+)$/.exec(intent);
  if (matter) return { kind: "matters", id: matter[1]! };
  const run = /^run:(.+):(full|easy)$/.exec(intent);
  return run ? { kind: "run", routineId: run[1]!, mode: run[2] as "full" | "easy" } : undefined;
}
