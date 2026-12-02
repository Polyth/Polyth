import type { ComponentProps, ReactNode } from "react";
import "./DockCard.css";

export type DockCardTone = "info" | "warning" | "success" | "danger";

export interface DockCardProps extends Omit<ComponentProps<"section">, "title" | "children"> {
  /** Tints the glyph and the card's edge; the copy never depends on it. */
  tone?: DockCardTone;
  /** The card's identity mark, on the title's first line. */
  glyph?: ReactNode;
  title: ReactNode;
  /** Keys the title so a new one mounts fresh and can cross-fade in. */
  titleKey?: string;
  /** Quiet lines under the title (state, countdown, branch). */
  meta?: ReactNode;
  /** The head's end slot, for an overflow menu. */
  trailing?: ReactNode;
  /** Body blocks between the head and the actions: notes, rows, lists. */
  children?: ReactNode;
  /** The action row. Mark the forward action with `ui-dock-card-lead`. */
  actions?: ReactNode;
}

/**
 * The one card for a decision in the chat column: a provider limit, Changes
 * ready, a runtime that changed. Glyph and title, quiet meta, optional body
 * rows, one action row. The glass dock owns the material; the card owns the
 * measure, rhythm, tone edge and the narrow layout. Styles: DockCard.css;
 * guide: docs/dev/design-system.md, "Dock cards".
 */
export default function DockCard({
  tone = "info",
  glyph,
  title,
  titleKey,
  meta,
  trailing,
  children,
  actions,
  className,
  ...rest
}: DockCardProps) {
  return (
    <section
      className={["ui-dock-card", "ui-glass-dock", className ?? ""].filter(Boolean).join(" ")}
      data-tone={tone}
      data-glyph={glyph ? "" : undefined}
      {...rest}
    >
      <div className="ui-dock-card-head">
        {glyph && <span className="ui-dock-card-glyph" aria-hidden="true">{glyph}</span>}
        <div className="ui-dock-card-copy">
          <strong key={titleKey} className="ui-dock-card-title">{title}</strong>
          {meta && <div className="ui-dock-card-meta">{meta}</div>}
        </div>
        {trailing && <div className="ui-dock-card-trailing">{trailing}</div>}
      </div>
      {children}
      {actions !== undefined && <div className="ui-dock-card-actions">{actions}</div>}
    </section>
  );
}
