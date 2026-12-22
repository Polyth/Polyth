// Про мене: everything the coach knows, so that it can be trusted, corrected and taken back.
import { useId, useState, type ReactNode } from "react";
import { StandingAct, StandingFold, StandingLine, StandingLines, StandingLink, StandingMishap, StandingTopic, StandingWait } from "@polyth/standing-chat/widgets";
import { FactForm } from "./about/FactForm.tsx";
import { Fact, Forgotten } from "./about/Fact.tsx";
import { useAbout } from "./about/useAbout.ts";
import type { CoachAboutFactDto, CoachAboutTopic } from "./aboutApi.ts";
import { ABOUT_ORDER, aboutParts } from "./aboutModel.ts";
import { useLabels } from "./MeasureChart.tsx";
import type { CoachPageProps } from "./pages.ts";
import { PlusIcon } from "./pieceIcons.ts";
import { liftText, waitsText } from "./path/waits.ts";
import { useCoach } from "./store.ts";
import { t } from "./strings.ts";

const place = ({ topic, state }: CoachAboutFactDto): string => (state === "past" ? "past" : topic);

export function AboutPage(props: CoachPageProps): ReactNode {
  const { api, ui, ask, release } = props;
  const { Menu } = ui;
  const state = useAbout(props);
  const { about } = state;
  const { home } = useCoach(props.client);
  const labels = useLabels();
  const timeZone = home?.profile.timeZone || "UTC";
  const [told, setTold] = useState(false);
  const more = useId();
  /** Forgotten here: their place is kept, with the way back. */
  const [gone, setGone] = useState<ReadonlyArray<{ fact: CoachAboutFactDto; after?: string }>>([]);
  const [adding, setAdding] = useState<CoachAboutTopic | null>(null);
  const [failed, setFailed] = useState<"topic" | "choice" | null>(null);
  const [busy, setBusy] = useState(false);
  const held = home?.held ?? [];

  if (!about) {
    return state.failed
      ? <StandingMishap actions={<StandingAct onClick={() => void state.reload()}>{t("coach.about.retry")}</StandingAct>}>{t("coach.about.loadFailed")}</StandingMishap>
      : <div aria-busy="true"><StandingWait lines={6} /></div>;
  }
  const parts = aboutParts(about);
  const back = async (fact: CoachAboutFactDto): Promise<void> => {
    await state.run(async () => {
      await api.about.restore(fact);
      setGone((now) => now.filter((item) => item.fact.id !== fact.id));
    });
  };
  const set = async (where: "topic" | "choice", work: () => Promise<unknown>): Promise<void> => {
    if (busy) return;
    setBusy(true); setFailed(null);
    try { await state.run(work); } catch { setFailed(where); } finally { setBusy(false); }
  };
  const list = (facts: readonly CoachAboutFactDto[], where: readonly string[], named = false): ReactNode => {
    const shown = facts.map((fact) => ({ fact, forgotten: false }));
    // Each stands where the forgotten words stood: after the line that was above them.
    for (const { fact, after } of gone) {
      if (!where.includes(place(fact)) || facts.some(({ id }) => id === fact.id)) continue;
      const above = shown.findIndex((item) => item.fact.id === after);
      shown.splice(after && above < 0 ? shown.length : above + 1, 0, { fact, forgotten: true });
    }
    return shown.length > 0 && (
      <ul className="coach-facts">
        {shown.map(({ fact, forgotten }, index) => (forgotten
          ? <Forgotten key={fact.id} fact={fact} onBack={() => back(fact)} />
          : <Fact key={fact.id} fact={fact} named={named} state={state} timeZone={timeZone} props={props} onForgot={(item) => setGone((now) => [...now, { fact: item, ...(index ? { after: shown[index - 1]!.fact.id } : {}) }])} />))}
      </ul>
    );
  };
  const guards = about.topics.filter(({ guard }) => guard).map(({ topic }) => topic);
  const others = ABOUT_ORDER.filter((topic) => !guards.includes(topic));
  const past = [...parts.past, ...gone.filter(({ fact }) => fact.state === "past")];
  const keptList = list(parts.kept, guards, true);
  const name = (topic: CoachAboutTopic): string => t(`coach.about.topic.${topic}`);
  const empty = !keptList && !parts.topics.length && !past.length && !gone.length && !held.length;
  return (
    <>
      <div className="standing-said">
        <p>{t("coach.about.privacy")}</p>
        <StandingLink aria-expanded={told} aria-controls={told ? more : undefined} onClick={() => setTold(!told)}>{t("coach.about.privacyMore")}</StandingLink>
        {told && <p id={more} className="coach-about-told">{t("coach.about.privacyTold")}</p>}
      </div>

      {empty && <p className="standing-note">{t("coach.about.empty")}</p>}

      {(keptList || held.length > 0) && (
        <StandingTopic title={t("coach.about.kept")}>
          {keptList}
          {held.length > 0 && (
            <StandingLines label={t("coach.about.held")}>
              {held.map(({ id, title, ...why }) => (
                <StandingLine key={id} name={title} action={<StandingAct aria-label={`${liftText(why, "coach.path.practice.better")}: ${title}`} onClick={() => release(id)}>{liftText(why, "coach.path.practice.better")}</StandingAct>}>
                  {waitsText(why, home?.date ?? "", labels.date)}
                </StandingLine>
              ))}
            </StandingLines>
          )}
        </StandingTopic>
      )}

      {others.map((topic) => {
        const facts = list(parts.topics.find((item) => item.topic === topic)?.facts ?? [], [topic]);
        return facts && <StandingTopic key={topic} title={name(topic)}>{facts}</StandingTopic>;
      })}

      {past.length > 0 && <StandingFold title={t("coach.about.past")} quiet>{list(parts.past, ["past"], true)}</StandingFold>}

      {adding ? (
        <StandingTopic title={name(adding)}>
          <FactForm
            key={adding} ui={ui} label={name(adding)} onCancel={() => setAdding(null)}
            onSave={async ({ text, avoid, since }) => {
              await state.run(() => api.about.add({ topic: adding, text, ...(avoid ? { avoid } : {}), ...(since ? { since } : {}) }));
              setAdding(null);
            }}
          />
        </StandingTopic>
      ) : (
        <div className="standing-acts coach-about-add">
          <Menu label={t("coach.about.add")} title={t("coach.about.addTo")} align="start" entries={ABOUT_ORDER.map((topic) => ({ id: topic, label: name(topic), onSelect: () => setAdding(topic) }))}>
            {(trigger) => <StandingAct {...trigger} icon={PlusIcon}>{t("coach.about.add")}</StandingAct>}
          </Menu>
        </div>
      )}

      {parts.untold.length > 0 && (
        <StandingTopic title={t("coach.about.untold")}>
          <p className="standing-note">{t("coach.about.untoldHint")}</p>
          <div className="coach-untold">
            {parts.untold.map((topic) => <StandingAct key={topic} icon={PlusIcon} aria-label={t("coach.about.askMe", { topic: name(topic) })} onClick={() => ask(topic)}>{name(topic)}</StandingAct>)}
          </div>
        </StandingTopic>
      )}

      {(parts.closed.length > 0 || failed === "topic") && (
        <StandingTopic title={t("coach.about.closed")}>
          <StandingLines>
            {parts.closed.map(({ topic, state: how }) => (
              <StandingLine
                key={topic} name={name(topic)}
                action={<StandingAct disabled={busy} aria-label={`${t("coach.about.mayAsk")}: ${name(topic)}`} onClick={() => void set("topic", () => api.about.setTopic(topic, "open"))}>{t("coach.about.mayAsk")}</StandingAct>}
              >{t(how === "nothing" ? "coach.about.nothing" : "coach.about.never")}</StandingLine>
            ))}
          </StandingLines>
          {failed === "topic" && <StandingMishap>{t("coach.about.failed")}</StandingMishap>}
        </StandingTopic>
      )}

      <StandingTopic title={t("coach.about.choice")}>
        <div className="coach-choice" role="group" aria-label={t("coach.about.choice")}>
          {(["ask", "always"] as const).map((how) => (
            <button
              key={how} type="button" className="standing-reply" aria-pressed={about.keepSensitive === how} disabled={busy}
              onClick={() => { if (about.keepSensitive !== how) void set("choice", () => api.about.choose(how)); }}
            >{t(`coach.about.choice.${how}`)}</button>
          ))}
        </div>
        {failed === "choice" && <StandingMishap>{t("coach.about.failed")}</StandingMishap>}
      </StandingTopic>
    </>
  );
}
