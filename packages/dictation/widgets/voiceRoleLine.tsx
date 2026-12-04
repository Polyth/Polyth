// One line of the Voice thread: a job (Listening, Voice, or a part another
// package adds) or one choice for it, drawn as a station. Kept apart from the
// settings rows so a package that draws its own line takes only this component,
// not the microphone and its state.

import type { ReactNode } from "react";
import { Progress } from "../../../apps/web/src/components/ui/index.ts";
import type { LucideIcon } from "../../../apps/web/src/components/ui/icons.ts";
import { Station } from "./voiceStation.tsx";

export interface RoleProgress {
  fraction: number | null;
  label: string;
}

/** One job (Listening, Voice) or one choice for it. The line is not a button:
 *  the trailing control is, and the facts describe it. With a `kicker` the
 *  kicker is the station's title and `title` (or `head`) is the pick under it;
 *  without one the pick is the title. */
export function RoleLine({
  icon, mark, kicker, title, head, facts, factsId, why, calm = [], error, note, state, progress, aside, trailing, action, lit, children, role,
}: {
  icon?: LucideIcon;
  mark?: "dot" | "ring" | "on";
  kicker?: string;
  title: string;
  /** Drawn instead of the title: a choice's name with its details card. */
  head?: ReactNode;
  facts?: string;
  factsId?: string;
  why?: string;
  /** Plain remarks about what a choice does not do. */
  calm?: readonly string[];
  error?: string;
  /** The one accent line a screen may carry. */
  note?: ReactNode;
  /** What the choice cannot do yet, with an amber dot. */
  state?: ReactNode;
  progress?: RoleProgress;
  aside?: ReactNode;
  trailing?: ReactNode;
  action?: boolean;
  lit?: boolean;
  children?: ReactNode;
  /** Marks the line for the page's own tests and deep links. */
  role?: string;
}) {
  const pick = head ?? <span className="vp-role-pick">{title}</span>;
  return (
    <Station
      {...(icon ? { icon } : {})}
      {...(mark ? { mark } : {})}
      title={kicker ? <span className="vp-role-kicker">{kicker}</span> : pick}
      {...(aside ? { aside } : {})}
      {...(trailing ? { trailing } : {})}
      {...(action ? { action } : {})}
      {...(lit ? { lit } : {})}
      {...(role ? { role } : {})}
    >
      {kicker && (head || title) && pick}
      {facts && <span className="vp-role-facts" {...(factsId ? { id: factsId } : {})}>{facts}</span>}
      {why && <span className="vp-role-why">{why}</span>}
      {calm.map((line) => <span key={line} className="vp-role-facts">{line}</span>)}
      {state && <span className="vp-role-state">{state}</span>}
      {error && <span className="vp-role-error" role="alert">{error}</span>}
      {note && <span className="vp-role-note">{note}</span>}
      {progress && (
        <Progress className="vp-role-progress" label={progress.label}
          {...(progress.fraction === null ? { value: 0, indeterminate: true } : { value: progress.fraction })} />
      )}
      {children}
    </Station>
  );
}
