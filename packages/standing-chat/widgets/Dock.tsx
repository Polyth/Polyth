// Under the stream: the way to its end, the way back from a jump, what is
// asked of the person and the field they write in.
import { useState } from "react";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import LeanComposer, { type LeanComposerProps } from "../../../apps/web/src/components/LeanComposer.tsx";
import QuestionPrompt from "../../../apps/web/src/components/QuestionCards.tsx";
import SlotHost from "../../../apps/web/src/components/slots/SlotHost.ts";
import { ArrowDownIcon, ArrowUpIcon, BackIcon, Icon } from "../../../apps/web/src/components/ui/index.ts";
import { StandingActions } from "./actions.tsx";
import type { StandingProps } from "./types.ts";

/** Where the reader is after a jump, and how they get back. */
export interface StandingAway {
  label: string;
  onBack(): void;
  /** The day they were brought to. */
  date: string;
  /** Among what was found: its number from the newest, how many there are, and the way to its neighbours. */
  among?: { number: number; total: number | null; earlier: (() => void) | null; later: (() => void) | null };
}

export function StandingDock({ latest, news, onLatest, away, talk, cards, input, entryActions }: Pick<StandingProps, "talk" | "cards" | "entryActions"> & {
  /** The end is out of view and the reader may want it. */
  latest: boolean;
  /** What has come there meanwhile. */
  news: number;
  onLatest(): void;
  away: StandingAway | null;
  input: LeanComposerProps;
}) {
  // While one reads up the field is only its name and the microphone. It is the
  // same field: a touch opens it with the keyboard, and one press speaks.
  const [writes, setWrites] = useState(false);
  const reads = latest || !!away;
  const folded = reads && !writes && !input.value.trim() && !input.files?.value.length && !input.chip && !talk.questions.length;
  return (
    <div className="standing-dock">
      {latest && !away && (
        <div className="standing-latest">
          {news > 0 && <span>{tr("standing.newBelow", { count: news })}</span>}
          <button type="button" className="jump-latest" aria-label={tr("standing.toLatest")} title={tr("standing.toLatest")} onClick={onLatest}>
            <Icon icon={ArrowDownIcon} size="md" />
          </button>
        </div>
      )}
      <div className="standing-column">
        {away && (
          <div className="standing-return" role="group" aria-label={tr("standing.place")}>
            <button type="button" onClick={away.onBack}><Icon icon={BackIcon} size="md" /><span>{away.label}</span></button>
            <span className="standing-return-place" aria-live="polite">
              {away.among?.total != null && <b>{tr("standing.among", { number: away.among.number, total: away.among.total })}</b>}
              <span>{away.date}</span>
            </span>
            {away.among && (
              <>
                <button type="button" aria-label={tr("standing.earlierMatch")} title={tr("standing.earlierMatch")} disabled={!away.among.earlier} onClick={away.among.earlier ?? undefined}><Icon icon={ArrowUpIcon} size="md" /></button>
                <button type="button" aria-label={tr("standing.laterMatch")} title={tr("standing.laterMatch")} disabled={!away.among.later} onClick={away.among.later ?? undefined}><Icon icon={ArrowDownIcon} size="md" /></button>
              </>
            )}
          </div>
        )}
        {!!talk.permissions.length && <SlotHost slot="session.permission.requests" context={{ sessionId: talk.sessionId, requestIds: talk.permissions }} />}
        {talk.sessionId && talk.questions.map((question) => <QuestionPrompt key={question.id} m={question} sessionId={talk.sessionId!} />)}
        {cards}
        <div
          className="standing-compose" data-folded={folded || undefined}
          onFocus={(event) => { if (event.target.matches("textarea")) setWrites(true); }}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setWrites(false); }}
          // Not on the way down: what is pressed must not move from under the finger.
          onClick={() => setWrites(true)}
        >
          <LeanComposer {...input} {...(folded ? { placeholder: tr("standing.write") } : {})} voice />
          <StandingActions {...(entryActions ? { more: entryActions } : {})} />
        </div>
      </div>
    </div>
  );
}
