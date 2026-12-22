import { useRef, useState, type ReactNode } from "react";
import type { WebMenuEntry } from "@polyth/web-sdk";
import { dayOf } from "@polyth/standing-chat";
import { StandingAct, StandingLink, StandingMishap } from "@polyth/standing-chat/widgets";
import type { CoachAboutFactDto } from "../aboutApi.ts";
import { factWords, wasSaid } from "../aboutModel.ts";
import { useLabels } from "../MeasureChart.tsx";
import type { CoachPageProps } from "../pages.ts";
import { More } from "../path/More.tsx";
import { t } from "../strings.ts";
import { useFocusBack } from "../useFocusBack.ts";
import { FactForm } from "./FactForm.tsx";
import type { AboutState } from "./useAbout.ts";

/** One thing the coach knows, with where it comes from and the ways to correct it. */
export function Fact({ fact, named, state, timeZone, props, onForgot }: {
  fact: CoachAboutFactDto;
  /** Its topic is said beside it: the heading above holds several. */
  named?: boolean;
  state: AboutState;
  timeZone: string;
  props: CoachPageProps;
  onForgot(fact: CoachAboutFactDto): void;
}): ReactNode {
  const labels = useLabels();
  const { api, ui } = props;
  const line = useRef<HTMLLIElement>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const words = factWords(fact);
  const day = dayOf(fact.createdAt, timeZone);
  const noted = t("coach.about.noted", { date: labels.date(day) });

  const run = async (work: () => Promise<unknown>): Promise<void> => {
    if (busy) return;
    setBusy(true); setFailed(false);
    try { await state.run(work); } catch { setFailed(true); } finally { setBusy(false); }
  };
  const focusBack = useFocusBack(() => line.current);
  const close = (): void => { focusBack(); setEditing(false); };
  const forget = (): void => {
    setEditing(false);
    void run(async () => {
      await (fact.state === "asked" ? api.about.answer(fact.id, { keep: false }) : api.about.forget(fact.id));
      onForgot(fact);
    });
  };
  if (editing) {
    return (
      <li>
        <FactForm
          ui={ui} label={words} value={fact} onCancel={close} onForget={forget}
          onSave={async (next) => { await state.run(() => api.about.edit(fact.id, next)); close(); }}
        />
      </li>
    );
  }
  const entries: WebMenuEntry[] = [
    { id: "edit", label: t("coach.about.edit"), onSelect: () => setEditing(true) },
    fact.state === "past"
      ? { id: "again", label: t("coach.about.again"), onSelect: () => void run(() => api.about.edit(fact.id, { state: "now" })) }
      : { id: "past", label: t("coach.about.over"), onSelect: () => void run(() => api.about.edit(fact.id, { state: "past" })) },
    { id: "forget", label: t("coach.about.forget"), onSelect: forget },
  ];
  const asked = fact.state === "asked";
  return (
    <li ref={line} className="coach-fact" data-past={fact.state === "past" || undefined} tabIndex={-1} aria-label={words}>
      <div>
        {/* A tap on the words is the short way to the same field the menu opens. */}
        <p className="coach-fact-words" onClick={() => { if (!asked && !getSelection()?.toString()) setEditing(true); }}>{words}</p>
        {fact.avoid && <p className="coach-fact-avoid">{fact.avoid}</p>}
        <p className="coach-fact-from">
          {named && <span>{t(`coach.about.topic.${fact.topic}`)}</span>}
          {wasSaid(fact) ? <StandingLink onClick={() => props.open({ day })}>{noted}</StandingLink> : <span>{noted}</span>}
        </p>
        {asked && (
          <div className="coach-fact-asked" role="group" aria-label={`${t("coach.about.keep")} ${words}`}>
            <span>{t("coach.about.keep")}</span>
            <button type="button" className="standing-reply" disabled={busy} onClick={() => void run(() => api.about.answer(fact.id, { keep: true }))}>{t("coach.about.yes")}</button>
            <button type="button" className="standing-reply" disabled={busy} onClick={forget}>{t("coach.about.no")}</button>
          </div>
        )}
        {failed && <StandingMishap>{t("coach.about.failed")}</StandingMishap>}
      </div>
      {!asked && <More ui={ui} label={t("coach.about.more", { words })} title={words} entries={entries} disabled={busy} />}
    </li>
  );
}

/** In the place of what was forgotten, until the page is left. */
export function Forgotten({ fact, onBack }: { fact: CoachAboutFactDto; onBack(): Promise<unknown> }): ReactNode {
  const [state, setState] = useState<"open" | "busy" | "failed">("open");
  return (
    <li className="coach-fact" role="status">
      <div>
        <p className="coach-fact-avoid"><b>{t("coach.about.forgotten")}</b>{wasSaid(fact) && ` ${t("coach.about.forgottenSaid")}`}</p>
        <div className="standing-acts">
          <StandingAct disabled={state === "busy"} onClick={() => { setState("busy"); onBack().catch(() => setState("failed")); }}>{t("coach.about.back")}</StandingAct>
        </div>
        {state === "failed" && <StandingMishap>{t("coach.about.failed")}</StandingMishap>}
      </div>
    </li>
  );
}
