// «How did it go?»: the end state of the run view. The result is recorded
// before anything is asked; everything below the headline is optional and each
// answer is saved on its own (PATCH), so leaving at any point loses nothing.
import { useEffect, useRef, useState } from "react";
import type { CoachApi, CoachFeel, CoachResultResponse, CoachWeekDayDto } from "./api.ts";
import { WeekStrip } from "./CoachCard.tsx";
import { CheckGlyph } from "./glyphs.tsx";
import type { CoachUi } from "./parts.tsx";
import { amountText, headlineText, offerProposal, offerReason } from "./runCopy.ts";
import { formatNumber, nudge, parseDecimal } from "./runModel.ts";
import { t } from "./strings.ts";

const FEELS: readonly CoachFeel[] = ["easy", "ok", "hard"];
const DEBOUNCE_MS = 600;

export type FinishStatus = "saving" | "saved" | "error";

export interface FinishPill { kind: "done" | "partial" | "easy"; minutes: number; done: number; total: number }

/** Seven days of the response's week as the Today strip draws them (an easy day is a day done). */
const stripDays = (week: NonNullable<CoachResultResponse["week"]>): CoachWeekDayDto[] => week.map((day) => ({
  dateKey: day.date,
  weekday: new Date(`${day.date}T12:00:00Z`).getUTCDay(),
  due: 0, done: 0,
  status: day.state === "easy" ? "done" : day.state,
}));

interface Answered { text: string }

export function FinishView({ api, ui, title, pill, status, response, onResponse, onRetry, onClose, onUndo, onDiscuss, say }: {
  api: Pick<CoachApi, "updateResult" | "answerOffer" | "deleteResult">;
  ui: CoachUi;
  title: string;
  pill: FinishPill;
  status: FinishStatus;
  response: CoachResultResponse | null;
  onResponse(next: CoachResultResponse): void;
  onRetry(): void;
  onClose(): void;
  onUndo(): void;
  onDiscuss?: (summary: { feel?: CoachFeel; note?: string }) => void;
  say(text: string): void;
}) {
  const { Button, Textarea } = ui;
  const result = response?.result;
  const field = result?.measureField;
  const [note, setNote] = useState("");
  const noteSaved = useRef("");
  const [measureOpen, setMeasureOpen] = useState(false);
  const [measureText, setMeasureText] = useState("");
  const [answered, setAnswered] = useState<Answered | null>(null);
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const id = result?.id;
  useEffect(() => { alive.current = true; return () => { alive.current = false; if (timer.current) clearTimeout(timer.current); }; }, []);
  // The first response seeds the optional fields once.
  const seeded = useRef<string | null>(null);
  useEffect(() => {
    if (!result || seeded.current === result.id) return;
    seeded.current = result.id;
    setNote(result.note ?? ""); noteSaved.current = result.note ?? "";
    const f = result.measureField;
    setMeasureOpen(!!f?.expanded || result.measure !== undefined);
    const shown = result.measure?.value ?? f?.last ?? f?.baseline;
    setMeasureText(shown === undefined ? "" : formatNumber(shown));
  }, [result]);

  const patch = async (body: Parameters<CoachApi["updateResult"]>[1]): Promise<CoachResultResponse | null> => {
    if (!id) return null;
    try {
      const next = await api.updateResult(id, body);
      if (alive.current) { onResponse(next); setLine(""); }
      return next;
    } catch {
      if (alive.current) setLine(t("coach.run.saveFailed"));
      return null;
    }
  };

  const pickFeel = (feel: CoachFeel) => { void patch({ feel: result?.feel === feel ? null : feel }); };
  const queueMeasure = (text: string) => {
    setMeasureText(text);
    if (timer.current) clearTimeout(timer.current);
    const value = parseDecimal(text);
    if (value === null) return;
    timer.current = setTimeout(() => { timer.current = null; void patch({ measureValue: value }); }, DEBOUNCE_MS);
  };
  const stepMeasure = (direction: 1 | -1) => {
    const current = parseDecimal(measureText) ?? field?.last ?? field?.baseline ?? 0;
    queueMeasure(formatNumber(nudge(current, direction)));
  };
  const removeMeasure = () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const f = result?.measureField;
    setMeasureText(f?.last === undefined ? (f ? formatNumber(f.baseline) : "") : formatNumber(f.last));
    if (!f?.expanded) setMeasureOpen(false);
    if (result?.measure) void patch({ measureValue: null });
  };
  const saveNote = () => {
    const trimmed = note.trim();
    if (trimmed === noteSaved.current) return;
    noteSaved.current = trimmed;
    void patch({ note: trimmed || null });
  };

  const offer = response?.reply.offer;
  const answer = async (accept: boolean) => {
    if (!id || !offer || busy) return;
    setBusy(true);
    try {
      const next = await api.answerOffer(id, accept
        ? { accept: true, ...(offer.stepIndex !== undefined ? { stepIndex: offer.stepIndex } : {}), to: offer.to }
        : { accept: false });
      if (!alive.current) return;
      onResponse(next);
      setAnswered({ text: accept
        ? t("coach.run.offer.applied", { title: offer.title, to: amountText(offer.to) })
        : t("coach.run.offer.later") });
    } catch (cause) {
      if (!alive.current) return;
      const status = (cause as { status?: number }).status;
      if (status === 409) {
        // The plan moved on: the server's fresh reply, or a recompute through a no-op patch.
        const fresh = (cause as { reply?: CoachResultResponse["reply"] }).reply;
        if (fresh && response) onResponse({ ...response, reply: fresh }); else await patch({});
        setLine(t("coach.run.offer.changed"));
      } else setLine(t("coach.run.offer.failed"));
    } finally { if (alive.current) setBusy(false); }
  };

  const undo = async () => {
    if (!id || busy) { onUndo(); return; }
    setBusy(true);
    try { await api.deleteResult(id); if (alive.current) onUndo(); }
    catch { if (alive.current) { setLine(t("coach.run.saveFailed")); say(t("coach.run.saveFailed")); } }
    finally { if (alive.current) setBusy(false); }
  };

  const pillText = pill.kind === "partial" ? t("coach.run.pillPartial", { done: pill.done, total: pill.total })
    : pill.kind === "easy" ? t("coach.run.pillEasy")
    : pill.minutes >= 1 ? t("coach.run.minutes", { n: pill.minutes }) : t("coach.run.done");

  const showOffer = !!offer && !answered;
  return <section className="coach-run coach-run--finish" aria-label={title} aria-busy={status === "saving" || undefined}>
    <div className="coach-run-finish">
      <span className="coach-run-pill" data-kind={pill.kind}>
        {pill.kind === "done" && <CheckGlyph size={14} />}{pillText}
      </span>
      <h2 className="coach-run-finish-title">{pill.kind === "partial" ? t("coach.run.recorded") : t("coach.run.doneTitle")}</h2>

      {status === "error" && <div className="coach-run-failed" role="alert">
        <p>{t("coach.run.saveFailed")}</p>
        <Button type="button" variant="primary" onClick={onRetry}>{t("coach.run.retry")}</Button>
      </div>}

      {status === "saving" && <p className="coach-run-quiet" role="status">{t("coach.day.loading")}</p>}

      {response && <>
        <p className="coach-run-headline">{headlineText(response.reply.headline)}</p>

        <h3 className="coach-intake-sub">{t("coach.run.howWas")}</h3>
        <div className="coach-run-feels" role="group" aria-label={t("coach.run.howWas")}>
          {FEELS.map((feel) => (
            <button key={feel} type="button" className="coach-run-chip" aria-pressed={result?.feel === feel} onClick={() => pickFeel(feel)}>
              {t(`coach.run.feel.${feel}`)}
            </button>
          ))}
        </div>

        {field && (measureOpen
          ? <div className="coach-run-measure">
              <span className="coach-run-measure-label" id={`m-${id}`}>{field.label}{field.unit ? `, ${field.unit}` : ""}</span>
              <div className="coach-run-stepper">
                <button type="button" className="coach-run-step" aria-label={t("coach.run.decrease")} onClick={() => stepMeasure(-1)}>−</button>
                <input
                  className="coach-run-input" inputMode="decimal" aria-labelledby={`m-${id}`} value={measureText}
                  onChange={(event) => queueMeasure(event.target.value)}
                />
                <button type="button" className="coach-run-step" aria-label={t("coach.run.increase")} onClick={() => stepMeasure(1)}>+</button>
              </div>
              <span className="coach-run-quiet">
                {field.last !== undefined
                  ? t("coach.run.lastTime", { value: formatNumber(field.last) })
                  : t("coach.run.startGoal", { baseline: formatNumber(field.baseline), target: formatNumber(field.target) })}
              </span>
              <button type="button" className="coach-run-text" onClick={removeMeasure}>{t("coach.run.remove")}</button>
            </div>
          : <button type="button" className="coach-run-text coach-run-record" onClick={() => setMeasureOpen(true)}>
              {t("coach.run.record", { label: field.label })}
            </button>)}

        <Textarea
          aria-label={t("coach.run.notePlaceholder")} placeholder={t("coach.run.notePlaceholder")}
          rows={2} maxLength={280} value={note}
          onChange={(event: { target: { value: string } }) => setNote(event.target.value)}
          onBlur={saveNote}
          onKeyDown={(event: { key: string; shiftKey: boolean; preventDefault(): void; currentTarget: { blur(): void } }) => {
            if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.currentTarget.blur(); }
          }}
        />

        {(showOffer || answered) && <div className="coach-run-coach">
          <span className="coach-run-avatar" aria-hidden="true">{t("coach.run.coachInitial")}</span>
          <div className="coach-run-coach-body">
            <strong>{t("coach.run.coachName")}</strong>
            {showOffer
              ? <>
                  <p>{offerReason(offer!)} {offerProposal(offer!)}</p>
                  <div className="coach-run-offer">
                    <Button type="button" variant="ghost" className="coach-run-soft" disabled={busy} onClick={() => void answer(true)}>
                      {t(offer!.direction === "up" ? "coach.run.offer.yesUp" : "coach.run.offer.yesDown")}
                    </Button>
                    <Button type="button" variant="ghost" disabled={busy} onClick={() => void answer(false)}>{t("coach.run.offer.notYet")}</Button>
                  </div>
                </>
              : <p>{answered!.text}</p>}
          </div>
        </div>}

        {response.week && response.week.length > 0 && <WeekStrip week={stripDays(response.week)} />}

        {line && <p className="coach-run-quiet" role="status">{line}</p>}

        <div className="coach-run-finish-actions">
          <Button type="button" variant="primary" disabled={busy} onClick={onClose}>{t("coach.run.finish")}</Button>
          {onDiscuss && <button type="button" className="coach-run-text" onClick={() => onDiscuss({
            ...(result?.feel ? { feel: result.feel } : {}), ...(note.trim() ? { note: note.trim() } : {}),
          })}>{t("coach.run.discuss")}</button>}
          <button type="button" className="coach-run-text coach-run-undo" disabled={busy} onClick={() => void undo()}>{t("coach.run.undo")}</button>
        </div>
      </>}
    </div>
  </section>;
}
