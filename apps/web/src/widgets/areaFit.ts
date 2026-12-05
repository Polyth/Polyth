// Widget-areas (WA2): shared helpers that turn the soft `canPlaceWidget` fit
// grade into ordered buckets, <Select> option groups, and labels/tones the
// Widget Library, the Widgets settings page, and the canvas placement picker
// all render. Placement is never filtered by fit — "other" widgets are still
// listed, just last and flagged.
import type { UiSlot } from "@polyth/contracts";
import { getArea } from "./areas.ts";
import { allPlacementAreas, canPlaceWidget, type WidgetFit } from "./widgetLayout.ts";
import type { WidgetDef } from "./catalog.ts";
import type { SelectOption } from "../components/ui/index.ts";
import { tr } from "../i18n/index.ts";

function widgetFitInArea(widget: Pick<WidgetDef, "id" | "supportedSlots" | "recommended" | "minSize" | "defaultSize" | "title">, areaId: UiSlot): WidgetFit {
  return canPlaceWidget(widget, areaId).fit;
}

function fitGroupLabel(fit: WidgetFit): string {
  return fit === "recommended"
    ? tr("widgets.areafit.recommended")
    : fit === "supported"
      ? tr("widgets.areafit.supported")
      : tr("widgets.areafit.other");
}

/** Human label for an area/slot id, preferring the registered area's label. */
function areaLabel(id: UiSlot): string {
  return getArea(id)?.label
    ?? id.split(".").map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}`).join(" · ");
}

/** Every placement area as grouped <Select> options for one widget, ordered
 * Recommended → Supported → Other, alphabetical within each group. */
export function areaPlacementOptions(
  widget: Pick<WidgetDef, "id" | "supportedSlots" | "recommended" | "minSize" | "defaultSize" | "title">,
): SelectOption[] {
  const rank: Record<WidgetFit, number> = { recommended: 0, supported: 1, unusual: 2 };
  return allPlacementAreas()
    .map((id) => ({ id, fit: widgetFitInArea(widget, id), label: areaLabel(id) }))
    .sort((a, b) => rank[a.fit] - rank[b.fit] || a.label.localeCompare(b.label))
    .map(({ id, fit, label }) => ({ value: id, label, group: fitGroupLabel(fit) }));
}
