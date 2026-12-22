import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { StandingAct, StandingMishap } from "@polyth/standing-chat/widgets";
import type { CoachUi } from "../parts.tsx";
import { t } from "../strings.ts";

export interface FactWords { text: string; avoid: string; since: string }
const FIELDS = [["text", 300], ["avoid", 200], ["since", 60]] as const;

/** One thing about the person: in their words, what to do because of it, since when. */
export function FactForm({ ui, label, value, onSave, onCancel, onForget }: {
  ui: CoachUi;
  label: string;
  value?: Partial<FactWords>;
  /** When it fails the words stay in the fields. */
  onSave(words: FactWords): Promise<unknown>;
  onCancel(): void;
  onForget?(): void;
}): ReactNode {
  const { TextInput, Textarea } = ui;
  const [words, setWords] = useState<FactWords>({ text: value?.text ?? "", avoid: value?.avoid ?? "", since: value?.since ?? "" });
  const [state, setState] = useState<"open" | "saving" | "failed">("open");
  const form = useRef<HTMLFormElement>(null);
  const id = useId();
  useEffect(() => {
    const field = form.current?.querySelector("textarea");
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  }, []);
  const save = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    const next = { text: words.text.trim(), avoid: words.avoid.trim(), since: words.since.trim() };
    if (!next.text || state === "saving") return;
    setState("saving");
    try { await onSave(next); } catch { setState("failed"); }
  };
  return (
    <form
      ref={form} className="coach-form coach-fact-form" aria-label={label} onSubmit={(event) => void save(event)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(); }
        if (event.key === "Enter" && !event.shiftKey && event.target instanceof HTMLTextAreaElement) { event.preventDefault(); void save(); }
      }}
    >
      {FIELDS.map(([name, maxLength]) => {
        const props = {
          id: `${id}-${name}`, maxLength, value: words[name], readOnly: state === "saving",
          onChange: (event: { target: { value: string } }) => { setWords({ ...words, [name]: event.target.value }); setState("open"); },
        };
        return (
          <label key={name} className="coach-form-field" htmlFor={props.id}>
            <span>{t(`coach.about.form.${name}`)}</span>
            {name === "since" ? <TextInput {...props} /> : <Textarea {...props} rows={name === "text" ? 2 : 1} />}
          </label>
        );
      })}
      {state === "failed" && <StandingMishap>{t("coach.about.form.failed")}</StandingMishap>}
      <div className="standing-acts">
        <StandingAct type="submit" disabled={state === "saving" || !words.text.trim()}>{t("coach.about.form.save")}</StandingAct>
        <StandingAct disabled={state === "saving"} onClick={onCancel}>{t("coach.about.form.cancel")}</StandingAct>
        {onForget && <StandingAct disabled={state === "saving"} onClick={onForget}>{t("coach.about.forget")}</StandingAct>}
      </div>
    </form>
  );
}
