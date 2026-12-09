import type { ScheduleRunDto } from "@polyth/session/web-api";
import {
  ClockIcon, HeartbeatIcon, NotebookIcon, PlayIcon, ReplyIcon, ZapIcon,
} from "../../../apps/web/src/components/ui/index.ts";

/** What woke a run, as its row's mark: its schedule, an event, its
 *  heartbeat, the person's words or a plain "run now". */
export function runIcon(run: ScheduleRunDto) {
  if (run.closing) return NotebookIcon;
  if (run.trigger === "event") return ZapIcon;
  if (run.trigger === "heartbeat") return HeartbeatIcon;
  if (run.trigger === "schedule") return ClockIcon;
  return run.input || run.attachments?.length ? ReplyIcon : PlayIcon;
}
