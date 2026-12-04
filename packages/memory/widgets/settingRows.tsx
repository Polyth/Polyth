import { useEffect, useId, useState, type ReactNode } from "react";
import { TextField, Toggle } from "./ui.tsx";

/** One settings line: what it is on the left, its control on the right; the
 *  control drops under the text in a narrow container. */
export function Setting({ label, hint, children, plain, narrow, labelId }: { label: string; hint?: string; children: ReactNode; plain?: boolean; narrow?: boolean; labelId?: string }) {
  const Tag = plain ? "div" : "label";
  return (
    <Tag className={hint ? "memory-setting memory-setting--hinted" : "memory-setting"}>
      <span className="memory-setting-copy">
        <span className="memory-setting-label" {...(labelId ? { id: labelId } : {})}>{label}</span>
        {hint && <span className="memory-setting-hint ui-meta">{hint}</span>}
      </span>
      <span className={narrow ? "memory-setting-control memory-setting-control--narrow" : "memory-setting-control"}>{children}</span>
    </Tag>
  );
}

/** A number that is saved once: on Enter or when the field is left, not on
 *  every digit typed. */
export function NumberSetting({ label, hint, value, min, max, disabled, onCommit }: { label: string; hint?: string; value: number; min: number; max: number; disabled?: boolean; onCommit(value: number): void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const next = Math.max(min, Math.min(max, Math.round(Number(draft)) || min));
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <Setting label={label} {...(hint ? { hint } : {})} narrow>
      <TextField type="number" inputMode="numeric" className="memory-number" value={draft} onChange={setDraft} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") commit(); }} {...(disabled ? { disabled } : {})} />
    </Setting>
  );
}

/** An immediate on/off setting: the row names it, the switch carries it. */
export function ToggleSetting({ label, hint, checked, disabled, onChange }: { label: string; hint?: string; checked: boolean; disabled?: boolean; onChange(next: boolean): void }) {
  const id = useId();
  return (
    <Setting plain label={label} labelId={id} {...(hint ? { hint } : {})}>
      <Toggle checked={checked} onChange={onChange} label={label} labelledBy={id} {...(disabled ? { disabled } : {})} />
    </Setting>
  );
}
