import type { MouseEvent, ReactNode } from "react";
import Icon from "./Icon.tsx";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  ErrorIcon,
  StopIcon,
  SuccessIcon,
} from "./icons.ts";
import Spinner from "./Spinner.tsx";

export type RunSummaryState = "active" | "completed" | "failed" | "waiting" | "cancelled";

export interface RunSummaryProps {
  title: string;
  meta?: ReactNode;
  state: RunSummaryState;
  expanded: boolean;
  /** The press, with its modifier keys (an Alt+click folds every line of the
   *  pending stack). */
  onToggle: (event: MouseEvent<HTMLButtonElement>) => void;
  /** Where the details open: below the summary (the transcript, default) or
   *  above it (a line of the pending stack, which grows up from the
   *  composer). The chevron points where a press moves the details: down to
   *  open and up to close below, up to open and down to close above. */
  opens?: "down" | "up";
  additions?: number;
  deletions?: number;
  /** Localized accessible name for the toggle; the primitive owns no copy. */
  label: string;
  /** Localized accessible name for the added/removed line counts. */
  diffLabel?: string;
  className?: string;
  /** Replaces the title/meta copy (a live line that swaps in place). The
   *  accessible name stays `label`. */
  copy?: ReactNode;
}

function StateMark({ state }: { state: RunSummaryState }) {
  if (state === "active") return <Spinner size="sm" />;
  const Glyph = state === "completed" ? SuccessIcon
    : state === "failed" ? ErrorIcon
      : state === "cancelled" ? StopIcon
        : ClockIcon;
  return <Icon icon={Glyph} size="sm" />;
}

export default function RunSummary({
  title,
  meta,
  state,
  expanded,
  onToggle,
  additions = 0,
  deletions = 0,
  label,
  diffLabel,
  className,
  copy,
  opens = "down",
}: RunSummaryProps) {
  const Chevron = expanded !== (opens === "up") ? ChevronUpIcon : ChevronDownIcon;
  return (
    <button
      type="button"
      className={`ui-run-summary${className ? ` ${className}` : ""}`}
      data-state={state}
      aria-label={label}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      <span className="ui-run-summary-mark" aria-hidden="true"><StateMark state={state} /></span>
      <span className="ui-run-summary-copy">
        {copy ?? <>
          <strong>{title}</strong>
          {meta && <small>{meta}</small>}
        </>}
      </span>
      {(additions > 0 || deletions > 0) && (
        <span className="ui-run-summary-diff" aria-label={diffLabel}>
          {additions > 0 && <span className="positive">+{additions}</span>}
          {deletions > 0 && <span className="negative">−{deletions}</span>}
        </span>
      )}
      <Icon icon={Chevron} size="sm" className="ui-run-summary-chevron" />
    </button>
  );
}
