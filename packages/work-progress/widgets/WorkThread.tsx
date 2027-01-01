// How a big work goes, read from the top: what waits for the person, who is at
// it now, and under that one thread down to the words it began with, what came
// of each part.
import { useId, type ReactNode } from "react";
import {
  BranchIcon, CheckIcon, ChevronRightIcon, ErrorIcon, HelpIcon, Icon, MergeIcon, PauseIcon, Spinner, StopTaskIcon, UndoIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { displaySessionTitle } from "../../../apps/web/src/format.ts";
import { formatNumber, tr } from "../../../apps/web/src/i18n/index.ts";
import type { HelperState, WorkDto, WorkHelper, WorkWords } from "../src/work.ts";
import { LimitAnswers, limitTitle } from "./LimitQuestion.tsx";
import { askLine, lengthWords, lineOf, money, stateWord, threadParts, tokenWords, whenOf } from "./workWords.ts";

const MARKS = {
  asks: HelpIcon, held: PauseIcon, failed: ErrorIcon, stopped: StopTaskIcon, apart: BranchIcon, merged: MergeIcon, dropped: UndoIcon, done: CheckIcon,
} satisfies Record<Exclude<HelperState, "working">, unknown>;

/** The part of the limit that is spent, as one thin line. */
function Gauge({ cost, limit }: { cost: number; limit: number }) {
  return (
    <span className="work-gauge" data-spent={cost >= limit || undefined} aria-hidden="true">
      <i style={{ inlineSize: `${Math.min(100, (cost / limit) * 100)}%` }} />
    </span>
  );
}

function Asks({ work, onOpen }: { work: WorkDto; onOpen: (sessionId: string) => void }) {
  const title = useId();
  const limit = work.limit?.ask;
  const count = work.asks.length + (limit ? 1 : 0);
  if (!count) return null;
  return (
    <section className="work-asks" aria-labelledby={title}>
      <h2 id={title}>{tr("workprogress.waitsForYou")} <span>{formatNumber(count)}</span></h2>
      <ul>
        {work.asks.map((ask) => {
          const line = askLine(ask);
          return (
            <li key={ask.id}>
              <button type="button" onClick={() => onOpen(ask.sessionId)}>
                <strong dir="auto">{ask.text}</strong>
                {line && <small dir="auto">{line}</small>}
              </button>
            </li>
          );
        })}
        {limit && (
          <li className="work-asks-limit">
            <strong>{limitTitle(work)}</strong>
            <small>{tr("workprogress.askNote")}</small>
            {work.editable && <div><LimitAnswers work={work} /></div>}
          </li>
        )}
      </ul>
    </section>
  );
}

function Helper({ helper, now, onOpen }: { helper: WorkHelper; now: number; onOpen: () => void }) {
  const { state } = helper;
  const line = lineOf(helper);
  // Said once: by the line where it is the line, else for who cannot see the mark.
  const told = line?.startsWith(stateWord(state));
  return (
    <li className="work-row" data-state={state}>
      <button type="button" onClick={onOpen}>
        <span className="work-mark">
          {state === "working" ? <Spinner size="sm" /> : <Icon icon={MARKS[state]} size="sm" />}
          {!told && <span className="sr-only">{stateWord(state)}</span>}
        </span>
        <span className="work-words">
          <strong dir="auto">{displaySessionTitle(helper.title, helper.id)}</strong>
          {line && <small dir="auto">{line}</small>}
        </span>
        <span className="work-when">{whenOf(helper, now)}</span>
      </button>
    </li>
  );
}

function Said({ words, now, onOpen }: { words: WorkWords; now: number; onOpen: () => void }) {
  return (
    <li className="work-said">
      <button type="button" onClick={onOpen}>
        {words.said.map(({ label, text }, index) => (
          <span key={index}>
            {label && <small dir="auto">{label}</small>}
            <span dir="auto">{text}</span>
          </span>
        ))}
      </button>
      <span className="work-when">{whenOf(words, now)}</span>
    </li>
  );
}

export default function WorkThread({ work, now, mark, onChat, onHelper, onSpend, more }: {
  work: WorkDto;
  now: number;
  /** The mark of who leads the work. */
  mark: ReactNode;
  /** To the main chat, at these words of the person's when given. */
  onChat: (seq?: number) => void;
  onHelper: (id: string) => void;
  onSpend: () => void;
  /** The way to what is not shown. */
  more: ReactNode;
}) {
  const { total, working, done, busy, cost, tokens, limit } = work;
  return <>
    <Asks work={work} onOpen={(id) => (id === work.sessionId ? onChat() : onHelper(id))} />
    <div className="work-thread">
      <div className="work-now">
        <span className="work-mark">{mark}</span>
        <h2>
          {working
            ? tr("workprogress.working", { count: formatNumber(working), total: formatNumber(total) })
            : tr("workprogress.doneOf", { count: formatNumber(done), total: formatNumber(total) })}
          <span>{!working && busy ? tr("workprogress.chatWorks") : lengthWords(work, now)}</span>
        </h2>
        {(cost > 0 || tokens > 0 || limit) && (
          <button type="button" className="work-sum" onClick={onSpend}>
            <span className="sr-only">{tr("workprogress.spendTitle")}: </span>
            <b>{cost > 0 || limit ? money(cost) : tokenWords(tokens)}</b>
            {limit && <span>{tr("workprogress.of", { limit: money(limit.cost) })}</span>}
            <Icon icon={ChevronRightIcon} size="sm" />
          </button>
        )}
        {limit && <Gauge cost={cost} limit={limit.cost} />}
      </div>
      {threadParts(work.entries, now).map(({ id, title, day, entries }) => (
        <section key={id}>
          {(title || day) && <h3>{title}{title && day && " "}{day && (title ? <span>{day}</span> : day)}</h3>}
          <ol>
            {entries.map((entry) => entry.kind === "words"
              ? <Said key={`said-${entry.seq}`} words={entry} now={now} onOpen={() => onChat(entry.seq)} />
              : <Helper key={entry.id} helper={entry} now={now} onOpen={() => onHelper(entry.id)} />)}
          </ol>
        </section>
      ))}
      {more}
    </div>
  </>;
}
