// Sheets of the Coach page: the host Menu with custom content is a bottom sheet
// on a phone and a small popover elsewhere, with the host's own focus return,
// scrim and dismissal. Nothing here draws an overlay.
import type { ReactNode, RefObject } from "react";
import type { WebMenuTriggerProps } from "@polyth/web-sdk";
import type { CoachUi } from "./parts.tsx";

export interface SheetProps {
  ui: CoachUi;
  title: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  anchorRef?: RefObject<HTMLElement | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** The button that opens the sheet; omit when something else opens it. */
  trigger?: (props: WebMenuTriggerProps) => ReactNode;
  children: ReactNode;
}

export function Sheet({ ui, title, open, onOpenChange, anchorRef, returnFocusRef, trigger, children }: SheetProps) {
  const { Menu } = ui;
  return <Menu
    label={title}
    title={title}
    entries={[]}
    align="end"
    phonePresentation="sheet"
    className="coach-sheet-pop"
    open={open}
    onOpenChange={onOpenChange}
    {...(anchorRef ? { anchorRef } : {})}
    {...(returnFocusRef ? { returnFocusRef } : {})}
    renderContent={({ sheet }) => <div className="personal-coach-root coach-sheet" data-sheet={sheet || undefined}>
      {!sheet && <h2 className="coach-sheet-title">{title}</h2>}
      {children}
    </div>}
  >
    {(props) => trigger ? trigger(props) : <></>}
  </Menu>;
}
