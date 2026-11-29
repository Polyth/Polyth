// One line of the Voice landing: a job (Listening, Voice, or a part another
// package adds) or one choice for it. Kept apart from the settings rows so a
// package that draws its own line here takes only this component, not the
// microphone and its state.

import type { ReactNode } from "react";
import { Icon, Progress } from "../../../apps/web/src/components/ui/index.ts";
import type { LucideIcon } from "../../../apps/web/src/components/ui/icons.ts";

export interface RoleProgress {
  fraction: number | null;
  label: string;
}

/** One job (Listening, Voice) or one choice for it. The line is not a button:
 *  the trailing control is, and the facts describe it. */
export function RoleLine({ icon, kicker, title, head, facts, factsId, why, calm = [], error, note, progress, trailing, children, role }: {
  icon: LucideIcon;
  kicker?: string;
  title: string;
  /** Drawn instead of the title: a choice's name with its glyph row. */
  head?: ReactNode;
  facts?: string;
  factsId?: string;
  why?: string;
  /** Plain remarks about what a choice does not do. */
  calm?: readonly string[];
  error?: string;
  /** The one accent line a screen may carry. */
  note?: ReactNode;
  progress?: RoleProgress;
  trailing?: ReactNode;
  children?: ReactNode;
  /** Marks the line for the page's own tests and deep links. */
  role?: string;
}) {
  return (
    <div className="vp-role" {...(role ? { "data-voice-role": role } : {})}>
      <Icon icon={icon} className="vp-role-icon" />
      <div className="vp-role-text">
        {kicker && <span className="vp-role-kicker">{kicker}</span>}
        {head ?? <span className="vp-role-pick">{title}</span>}
        {facts && <span className="vp-role-facts" {...(factsId ? { id: factsId } : {})}>{facts}</span>}
        {why && <span className="vp-role-why">{why}</span>}
        {calm.map((line) => <span key={line} className="vp-role-facts">{line}</span>)}
        {error && <span className="vp-role-error" role="alert">{error}</span>}
        {note && <span className="vp-role-note">{note}</span>}
        {progress && (
          <Progress className="vp-role-progress" label={progress.label}
            {...(progress.fraction === null ? { value: 0, indeterminate: true } : { value: progress.fraction })} />
        )}
        {children}
      </div>
      {trailing && <div className="vp-role-trailing">{trailing}</div>}
    </div>
  );
}
