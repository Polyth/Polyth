// Package sections at the top of a project's list (`sidebar.project.leading`
// contributions that carry `meta.navigatorSection`, NavigatorSectionSlotMeta in
// @polyth/web-sdk). The host never names the package: the label and the owning
// capability come from the contribution, the hidden/folded choices from
// navigatorState.ts. Kept free of JSX so node:test can import it.
import { useSyncExternalStore } from "react";
import { listSlots, type SlotItem } from "../../slots.ts";
import { useSlotVersion } from "../slots/SlotHost.ts";
import { tr } from "../../i18n/index.ts";
import type { MenuAction } from "../ui/index.ts";
import {
  readNavigatorSections,
  setNavigatorSectionHidden,
  setNavigatorSectionTop,
  subscribeNavigatorSections,
  type NavigatorSectionsState,
} from "../../navigatorState.ts";

export const NAVIGATOR_SECTION_SLOT = "sidebar.project.leading" as const;

export interface NavigatorSection {
  /** The contribution id. */
  id: string;
  label: string;
  /** Capability whose action row the section unfolds from. */
  capability?: string;
  /** It can list every project's items once, at the top of the navigator. */
  navigatorTop: boolean;
  item: SlotItem;
}

/** Pure: the contributions that describe themselves as sections. */
export function navigatorSectionsOf(items: readonly SlotItem[]): NavigatorSection[] {
  return items.flatMap((item) => {
    const meta = item.meta?.navigatorSection as { label?: unknown; capability?: unknown; navigatorTop?: unknown } | undefined;
    if (!meta || typeof meta !== "object") return [];
    const label = typeof meta.label === "function" ? (meta.label as () => unknown)() : meta.label;
    if (typeof label !== "string" || label.trim() === "") return [];
    const capability = typeof meta.capability === "string" && meta.capability ? meta.capability : undefined;
    return [{ id: item.id, label, ...(capability ? { capability } : {}), navigatorTop: meta.navigatorTop === true, item }];
  });
}

/** Pure: the shown sections drawn once at the top of the navigator, for every
 *  project. Only a section that says it can (`navigatorTop`) is lifted. */
export function topSections(
  sections: readonly NavigatorSection[],
  state: NavigatorSectionsState,
): NavigatorSection[] {
  return sections.filter((section) => section.navigatorTop
    && state.top.includes(section.id)
    && !state.hidden.includes(section.id));
}

/** Pure: contribution ids a project's list leaves out — the hidden sections,
 *  the ones at the top of the navigator, and the ones that unfold from an
 *  action row shown above that list. */
export function excludedSections(
  sections: readonly NavigatorSection[],
  state: NavigatorSectionsState,
  attachedCapabilities: readonly string[],
): string[] {
  const top = new Set(topSections(sections, state).map((section) => section.id));
  return sections
    .filter((section) => state.hidden.includes(section.id)
      || top.has(section.id)
      || (section.capability !== undefined && attachedCapabilities.includes(section.capability)))
    .map((section) => section.id);
}

interface NavigatorSectionsModel {
  sections: readonly NavigatorSection[];
  state: NavigatorSectionsState;
}

export function useNavigatorSections(): NavigatorSectionsModel {
  useSlotVersion();
  const state = useSyncExternalStore(subscribeNavigatorSections, readNavigatorSections, readNavigatorSections);
  // Read on every render: a label can follow the locale.
  return { sections: navigatorSectionsOf(listSlots(NAVIGATOR_SECTION_SLOT)), state };
}

/** The list options' "Show in list" entries, the same on the desktop and the
 *  phone: one switch per section, and under a shown section that can be
 *  lifted, a second switch that draws it once at the top of the navigator. */
export function navigatorSectionEntries(
  sections: readonly NavigatorSection[],
  state: NavigatorSectionsState,
): MenuAction[] {
  return sections.flatMap((section): MenuAction[] => {
    const shown = !state.hidden.includes(section.id);
    const top = state.top.includes(section.id);
    return [
      {
        id: `navigator-section:${section.id}`,
        label: section.label,
        kind: "checkbox",
        checked: shown,
        onSelect: () => setNavigatorSectionHidden(section.id, shown),
      },
      ...(section.navigatorTop && shown ? [{
        id: `navigator-section-top:${section.id}`,
        label: tr("sidebar.sectionAtTop", { value: section.label }),
        kind: "checkbox" as const,
        checked: top,
        onSelect: () => setNavigatorSectionTop(section.id, !top),
      }] : []),
    ];
  });
}
