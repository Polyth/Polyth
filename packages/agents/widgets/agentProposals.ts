// What accepting a proposal of a review does, in the page's own words. They are
// made from the change itself: the reviewer's words only say why.
import type { AgentChangeDto, ScheduleCadenceDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { intervalLabel } from "./agentText.ts";
import { recurrenceSummary } from "./plannerShared.ts";

export interface ChangeWords {
  title: string;
  /** What it means, where the title alone does not say it. */
  note?: string;
  /** How it is set now. */
  now?: string;
  /** The words that go, and the ones that come. */
  gone?: string;
  put?: string;
}

const NOTIFY = { alerts: "agents.notifyAlerts", updates: "agents.notifyUpdates", off: "agents.notifyOff" } as const;

export function changeWords(change: AgentChangeDto): ChangeWords {
  switch (change.kind) {
    case "beat": return { title: tr("agents.change.beatValue", { every: intervalLabel(change.everyMinutes) }), now: intervalLabel(change.was) };
    case "beat-off": return { title: tr("agents.change.beatOff"), now: intervalLabel(change.was) };
    case "light": return { title: tr("agents.change.light"), note: tr("agents.heartbeatLightHint") };
    case "cron": {
      // No line begins with the dot that parts the day from its hours.
      const when = (schedule: ScheduleCadenceDto): string => recurrenceSummary(schedule, { inline: true }).replaceAll(" · ", "\u00a0· ");
      const { expression, timeZone, was } = change;
      return { title: tr("agents.change.cronValue", { when: when({ kind: "cron", expression, timeZone }) }), ...(was ? { now: when(was) } : {}) };
    }
    case "replace": return change.put
      ? { title: tr("agents.change.replace"), gone: change.find, put: change.put }
      : { title: tr("agents.change.remove"), gone: change.find };
    case "add": return { title: tr("agents.change.add"), put: change.text };
    case "duty-add": return { title: tr("agents.change.dutyAdd"), put: change.text };
    case "duty-drop": return { title: tr("agents.change.dutyDrop"), gone: change.text };
    case "notify": return { title: tr("agents.change.notifyValue", { what: tr(NOTIFY[change.to]) }), now: tr(NOTIFY[change.was]) };
    case "runs": return { title: tr("agents.change.runsValue", { count: change.limit }), now: change.was ? String(change.was) : tr("agents.noLimit") };
    case "pause": return { title: tr("agents.change.pause"), note: tr("agents.change.pauseHint") };
  }
}
