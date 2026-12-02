import type { MouseEvent } from "react";
import SlotHost, { useSlotVersion, type SlotContext } from "./slots/SlotHost.ts";
import { listSlots, type SlotItem } from "../slots.ts";

/** What a package mark can press on its own: its controls answer the click,
 *  the session title's button must not. */
const MARK_CONTROL = "button, a[href], input, select, textarea, label, summary, [role='button'], [role='link'], [role='menuitem']";

/** Package marks (`session.header.status`) sit inside the session title's
 *  button, so a click they handle would also reach the title and open the
 *  session overview on top of the mark's own window. React also carries a
 *  click from a mark's portaled dialog or sheet up through this span, though
 *  the DOM puts it under `body`. Those clicks stop here; a click on a plain
 *  glyph (the isolation lock, a marker) still opens the overview. */
export function keepMarkClicksToThemselves(event: MouseEvent<HTMLElement>): void {
  const host = event.currentTarget;
  const target = event.target as Element;
  if (!host.contains(target)) {
    event.stopPropagation();
    return;
  }
  const control = typeof target.closest === "function" ? target.closest(MARK_CONTROL) : null;
  if (control && control !== host && host.contains(control)) event.stopPropagation();
}

/** A contribution is a glyph (a lock, a marker) unless it registers with
 *  `meta: { form: "words" }`: a short phrase about the chat ("Task · Review").
 *  Where the title has no room beside it, words get a quiet line of their own. */
export type SessionHeaderStatusForm = "marks" | "words";

export function isWordsStatus(item: Pick<SlotItem, "meta">): boolean {
  return item.meta?.form === "words";
}

/** Contribution ids a mount of one form leaves to the other mount. */
export function statusIdsOutside(form: SessionHeaderStatusForm, items: readonly Pick<SlotItem, "id" | "meta">[]): string[] {
  return items.filter((item) => isWordsStatus(item) !== (form === "words")).map((item) => item.id);
}

/** The `session.header.status` widget area: beside the title in the desktop
 *  header (every form), and on the phone split in two, glyphs leading the
 *  title (`form="marks"`) and words on the line under it (`form="words"`).
 *  Widgets a person placed in the area count as glyphs. */
export default function SessionHeaderStatus({ context, form }: { context: SlotContext; form?: SessionHeaderStatusForm }) {
  useSlotVersion();
  const exclude = form ? statusIdsOutside(form, listSlots("session.header.status")) : undefined;
  return <span
    className={form === "words" ? "session-header-status session-header-words" : "session-header-status"}
    onClick={keepMarkClicksToThemselves}
  >
    <SlotHost slot="session.header.status" context={context} exclude={exclude} placed={form !== "words"} />
  </span>;
}
