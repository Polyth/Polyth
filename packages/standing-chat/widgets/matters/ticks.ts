// What the person has already put into the bag: a memo of their own on this
// device. It is no version of the result and no message, and it goes with the
// end of its matter.
const TICKS = "polyth.standing.ticks.v1";

const all = (): Record<string, unknown> => {
  try { return Object(JSON.parse(localStorage.getItem(TICKS) ?? "{}")) as Record<string, unknown>; } catch { return {}; }
};
const keep = (ticks: Record<string, unknown>): void => {
  // A private window keeps them only while the page is open.
  try { localStorage.setItem(TICKS, JSON.stringify(ticks)); } catch { /* as above */ }
};

export function ticksOf(matter: string): ReadonlySet<string> {
  const kept = all()[matter];
  return new Set(Array.isArray(kept) ? kept.filter((one) => typeof one === "string") : []);
}

export function keepTicks(matter: string, ticks: ReadonlySet<string>): void {
  const { [matter]: _, ...rest } = all();
  keep(ticks.size ? { ...rest, [matter]: [...ticks] } : rest);
}

export function dropTicks(matters: readonly string[]): void {
  const kept = all();
  if (!matters.some((id) => id in kept)) return;
  keep(Object.fromEntries(Object.entries(kept).filter(([id]) => !matters.includes(id))));
}
