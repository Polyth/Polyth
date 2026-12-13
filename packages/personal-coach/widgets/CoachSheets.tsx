// Sheets of the Coach page: the host Menu with custom content is a bottom sheet
// on a phone and a small popover elsewhere, with the host's own focus return,
// scrim and dismissal. Nothing here draws an overlay.
import { useEffect, useState, type ReactNode, type Ref, type RefObject } from "react";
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

/** Hands one element to two ref holders. */
export function mergeRefs<T>(...refs: Array<Ref<T> | undefined>): (node: T | null) => void {
  return (node) => {
    for (const ref of refs) {
      if (typeof ref === "function") ref(node);
      else if (ref) (ref as { current: T | null }).current = node;
    }
  };
}

/** True while the element's own width is under `limit` px (container, not device). */
export function useNarrow(ref: RefObject<HTMLElement | null>, limit: number): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const read = () => setNarrow(node.getBoundingClientRect().width < limit);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, limit]);
  return narrow;
}
