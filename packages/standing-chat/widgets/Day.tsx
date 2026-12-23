// One day's entries on the page. An entry is drawn again only when it itself
// changed; the room an answered or taken back one leaves free closes softly, so
// what is below it glides up instead of jumping.
import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { motionIsReduced } from "../../../apps/web/src/motionPresence.ts";
import { dayRows, type StandingGap, type StandingUnread } from "../src/rhythm.ts";
import { useStanding } from "./context.ts";
import type { StandingEntryProps, StandingKindView } from "./types.ts";

/** Rows the reader has had before them: only what comes after they arrived enters softly. */
export const PresentRows = createContext<{ here: boolean; known: Set<string> }>({ here: false, known: new Set() });

/** How large each row was when it was last laid out: a font that arrives or a
 *  turned phone changes that too, and is no reason to move anything softly. */
const sizes = new WeakMap<Element, { width: number; height: number }>();
let measuring: ResizeObserver | null = null;
const measure = (element: HTMLElement): void => { sizes.set(element, { width: element.offsetWidth, height: element.offsetHeight }); };
/** Less than a line: nothing the eye would lose. */
const NOTICED_PX = 12;
const CLOSE_MS = 220;

/** Give back the room an entry no longer needs at a pace the eye can follow. */
function useSoftHeight() {
  const row = useRef<HTMLDivElement>(null);
  const closing = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    if (typeof ResizeObserver !== "function") return;
    const element = row.current!;
    measuring ??= new ResizeObserver((changed) => { for (const { target } of changed) measure(target as HTMLElement); });
    measuring.observe(element);
    return () => { measuring!.unobserve(element); closing.current?.cancel(); };
  }, []);
  useLayoutEffect(() => {
    const element = row.current!;
    const was = sizes.get(element);
    if (closing.current || !was || element.offsetWidth !== was.width || was.height - element.offsetHeight < NOTICED_PX) return;
    if (!element.nextElementSibling || typeof element.animate !== "function" || motionIsReduced()) return;
    const running = element.animate(
      [{ minBlockSize: `${was.height}px` }, { minBlockSize: `${element.offsetHeight}px` }],
      { duration: CLOSE_MS, easing: "cubic-bezier(.2, 0, 0, 1)" },
    );
    closing.current = running;
    running.onfinish = running.oncancel = () => { if (closing.current === running) closing.current = null; };
  });
  return row;
}

function Row({ id, holds, kind, gap, apart, children }: {
  id: string;
  /** The ids of its entries, for whoever looks for one of them. */
  holds: string;
  kind: string; gap: StandingGap; apart: boolean; children: ReactNode;
}) {
  const present = useContext(PresentRows);
  const [entering] = useState(() => present.here && !present.known.has(id));
  useLayoutEffect(() => { present.known.add(id); }, [present, id]);
  return (
    <div
      ref={useSoftHeight()} className={`standing-row${entering ? " standing-entering" : ""}`}
      data-row={id} data-holds={holds} data-kind={kind} data-gap={gap} data-apart={apart || undefined}
    >{children}</div>
  );
}

const Entry = memo(function Entry({ how: { view: View }, ...entry }: StandingEntryProps & { how: StandingKindView }) {
  return <View {...entry} />;
});

export function StandingDay({ entries, past, writing = null, unread = null }: {
  entries: readonly StandingEntryDto[];
  past: boolean;
  /** The entry being written now. */
  writing?: string | null;
  /** Given to the day the news begins in. */
  unread?: StandingUnread | null;
}) {
  const { kinds, labels, bubbles } = useStanding();
  const rows = useMemo(
    () => dayRows(entries.filter((entry) => kinds[entry.kind]), (kind) => kinds[kind]!, unread, !bubbles),
    [entries, kinds, unread, bubbles],
  );
  // The person's last words: what stands above them has been answered or left.
  const spoken = entries.findLast((entry) => entry.kind === "you");
  let settled = past || spoken !== undefined;
  return rows.map((row, index) => {
    // The day's own word says that all of it is new.
    if (row.type === "new" && bubbles && index === 0) return <div key="new" data-standing-new hidden />;
    if (row.type === "new") return <div key="new" className="standing-new" data-gap={row.gap} data-standing-new role="separator">{tr("standing.new")}</div>;
    if (row.type === "time") return <p key={row.key} className="standing-time" data-gap={row.gap}><time dateTime={new Date(row.at).toISOString()}>{labels.time(row.at)}</time></p>;
    const [first] = row.entries;
    const how = kinds[first!.kind]!;
    const Gathered = row.entries.length > 1 ? how.gathered : undefined;
    if (!past && first === spoken) settled = false;
    const over = settled;
    return (
      <Row key={row.key} id={row.key} holds={row.entries.map((entry) => entry.id).join(" ")} kind={first!.kind} gap={row.gap} apart={how.stands === "apart"}>
        {Gathered
          ? <Gathered entries={row.entries} past={past} />
          : row.entries.map((entry) => <Entry key={entry.id} entry={entry} how={how} past={past} settled={over} opens={row.opens} writing={writing === entry.id} />)}
      </Row>
    );
  });
}
