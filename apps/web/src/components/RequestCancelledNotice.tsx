import { tr } from "../i18n/index.ts";
import type { NoticeMsg } from "../reduce.ts";
import "./TurnIncompleteNotice.css";

/** A request Stop closed before anyone answered: a footnote of the agent's
 *  turn that names what was asked. Nothing to press, nothing went wrong. */
export default function RequestCancelledNotice({ notice, entering = false, leaving = false }: {
  notice: NoticeMsg;
  entering?: boolean;
  leaving?: boolean;
}) {
  return (
    <div
      className={`turn-incomplete request-cancelled${entering ? " timeline-row-enter" : ""}${leaving ? " rewind-leaving" : ""}`}
      data-msg-id={notice.id}
      role="note"
    >
      <span className="turn-incomplete-fact">{tr("timeline.requestCancelled")}</span>
      {notice.request && <span className="request-cancelled-what ui-ellipsis" dir="auto" title={notice.request}>{notice.request}</span>}
    </div>
  );
}
