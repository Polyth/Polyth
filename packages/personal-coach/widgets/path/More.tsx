import type { ReactNode } from "react";
import type { WebMenuEntry } from "@polyth/web-sdk";
import { EllipsisGlyph } from "../glyphs.tsx";
import type { CoachUi } from "../parts.tsx";

/** The quiet ⋯ at the end of what it is about. */
export function More({ ui, label, title, entries, disabled }: { ui: CoachUi; label: string; title: string; entries: WebMenuEntry[]; disabled?: boolean }): ReactNode {
  const { Menu, IconButton } = ui;
  return (
    <Menu label={label} title={title} align="end" phonePresentation="popover" entries={entries}>
      {(trigger) => <IconButton {...trigger} className="coach-more" icon={EllipsisGlyph} size="lg" variant="ghost" label={label} disabled={disabled} />}
    </Menu>
  );
}
