// Under the stream: the way to its end, the way back from a jump, what is
// asked of the person and the field they write in.
import type { ReactNode } from "react";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import type { ThreadWordsProps } from "../../../apps/web/src/components/composer/threadWords.ts";
import QuestionPrompt from "../../../apps/web/src/components/QuestionCards.tsx";
import SlotHost from "../../../apps/web/src/components/slots/SlotHost.ts";
import { ArrowDownIcon, ArrowUpIcon, BackIcon, Icon } from "../../../apps/web/src/components/ui/index.ts";
import { StandingActions } from "./actions.tsx";
import { StandingComposer } from "./Composer.tsx";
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

export function StandingDock({ latest, news, onLatest, awaited, away, talk, cards, input, config, entryActions, details }: Pick<StandingProps, "talk" | "cards" | "entryActions" | "details"> & {
  /** The end is out of view and the reader may want it. */
  latest: boolean;
  /** What has come there meanwhile. */
  news: number;
  onLatest(): void;
  /** What waits for the person has left the view above. */
  awaited: { label: string; onGo(): void } | null;
  away: StandingAway | null;
  input: ThreadWordsProps;
  /** Stands over the words in the composer of a chat. */
  config: ReactNode;
}) {
  return (
    <div className="standing-dock">
      {!away && (latest || awaited) && (
        <div className="standing-pills">
          {awaited && (
            <button type="button" className="standing-pill" data-awaited onClick={awaited.onGo}><Icon icon={ArrowUpIcon} size="sm" /><span>{awaited.label}</span></button>
          )}
          {latest && (
            <button type="button" className="standing-pill" aria-label={news > 0 ? undefined : tr("standing.toLatest")} title={tr("standing.toLatest")} onClick={onLatest}>
              <Icon icon={ArrowDownIcon} size="sm" />{news > 0 && <span>{tr("standing.newBelow", { count: news })}</span>}
            </button>
          )}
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
        {!!talk.secrets.length && <SlotHost slot="session.secret.requests" context={{ sessionId: talk.sessionId, requestIds: talk.secrets }} />}
        {talk.sessionId && talk.questions.map((question) => <QuestionPrompt key={question.id} m={question} sessionId={talk.sessionId!} />)}
        {cards}
        <div className="standing-compose">
          <StandingComposer {...input} config={config} stop={talk.working ? talk.stop : null} />
          <StandingActions {...(entryActions ? { more: entryActions } : {})} {...(details ? { details } : {})} />
        </div>
      </div>
    </div>
  );
}
