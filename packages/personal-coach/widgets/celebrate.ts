/** The quarter marks of a goal's way. */
const MARKS = [25, 50, 75, 100] as const;
export type Mark = (typeof MARKS)[number];

/** The highest mark a move from `before` to `after` reached, or null (moving back never celebrates). */
export function crossedMark(before: number, after: number): Mark | null {
  if (!(after > before)) return null;
  let hit: Mark | null = null;
  for (const mark of MARKS) if (before < mark && after >= mark) hit = mark;
  return hit;
}
