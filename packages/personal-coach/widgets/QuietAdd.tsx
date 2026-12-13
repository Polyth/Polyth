import { useId, useState } from "react";
import type { CoachUi } from "./parts.tsx";
import { PlusGlyph } from "./glyphs.tsx";
import { PendingRows, usePendingAdds } from "./pendingAdds.tsx";
import { t } from "./strings.ts";

/**
 * `Add a …`: a quiet `+` row that becomes one inline field when activated. The
 * day, a goal list and a goal's steps all use it, so adding reads the same
 * everywhere; the pending row, the failure and the retry come from
 * `usePendingAdds`.
 */
export function QuietAdd({ ui, friendlyError, row, placeholder, submitLabel, failLabel, create, after, beforeSubmit, hint }: {
  ui: CoachUi;
  friendlyError(action: string, cause: unknown): string;
  /** The row's words, also the field's name. */
  row: string;
  placeholder: string;
  submitLabel: string;
  failLabel: string;
  create(title: string): Promise<unknown>;
  after?: () => unknown;
  /** Runs when a title is sent (a list that should show where it lands). */
  beforeSubmit?: () => void;
  hint?: string;
}) {
  const { TextInput, Button } = ui;
  const [open, setOpen] = useState(false);
  const adds = usePendingAdds(friendlyError);
  const id = useId();
  return <>
    {!open
      ? <button type="button" className="coach-day-row coach-day-add" onClick={() => setOpen(true)}>
          <span className="coach-day-mark" aria-hidden="true"><span className="coach-day-glyph coach-day-ink"><PlusGlyph size={18} /></span></span>
          <span className="coach-day-title">{row}</span>
        </button>
      : <form className="coach-day-row coach-day-inline coach-day-addform" onSubmit={(event) => {
          event.preventDefault();
          if (!adds.text.trim()) return;
          beforeSubmit?.();
          adds.submit(failLabel, create, after);
        }}>
          <TextInput
            {...{ id, maxLength: 240 }}
            autoFocus
            aria-label={row}
            placeholder={placeholder}
            value={adds.text}
            onChange={(event: { target: { value: string } }) => adds.setText(event.target.value)}
            onKeyDown={(event: { key: string }) => { if (event.key === "Escape") setOpen(false); }}
          />
          <Button type="submit" size="sm" variant="ghost" className="coach-day-act" disabled={!adds.text.trim()}>{submitLabel}</Button>
          <Button type="button" size="sm" variant="ghost" className="coach-day-act coach-day-act--dim" onClick={() => setOpen(false)}>{t("coach.day.cancel")}</Button>
        </form>}
    {open && hint && adds.text.trim() && <p className="coach-meta coach-day-line">{hint}</p>}
    <PendingRows items={adds.pending} ui={ui} onEdit={adds.edit} onDismiss={adds.dismiss} />
    {adds.error && <p className="coach-day-line" role="alert">{adds.error}</p>}
  </>;
}
