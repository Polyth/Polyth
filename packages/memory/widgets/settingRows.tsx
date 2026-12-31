import { useId, type ReactNode } from "react";
import { NumberField, Row } from "../../../apps/web/src/components/settings/parts.tsx";
import { Toggle } from "./ui.tsx";

/** One settings line of the Memory pages: what it is, then its control. */
export function Setting({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <Row label={label} {...(hint ? { hint } : {})}>{children}</Row>;
}

export function NumberSetting({ label, hint, value, min, max, disabled, onCommit }: { label: string; hint?: string; value: number; min: number; max: number; disabled?: boolean; onCommit(value: number): void }) {
  return (
    <Setting label={label} {...(hint ? { hint } : {})}>
      <NumberField label={label} value={value} min={min} max={max} width="md" {...(disabled ? { disabled } : {})} onCommit={onCommit} />
    </Setting>
  );
}

/** An immediate on/off setting: the row names it, the switch carries it. */
export function ToggleSetting({ label, hint, itemId, checked, disabled, onChange }: { label: string; hint?: string; itemId?: string; checked: boolean; disabled?: boolean; onChange(next: boolean): void }) {
  const id = useId();
  return (
    <Row label={<span id={id}>{label}</span>} {...(hint ? { hint } : {})} {...(itemId ? { itemId } : {})}>
      <Toggle checked={checked} onChange={onChange} label={label} labelledBy={id} {...(disabled ? { disabled } : {})} />
    </Row>
  );
}
