// The thread the Voice pages are drawn on: a column of stations joined by one
// hairline. A station is a mark, a title, what it is and what the person can do
// about it. Voice mode builds its Conversation page on the same two parts, and
// a package that adds a line to Settings → Voice joins the thread through
// `RoleLine`, which renders a station.

import type { ReactNode } from "react";
import { Icon } from "../../../apps/web/src/components/ui/index.ts";
import type { LucideIcon } from "../../../apps/web/src/components/ui/icons.ts";

/** The column the stations stand in. */
export function Thread({ children, label, className }: { children: ReactNode; label?: string; className?: string }) {
  return (
    <div className={`vp-thread${className ? ` ${className}` : ""}`} {...(label ? { role: "group", "aria-label": label } : {})}>
      {children}
    </div>
  );
}

export interface StationProps {
  /** A glyph in the mark column… */
  icon?: LucideIcon;
  /** …or a quiet dot (a thing that is), a ring (an option) or a filled ring (the one in use). */
  mark?: "dot" | "ring" | "on";
  title: ReactNode;
  /** Small words after the title: an engine name and a time. */
  aside?: ReactNode;
  /** On the title row, aligned by its text to the row's end. */
  trailing?: ReactNode;
  /** The trailing control is a real button: it sits beside the first lines. */
  action?: boolean;
  /** The thread below this station is brighter: it is running. */
  lit?: boolean;
  /** Marks the station for the page's own tests and deep links. */
  role?: string;
  children?: ReactNode;
}

export function Station({ icon, mark, title, aside, trailing, action = false, lit = false, role, children }: StationProps) {
  const kind = icon ? "icon" : mark ?? "dot";
  return (
    <div className={`vp-st${action ? " vp-st--action" : ""}${lit ? " is-lit" : ""}`} {...(role ? { "data-voice-role": role } : {})}>
      <span className={`vp-st-mark vp-st-mark--${kind}`} aria-hidden="true">
        {icon && <Icon icon={icon} />}
      </span>
      <div className="vp-st-title">
        {title}
        {aside && <small className="vp-st-aside">{aside}</small>}
      </div>
      {trailing && <div className="vp-st-trail">{trailing}</div>}
      <div className="vp-st-in">{children}</div>
    </div>
  );
}
