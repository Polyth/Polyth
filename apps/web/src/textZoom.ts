// The "Text size" percentage multiplies every text size the person sets
// (Appearance → Text). It is a product setting (settings.ts), while four of
// the sizes it multiplies are UI settings (uiPrefs.ts); this module is the
// one place both read it, so neither store imports the other.
//
// A stored size is the size at 100%. What the window draws is that size times
// the percentage, rounded to a whole pixel, so moving the percentage never
// rewrites a stored size and a round trip always lands where it started.

/** Percentage bounds and step of the Text size control. 200% is the WCAG
 *  resize-text target; at 75% the smallest default (14px) still reads 11px. */
export const TEXT_SCALE_MIN = 75;
export const TEXT_SCALE_MAX = 200;
export const TEXT_SCALE_STEP = 5;
export const TEXT_SCALE_DEFAULT = 100;

let percent = TEXT_SCALE_DEFAULT;
const listeners = new Set<() => void>();

/** A stored percentage, or the default for anything else. */
export function parseTextScale(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return TEXT_SCALE_DEFAULT;
  const stepped = Math.round(value / TEXT_SCALE_STEP) * TEXT_SCALE_STEP;
  return Math.min(TEXT_SCALE_MAX, Math.max(TEXT_SCALE_MIN, stepped));
}

/** The size the window draws for a stored size at a percentage. */
export function scaledTextSize(size: number, scale: number): number {
  return Math.round(size * scale / 100);
}

/** The size to store so the window draws `drawn` px at a percentage: kept to
 *  two decimals, so `scaledTextSize` of it gives `drawn` back exactly. */
export function unscaledTextSize(drawn: number, scale: number): number {
  return Math.round(drawn * 10000 / scale) / 100;
}

/** The percentage the window draws text at now. */
export function getTextZoom(): number {
  return percent;
}

/** Called by `applySettingsToDom` with the product setting's percentage. */
export function setTextZoom(next: number): void {
  const parsed = parseTextScale(next);
  if (parsed === percent) return;
  percent = parsed;
  for (const listener of [...listeners]) listener();
}

export function subscribeTextZoom(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
