// One message of the counterpart among bubbles: its words on one side, and the
// line of signs that belongs to it. The last one keeps its line in sight; any
// other shows it to a tap, and to a pointer beside the words, where nothing moves.
import { useMemo, useState, type ReactNode } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { MoreIcon } from "../../../apps/web/src/components/ui/index.ts";
import { useStanding } from "./context.ts";
import { StandingAct, StandingIcon, StandingUnder } from "./pieces.tsx";
import { StandingWhole } from "./Peek.tsx";
import { useEntryPress } from "./press.ts";

export function StandingTurn({ entry, text, label, always = false, note, signs, className, children }: {
  entry: StandingEntryDto;
  /** Its words for copying and quoting, when the entry itself does not carry them. */
  text?: string;
  /** For a screen reader: who, when, about what. */
  label: string;
  /** The line under it stays in sight. */
  always?: boolean;
  /** How it stands, before the time in that line. */
  note?: ReactNode;
  /** Between the time and "more". */
  signs?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const { labels } = useStanding();
  const about = useMemo(() => (text === undefined || text === entry.text ? entry : { ...entry, text }), [entry, text]);
  const { told, picked, on, open } = useEntryPress(about, always);
  const time = <time dateTime={new Date(entry.at).toISOString()}>{labels.time(entry.at)}</time>;
  const more = (
    <>
      <StandingWhole entry={entry} />
      <StandingIcon icon={MoreIcon} label={tr("standing.aboutMessage")} aria-haspopup="dialog" aria-expanded={!!picked} onClick={(event) => open(event.currentTarget)} />
    </>
  );
  return (
    <article className={`standing-turn${className ? ` ${className}` : ""}`} aria-label={label}>
      <div className="msg assistant standing-balloon" data-picked={picked} {...on}>{children}</div>
      {always || told
        ? <StandingUnder>{note && <span className="standing-under-note">{note}</span>}<span className="standing-under-signs">{time}{signs}{more}</span></StandingUnder>
        : <span className="standing-beside">{time}{more}</span>}
    </article>
  );
}

/** Words longer than a screen show their beginning, and the rest at one press. */
export function StandingLong({ long, children }: { long: boolean; children: ReactNode }) {
  const { hold } = useStanding();
  const [whole, setWhole] = useState(false);
  if (!long) return children;
  return (
    <>
      <div className="standing-long" data-cut={!whole || undefined}>{children}</div>
      <StandingAct className="standing-long-more" aria-expanded={whole} onClick={(event) => { hold(event.currentTarget.closest(".standing-turn") ?? event.currentTarget); setWhole(!whole); }}>
        {tr(whole ? "standing.showLess" : "standing.showAll")}
      </StandingAct>
    </>
  );
}
