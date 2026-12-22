// A person's own words as the answer to an open question. The same on both
// sides, so that the page and the conversation answer alike. Pure.
import type { JsonObject } from "@polyth/contracts";

/** The words whole, by the ids the question has; nothing of them is matched with an option. */
export const wholeAnswer = (items: ReadonlyArray<{ id?: unknown; type?: unknown; multiple?: unknown; multi?: unknown }>, text: string): JsonObject =>
  Object.fromEntries((items.length ? items : [{}] as typeof items).map((item, index) => [
    typeof item.id === "string" && item.id ? item.id : `q${index + 1}`,
    item.type === "multi" || item.multiple === true || item.multi === true ? [text] : text,
  ]));
