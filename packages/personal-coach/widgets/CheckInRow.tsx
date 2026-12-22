// How the person is now, in the evening part of the day: energy, focus and a
// few words. The popover calls the same check-in the dashboard does.
import { useState } from "react";
import type { WebMenuTriggerProps } from "@polyth/web-sdk";
import { StandingAct } from "@polyth/standing-chat/widgets";
import type { CoachHomeDto } from "./api.ts";
import type { CoachClient } from "./client.ts";
import type { CoachUi } from "./parts.tsx";
import { capital } from "./stream/wording.ts";
import { t } from "./strings.ts";

const SCALE = [1, 2, 3, 4, 5] as const;

function Scale({ label, value, onPick }: { label: string; value: number | null; onPick(next: number): void }) {
  return (
    <div className="coach-scale">
      <span>{label}</span>
      <div role="radiogroup" aria-label={label}>
        {SCALE.map((option) => (
          <button
            key={option} type="button" role="radio" aria-checked={value === option} aria-label={t("coach.checkin.scaleValue", { label, value: option })}
            onClick={() => onPick(option)}
          ><i data-on={value !== null && option <= value ? "" : undefined} /></button>
        ))}
      </div>
    </div>
  );
}

export function CheckInRow({ client, ui, home, onSaved }: { client: CoachClient; ui: CoachUi; home: CoachHomeDto; onSaved?(): void }) {
  const { Menu, Button, TextInput } = ui;
  const saved = home.checkIn;
  const [open, setOpen] = useState(false);
  const [energy, setEnergy] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [failed, setFailed] = useState(false);

  const save = (): void => {
    if (energy === null || focus === null) return;
    setFailed(false);
    void client.checkIn(energy, focus, note.trim()).then(() => {
      const after = client.getSnapshot();
      if (after.busy.has("checkin")) return;
      if (after.error) { setFailed(true); return; }
      setOpen(false);
      onSaved?.();
    });
  };

  return (
    <Menu
      label={t("coach.checkin.title")} title={t("coach.stream.checkin.ask")} entries={[]} align="start" phonePresentation="popover" open={open}
      onOpenChange={(next: boolean) => {
        setOpen(next);
        if (next) { setEnergy(saved?.energy ?? null); setFocus(saved?.focus ?? null); setNote(""); setFailed(false); }
      }}
      renderContent={({ close }: { close: () => void }) => (
        <div className="coach-checkin-pop">
          <Scale label={t("coach.checkin.energy")} value={energy} onPick={setEnergy} />
          <Scale label={t("coach.checkin.focus")} value={focus} onPick={setFocus} />
          <TextInput
            aria-label={t("coach.stream.checkin.note")} placeholder={t("coach.stream.checkin.note")} maxLength={500} value={note}
            onChange={(event: { target: { value: string } }) => setNote(event.target.value)}
          />
          {failed && <p role="alert">{t("coach.stream.notDone")}</p>}
          <div>
            <Button variant="quiet" disabled={energy === null || focus === null} onClick={save}>{t("coach.day.save")}</Button>
            <Button variant="ghost" onClick={close}>{t("coach.day.cancel")}</Button>
          </div>
        </div>
      )}
    >
      {(trigger: WebMenuTriggerProps) => (
        <StandingAct {...trigger}>
          {saved && saved.kind !== "mood" ? capital(t("coach.stream.checkin.levels", { energy: saved.energy, focus: saved.focus })) : t("coach.stream.checkin.ask")}
        </StandingAct>
      )}
    </Menu>
  );
}
