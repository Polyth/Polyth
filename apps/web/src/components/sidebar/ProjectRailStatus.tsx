// A project's status, in two corner marks that never cover one another, each
// with a real cut-out in the icon under it:
// - the seal (top end corner): chats that wait on a person, in the most
//   urgent kind's tone;
// - the state chip (bottom end corner): what the project's agents do without
//   you — a turning ring while chats work (amber while they reconnect), else a
//   solid accent disc with the count of replies nobody has read, else a still
//   timer while everything will continue by itself.
// The tree row (ProjectTreeStatus) reads the same projectStatusSignal.
import type { ProjectRailStatus } from "../../sessionStatus.ts";
import { projectStatusSignal } from "../../sessionStatus.ts";
import { tr } from "../../i18n/index.ts";
import { SEAL_MAX_COUNT, SealContent, SealCount, sealCountText } from "../StatusSeal.tsx";

/** The chip's one state, most telling first: motion, then a reply to read,
 *  then a pause. A reply that lands while other chats still work shows once
 *  they stop; the tooltip and the accessible name count it meanwhile. */
export function projectRailChip(status: ProjectRailStatus): "working" | "reconciling" | "result" | "paused" | null {
  const { activity, unread } = projectStatusSignal(status);
  if (activity === "working" || activity === "reconciling") return activity;
  if (unread > 0) return "result";
  return activity;
}

export function ProjectRailMarks({ status }: { status: ProjectRailStatus }) {
  const { seal, unread } = projectStatusSignal(status);
  const chip = projectRailChip(status);
  return (
    <>
      {chip && (
        <span className="sidebar-project-rail-chip" data-state={chip} aria-hidden="true">
          {chip === "result" ? <SealCount count={unread} /> : <span className="sidebar-project-rail-chip-ring" />}
        </span>
      )}
      {seal && (
        <span
          className="sidebar-project-rail-seal status-seal"
          data-kind={seal.kind}
          data-wide={seal.count > SEAL_MAX_COUNT ? "" : undefined}
          aria-hidden="true"
        >
          <SealContent kind={seal.kind} count={seal.count} />
        </span>
      )}
    </>
  );
}

/** Requests and running chats are always loaded, so their counts are exact.
 *  Results past the cap are only known to be more than it. Most urgent first,
 *  in the order the seal picks its tone. */
function statusLines(status: ProjectRailStatus) {
  return [
    { kind: "is-permission", count: status.permissions, text: String(status.permissions), label: tr("sessionStatus.approvalRequired") },
    { kind: "is-question", count: status.questions, text: String(status.questions), label: tr("sessionStatus.replyNeeded") },
    { kind: "is-failed", count: status.failed, text: String(status.failed), label: tr("sessionStatus.failed") },
    { kind: "is-runtime", count: status.runtime, text: String(status.runtime), label: tr("sessionStatus.runtimeChanged") },
    { kind: "is-working", count: status.working, text: String(status.working), label: tr("sessionStatus.working") },
    { kind: "is-reconciling", count: status.reconciling, text: String(status.reconciling), label: tr("sessionStatus.reconnecting") },
    { kind: "is-paused", count: status.limited, text: String(status.limited), label: tr("sessionStatus.resumesAfterLimit") },
    { kind: "is-paused", count: status.awaiting, text: String(status.awaiting), label: tr("sessionStatus.awaiting") },
    { kind: "is-result", count: status.results, text: sealCountText(status.results), label: tr("sidebar.sessionlist.unreadActivity") },
  ].filter((line) => line.count > 0);
}

/** What a sighted pointer reads in the tooltip, for a screen reader. */
export function projectRailStatusLabel(name: string, status: ProjectRailStatus): string {
  return [name, ...statusLines(status).map((line) => `${line.label}: ${line.text}`)].join(". ");
}

/** The same lines without the name, for a row whose name is already read. */
export function projectStatusSummary(status: ProjectRailStatus): string {
  return statusLines(status).map((line) => `${line.label}: ${line.text}`).join(". ");
}

export function ProjectRailStatusLines({ status }: { status: ProjectRailStatus }) {
  const lines = statusLines(status);
  if (lines.length === 0) return null;
  return (
    <span className="sidebar-project-rail-tooltip-status">
      {lines.map((line) => (
        <span key={`${line.kind}:${line.label}`} className="sidebar-project-rail-tooltip-line">
          <span className={`sidebar-project-rail-tooltip-swatch ${line.kind}`} />
          <span className="sidebar-project-rail-tooltip-count">{line.text}</span>
          <span className="sidebar-project-rail-tooltip-label">{line.label}</span>
        </span>
      ))}
    </span>
  );
}
