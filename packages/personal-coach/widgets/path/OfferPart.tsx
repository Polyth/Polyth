import { useState, type ReactNode } from "react";
import { StandingMishap, StandingOffer } from "@polyth/standing-chat/widgets";
import type { CoachProposalDto } from "../api.ts";
import { coachLocalDateKey } from "../coachTime.ts";
import { useLabels } from "../MeasureChart.tsx";
import type { CoachPageProps } from "../pages.ts";
import { practiceChangeLines, rhythmText } from "../practiceText.ts";
import { t } from "../strings.ts";
import type { PathState } from "./usePath.ts";

const words = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** What the coach has suggested and nobody has answered yet. Answered, it stays as one line until the page is left. */
export function OfferPart({ proposal, answered, path, timeZone, props, onAnswered }: {
  proposal: CoachProposalDto;
  answered?: "accepted" | "rejected";
  path: PathState;
  timeZone: string;
  props: CoachPageProps;
  onAnswered(proposal: CoachProposalDto, how: "accepted" | "rejected"): void;
}): ReactNode {
  const { Button } = props.ui;
  const labels = useLabels();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { payload, type } = proposal;
  const title = words(payload[type === "plan-change" ? "summary" : "title"]) || t("coach.path.offer");
  const at = [payload.dueAt, payload.plannedFor].find((value): value is number => typeof value === "number");
  // Said in words, never as raw data: an answer needs to know what it changes.
  const what = type === "routine" ? rhythmText(payload) : type === "goal" ? words(payload.desiredOutcome) : type === "commitment" ? (at === undefined ? t("coach.path.offer.noDate") : labels.heading(coachLocalDateKey(at, timeZone))) : "";
  const changes = type === "routine-change" ? practiceChangeLines(payload) : [];
  const decide = async (how: "accepted" | "rejected"): Promise<void> => {
    setBusy(true); setFailed(false);
    try {
      await path.run(async () => {
        await (how === "accepted" ? props.api.acceptProposal(proposal.id) : props.api.rejectProposal(proposal.id));
        onAnswered(proposal, how);
      });
    } catch { setFailed(true); } finally { setBusy(false); }
  };
  return (
    <StandingOffer
      label={`${t("coach.path.offer")}: ${title}`} kicker={t("coach.path.offer")} title={title}
      {...(proposal.reason ? { note: proposal.reason } : {})} {...(answered ? { outcome: t(`coach.path.offer.${answered}`) } : {})}
      actions={!answered && (
        <>
          <Button variant="quiet" disabled={busy} onClick={() => void decide("accepted")}>{t("coach.path.offer.accept")}</Button>
          <Button variant="ghost" disabled={busy} onClick={() => props.write({ text: t("coach.path.aboutOffer", { title }) })}>{t("coach.path.discuss")}</Button>
          <Button variant="ghost" disabled={busy} onClick={() => void decide("rejected")}>{t("coach.path.offer.reject")}</Button>
        </>
      )}
    >
      {!answered && what && <p className="standing-note">{what}</p>}
      {!answered && !!changes.length && <ul className="coach-changes">{changes.map((line) => <li key={line}>{line}</li>)}</ul>}
      {failed && <StandingMishap>{t("coach.path.failed")}</StandingMishap>}
    </StandingOffer>
  );
}
