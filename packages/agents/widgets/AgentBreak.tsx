// The quiet line where the talk went on in a new session. It opens what the
// earlier one came to, read only when asked for.
import { useId, useState } from "react";
import { sessionFetch } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, ChevronDownIcon, ChevronRightIcon } from "../../../apps/web/src/components/ui/index.ts";
import type { SegmentBreak, SegmentReason } from "./agentThreads.ts";

interface Segment { sessionId: string; summary?: string }
type Told = "loading" | "failed" | "none" | "not-yet" | { summary: string };

const PAGE = 50;
const PAGES = 4;

const WHY = {
  time: "agents.break.why.time",
  size: "agents.break.why.size",
  topic: "agents.break.why.topic",
  instructions: "agents.break.why.instructions",
  asked: "agents.break.why.asked",
} as const satisfies Record<SegmentReason, string>;

/** What the earlier session came to. One the agent was made to forget is not listed. */
async function summaryOf(agentId: string, sessionId: string): Promise<Told> {
  for (let page = 0; page < PAGES; page += 1) {
    const { items, total } = await sessionFetch<{ items: Segment[]; total: number }>(
      `/api/schedule/${encodeURIComponent(agentId)}/memory/segments?offset=${page * PAGE}&limit=${PAGE}`,
    );
    const found = items.find((item) => item.sessionId === sessionId);
    if (found) return found.summary ? { summary: found.summary } : "not-yet";
    if (!items.length || (page + 1) * PAGE >= total) break;
  }
  return "none";
}

export function AgentBreak({ agentId, at }: { agentId: string; at: SegmentBreak }) {
  const [open, setOpen] = useState(false);
  const [told, setTold] = useState<Told | null>(null);
  const id = useId();
  const why = at.reason ? tr(WHY[at.reason]) : "";
  const toggle = () => {
    setOpen(!open);
    if (open || (told !== null && told !== "failed" && told !== "not-yet")) return;
    setTold("loading");
    summaryOf(agentId, at.previousSessionId).then(setTold, () => setTold("failed"));
  };
  return (
    <div className="agent-break">
      <Button
        variant="ghost" size="sm" className="agent-break-button" aria-expanded={open} onClick={toggle}
        iconStart={open ? ChevronDownIcon : ChevronRightIcon}
        {...(why ? { title: why, "aria-describedby": `${id}-why` } : {})}
      >
        {tr(at.returned ? "agents.break.back" : "agents.break.next")}
      </Button>
      {why && <span id={`${id}-why`} className="sr-only">{why}</span>}
      {open && told !== null && (
        <div className="agent-break-summary" role="status">
          {typeof told === "object"
            ? <><p className="agent-break-title">{tr("agents.break.summary")}</p><p dir="auto">{told.summary}</p></>
            : <p>{tr(told === "loading" ? "common.loading" : told === "failed" ? "agents.break.failed" : told === "none" ? "agents.break.none" : "agents.break.notYet")}</p>}
        </div>
      )}
    </div>
  );
}
