import { useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { StandingAct, StandingMishap } from "@polyth/standing-chat/widgets";
import { measured, unusual } from "./measureModel.ts";
import type { MeasureLogProps } from "./pages.ts";
import { formatNumber, nudge, parseDecimal } from "./runModel.ts";
import { currentLocale, t } from "./strings.ts";
import { unitFor } from "./units.ts";

/** One number by hand. It begins at the last one known, a tap or two from today's. */
export function MeasureLog({ goal, onSave, onCancel }: MeasureLogProps): ReactNode {
  const { measure } = goal;
  const known = measure.current ?? measure.baseline;
  const show = (value: number): string => formatNumber(value, currentLocale());
  const [text, setText] = useState(() => show(known));
  const [state, setState] = useState<"open" | "asking" | "saving" | "failed" | "unread">("open");
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  useLayoutEffect(() => { field.current?.focus(); field.current?.select(); }, []);
  const value = parseDecimal(text);
  const change = (next: string): void => { setText(next); setState("open"); };
  const step = (by: 1 | -1): void => change(show(nudge(value ?? known, by)));
  const save = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    if (state === "saving") return;
    if (value === null) { setState("unread"); field.current?.focus(); return; }
    if (state !== "asking" && state !== "failed" && unusual(value, [measure.baseline, measure.target, measure.current])) { setState("asking"); return; }
    setState("saving");
    try { await onSave(value); } catch { setState("failed"); }
  };
  const sign = (plus: boolean): ReactNode => (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><path d={plus ? "M5 12h14M12 5v14" : "M5 12h14"} /></svg>
  );
  const busy = state === "saving";
  return (
    <form
      className="coach-log" onSubmit={(event) => void save(event)}
      onKeyDown={(event) => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); onCancel(); } }}
    >
      <label htmlFor={id}>{measure.label}</label>
      <div className="coach-log-field">
        <button type="button" aria-label={t("coach.measure.less")} disabled={busy} onClick={() => step(-1)}>{sign(false)}</button>
        <span className="coach-log-value">
          <input
            ref={field} id={id} type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" value={text} readOnly={busy} size={Math.max(2, text.length)}
            aria-invalid={state === "unread" || undefined} onChange={(event) => change(event.target.value)}
          />
          {measure.unit && <span>{unitFor(measure.unit, value ?? known, currentLocale())}</span>}
        </span>
        <button type="button" aria-label={t("coach.measure.more")} disabled={busy} onClick={() => step(1)}>{sign(true)}</button>
      </div>
      {state === "asking" && <p role="status">{t("coach.measure.unusual", { value: measured(value!, measure.unit) })}</p>}
      {state === "unread" && <StandingMishap>{t("coach.measure.unread")}</StandingMishap>}
      {state === "failed" && <StandingMishap>{t("coach.measure.failed")}</StandingMishap>}
      <div className="standing-acts">
        <StandingAct type="submit" disabled={busy}>{state === "asking" ? t("coach.measure.saveAnyway") : t("coach.measure.save")}</StandingAct>
        <StandingAct disabled={busy} onClick={onCancel}>{t("coach.measure.cancel")}</StandingAct>
      </div>
    </form>
  );
}
