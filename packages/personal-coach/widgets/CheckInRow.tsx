import { useState } from "react";
import type { WebMenuTriggerProps } from "@polyth/web-sdk";
import type { CoachHomeDto } from "./api.ts";
import type { CoachClient } from "./client.ts";
import { HeartPulseGlyph } from "./glyphs.tsx";
import type { CoachUi } from "./parts.tsx";
import { t } from "./strings.ts";

const SCALE = [1, 2, 3, 4, 5] as const;

function Scale({ label, value, onPick }: { label: string; value: number | null; onPick(next: number): void }) {
  return <div className="coach-scale-block">
    <span className="coach-scale-name">{label}</span>
    <div className="coach-scale-dots" role="radiogroup" aria-label={label}>
      {SCALE.map((option) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={value === option}
          aria-label={t("coach.checkin.scaleValue", { label, value: option })}
          className="coach-scale-dot"
          onClick={() => onPick(option)}
        ><span className="coach-scale-ring" data-on={value !== null && option <= value ? "" : undefined} /></button>
      ))}
    </div>
  </div>;
}

/** The quiet `How are you right now?` row; the popover calls the existing check-in action. */
export function CheckInRow({ client, ui, home }: { client: CoachClient; ui: CoachUi; home: CoachHomeDto }) {
  const { Menu, Button, TextInput } = ui;
  const saved = home.checkIn;
  const [open, setOpen] = useState(false);
  const [energy, setEnergy] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [failed, setFailed] = useState(false);
  const label = saved ? t("coach.checkin.recorded", { energy: saved.energy, focus: saved.focus }) : t("coach.day.howAreYou");

  const save = () => {
    if (energy === null || focus === null) return;
    setFailed(false);
    void client.checkIn(energy, focus, note.trim()).then(() => {
      if (client.getSnapshot().busy.has("checkin")) return;
      if (client.getSnapshot().error) { setFailed(true); return; }
      setOpen(false);
    });
  };

  return <Menu
    label={t("coach.checkin.title")}
    title={t("coach.checkin.prompt")}
    entries={[]}
    align="start"
    phonePresentation="popover"
    open={open}
    onOpenChange={(next: boolean) => {
      setOpen(next);
      if (next) { setEnergy(saved?.energy ?? null); setFocus(saved?.focus ?? null); setNote(""); setFailed(false); }
    }}
    renderContent={({ close }: { close: () => void }) => <div className="personal-coach-root coach-checkin-pop">
      <Scale label={t("coach.checkin.energy")} value={energy} onPick={setEnergy} />
      <Scale label={t("coach.checkin.focus")} value={focus} onPick={setFocus} />
      <TextInput
        className="coach-checkin-note"
        aria-label={t("coach.day.checkinNote")}
        placeholder={t("coach.day.checkinNote")}
        maxLength={500}
        value={note}
        onChange={(event: { target: { value: string } }) => setNote(event.target.value)}
      />
      {failed && <p className="coach-day-line" role="alert">{t("coach.day.checkinFailed")}</p>}
      <div className="coach-day-acts">
        <Button type="button" size="sm" variant="ghost" className="coach-day-act" disabled={energy === null || focus === null} onClick={save}>{t("coach.checkin.save")}</Button>
        <Button type="button" size="sm" variant="ghost" className="coach-day-act coach-day-act--dim" onClick={close}>{t("coach.day.cancel")}</Button>
      </div>
    </div>}
  >
    {(trigger: WebMenuTriggerProps) => (
      <button {...trigger} type="button" className="coach-day-row coach-day-add coach-day-checkin">
        <span className="coach-day-mark" aria-hidden="true"><span className="coach-day-glyph coach-day-ink"><HeartPulseGlyph size={16} /></span></span>
        <span className="coach-day-title">{label}</span>
      </button>
    )}
  </Menu>;
}
