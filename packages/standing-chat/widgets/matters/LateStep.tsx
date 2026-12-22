// "I am running late": the minutes, and the very words the matter is asked
// with, before anything is said. What then goes to the place itself stands in
// its ten seconds, with its own text.
import { useEffect, useRef, useState } from "react";
import { tr } from "../../../../apps/web/src/i18n/index.ts";
import { PressAct, PressButton } from "./press.tsx";
import { joined, lengthOf } from "./VisitView.tsx";

const LATE_BY = [5, 10, 15, 30] as const;
const FIRST = 10;
export const lateWords = (minutes: number): string => tr("standing.late.say", { time: lengthOf(minutes) });

export function LateStep({ matter, onSay, onLeave }: { matter: string; onSay(words: string): void; onLeave(): void }) {
  const [by, setBy] = useState<number>(FIRST);
  const chosen = useRef<HTMLInputElement>(null);
  useEffect(() => { chosen.current?.focus({ preventScroll: true }); }, []);
  return (
    <div className="matter-late" role="group" aria-label={tr("standing.late")}>
      <fieldset>
        <legend>{tr("standing.late.by")}</legend>
        {LATE_BY.map((minutes) => (
          <label key={minutes}>
            <input ref={minutes === by ? chosen : undefined} type="radio" name={`${matter}-late`} className="sr-only" checked={minutes === by} onChange={() => setBy(minutes)} />
            <span aria-hidden="true">{minutes}</span><span className="sr-only">{lengthOf(minutes)}</span>
          </label>
        ))}
      </fieldset>
      <p className="matter-bubble" aria-live="polite">{joined(lateWords(by))}</p>
      <div className="matter-decide">
        <PressButton variant="primary" press={`${matter}:late:say`} onPress={() => onSay(lateWords(by))}>{tr("standing.late.ask")}</PressButton>
        <PressAct press={`${matter}:late:leave`} onPress={onLeave}>{tr("standing.matter.noNeed")}</PressAct>
      </div>
    </div>
  );
}
