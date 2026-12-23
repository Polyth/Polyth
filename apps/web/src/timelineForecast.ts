/**
 * Where a transcript will stand once the line its tail rests on has moved.
 *
 * The keyboard's ride carries the rows there before the layout changes
 * (keyboardRide.ts), and only the timeline knows whether they move at all: a
 * prompt held at the top, blank under a short answer and a reader up in the
 * history all keep their place.
 */
type ScrollForecast = (portChange: number) => number | null;

const forecasts = new WeakMap<Element, ScrollForecast>();

export function registerTimelineForecast(timeline: Element, forecast: ScrollForecast): () => void {
  forecasts.set(timeline, forecast);
  return () => { if (forecasts.get(timeline) === forecast) forecasts.delete(timeline); };
}

/** The scroll `timeline` will have when its scrollport has grown by
 *  `portChange`; null for a scroller that never said. */
export function timelineForecast(timeline: Element, portChange: number): number | null {
  return forecasts.get(timeline)?.(portChange) ?? null;
}
