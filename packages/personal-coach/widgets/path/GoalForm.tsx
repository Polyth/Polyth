import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { StandingAct, StandingMishap } from "@polyth/standing-chat/widgets";
import type { CoachGoalDto } from "../api.ts";
import type { CoachUi } from "../parts.tsx";
import { formatNumber, parseDecimal } from "../runModel.ts";
import { currentLocale, t } from "../strings.ts";

const FIELDS = ["title", "why", "outcome", "measure", "from", "to", "unit"] as const;
type Draft = Record<(typeof FIELDS)[number], string>;
export interface GoalPatch {
  title: string;
  desiredOutcome: string;
  why: string;
  /** `null` takes the number away. */
  measure?: { label: string; unit?: string; baseline: number; target: number } | null;
}

/** Words the server has not taken yet, by goal: whoever left while they were being saved finds them again. */
const unsaved = new Map<string, Draft>();
export const hasUnsaved = (goalId: string): boolean => unsaved.has(goalId);

const draftOf = (goal: CoachGoalDto): Draft => {
  const show = (value: number | undefined): string => (value === undefined ? "" : formatNumber(value, currentLocale()));
  return { title: goal.title, why: goal.why ?? "", outcome: goal.desiredOutcome ?? "", measure: goal.measure?.label ?? "", from: show(goal.measure?.baseline), to: show(goal.measure?.target), unit: goal.measure?.unit ?? "" };
};

/** What to send, or null when the number is only half told. */
export function patchOf(draft: Draft, had: boolean): GoalPatch | null {
  const [label, from, to, unit] = [draft.measure, draft.from, draft.to, draft.unit].map((text) => text.trim()) as [string, string, string, string];
  const words = { title: draft.title.trim(), why: draft.why.trim(), desiredOutcome: draft.outcome.trim() };
  if (!label && !from && !to && !unit) return had ? { ...words, measure: null } : words;
  const baseline = parseDecimal(from);
  const target = parseDecimal(to);
  if (!label || baseline === null || target === null || baseline === target) return null;
  return { ...words, measure: { label, baseline, target, ...(unit ? { unit } : {}) } };
}

export function GoalForm({ goal, ui, focus, onSave, onClose }: {
  goal: CoachGoalDto;
  ui: CoachUi;
  focus: "title" | "measure";
  onSave(patch: GoalPatch): Promise<unknown>;
  onClose(): void;
}): ReactNode {
  const { TextInput, Textarea } = ui;
  const [draft, setDraft] = useState<Draft>(() => unsaved.get(goal.id) ?? draftOf(goal));
  const [state, setState] = useState<"open" | "saving" | "failed" | "invalid">(() => (unsaved.has(goal.id) ? "failed" : "open"));
  const form = useRef<HTMLFormElement>(null);
  const id = useId();
  useEffect(() => { form.current?.querySelector<HTMLElement>(`[id="${id}-${focus}"]`)?.focus(); }, [id, focus]);
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (state === "saving" || !draft.title.trim()) return;
    const patch = patchOf(draft, !!goal.measure);
    if (!patch) { setState("invalid"); return; }
    setState("saving");
    unsaved.set(goal.id, draft);
    try { await onSave(patch); unsaved.delete(goal.id); onClose(); } catch { setState("failed"); }
  };
  const close = (): void => { unsaved.delete(goal.id); onClose(); };
  const field = (name: (typeof FIELDS)[number], maxLength: number): ReactNode => {
    const props = {
      id: `${id}-${name}`, maxLength, value: draft[name], readOnly: state === "saving",
      onChange: (event: ChangeEvent<HTMLInputElement> & ChangeEvent<HTMLTextAreaElement>) => { setDraft({ ...draft, [name]: event.target.value }); setState("open"); },
    };
    return (
      <label className="coach-form-field" data-field={name} htmlFor={props.id}>
        <span>{t(`coach.path.form.${name}`)}</span>
        {name === "why" || name === "outcome" ? <Textarea {...props} rows={2} /> : <TextInput {...props} {...(name === "from" || name === "to" ? { inputMode: "decimal" as const } : {})} />}
      </label>
    );
  };
  return (
    <form
      ref={form} className="coach-form" aria-label={goal.title} onSubmit={(event) => void save(event)}
      onKeyDown={(event) => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); close(); } }}
    >
      {field("title", 240)}{field("why", 1000)}{field("outcome", 1000)}
      {field("measure", 80)}{field("from", 16)}{field("to", 16)}{field("unit", 16)}
      <p className="standing-kicker">{t("coach.path.form.hint")}</p>
      {state === "invalid" && <StandingMishap>{t("coach.path.form.invalid")}</StandingMishap>}
      {state === "failed" && <StandingMishap>{t("coach.path.form.failed")}</StandingMishap>}
      <div className="standing-acts">
        <StandingAct type="submit" disabled={state === "saving" || !draft.title.trim()}>{t("coach.path.form.save")}</StandingAct>
        <StandingAct disabled={state === "saving"} onClick={close}>{t("coach.path.form.cancel")}</StandingAct>
      </div>
    </form>
  );
}
