// Round the counterpart's mark: an arc for each matter that waits for the
// person and for each that works. What waits for others or for a day is not
// theirs to think of and is not drawn.
import type { MatterItem } from "./groups.ts";

const MOST = 12;
/** Of 100 round the circle. */
const GAP = 7;

export function MatterRing({ items }: { items: readonly MatterItem[] }) {
  const turns = (["you", "it"] as const).flatMap((turn) => items.filter(({ move }) => move.turn === turn).map(({ matter }) => ({ id: matter.id, turn }))).slice(0, MOST);
  if (!turns.length) return null;
  const part = 100 / turns.length;
  const gap = turns.length > 1 ? Math.min(GAP, part / 2) : 0;
  return (
    <svg className="matter-ring" viewBox="0 0 44 44" aria-hidden="true">
      {turns.map(({ id, turn }, index) => (
        <circle
          key={id} data-turn={turn} cx="22" cy="22" r="20.5" pathLength={100}
          strokeDasharray={`${part - gap} ${100 - part + gap}`} strokeDashoffset={-(index * part + gap / 2)}
        />
      ))}
    </svg>
  );
}
