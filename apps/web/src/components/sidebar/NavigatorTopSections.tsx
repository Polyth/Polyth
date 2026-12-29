// Package sections lifted to the top of the navigator (list options →
// "<section> at the top"): each draws every project's items once, above the
// projects, with `placement: "navigator"` and `scope: "all"`. The same block
// sits in the desktop tree and rail columns, the compact drawer and the phone,
// and, as `placement: "picker"`, above the new chat's full project list.
import { createElement } from "react";
import { SlotBoundary, type SlotContext } from "../slots/SlotHost.ts";
import { NAVIGATOR_SECTION_SLOT, type NavigatorSection } from "./navigatorSections.ts";

export function NavigatorTopSections({ sections, context, className, placement = "navigator" }: {
  sections: readonly NavigatorSection[];
  /** The navigator's own context (activeSessionId, attentionOnly, onNavigate,
   *  surface…); never a projectId. */
  context: SlotContext;
  className: string;
  placement?: "navigator" | "picker";
}) {
  if (sections.length === 0) return null;
  return (
    <div className={className}>
      {sections.map((section) => createElement(SlotBoundary, {
        key: section.id,
        slot: NAVIGATOR_SECTION_SLOT,
        item: section.item,
        context: { ...context, placement, scope: "all" },
      }))}
    </div>
  );
}
