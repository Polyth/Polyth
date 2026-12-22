// All matters of the conversation, over the stream and under its name; the
// field below stays the ordinary one. A row that was answered keeps its place
// with its new words for a moment, then travels to where it belongs now; while
// anything moves no row takes a press.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { tr } from "../../../../apps/web/src/i18n/index.ts";
import type { MatterTurn } from "../../src/turn.ts";
import { StandingAct } from "../pieces.tsx";
import { changedPlaces, matterGroups, OVER_SHOWN, type MatterGroup, type MatterPlace } from "./groups.ts";
import { MatterLine } from "./MatterLine.tsx";
import { moveMatter } from "./motion.ts";
import type { Matters } from "./state.ts";

/** How long an answered row says what came of it before it goes. */
export const KEPT_MS = 1_500;

interface Kept extends MatterPlace { until: number; height: number }

const headOf = (turn: MatterTurn, informal: boolean): string => tr(turn === "you"
  ? (informal ? "standing.matters.you.informal" : "standing.matters.you")
  : `standing.matters.${turn}`);

export function MatterList({ matters, leaving, onOlder, id }: { matters: Matters; /** It is closing. */ leaving: boolean; onOlder(): void; id: string }) {
  const { items } = matters;
  const [kept, setKept] = useState<ReadonlyMap<string, Kept>>(new Map());
  const [chosen, setChosen] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<string, HTMLElement>());
  /** Where each row stood when it was last looked at. */
  const places = useRef(new Map<string, number>());
  const over = useRef<string | null>(null);
  /** The row the keyboard is in. */
  const held = useRef<string | null>(null);
  const [moving, setMoving] = useState(false);
  const drawn = useRef<readonly MatterGroup[]>([]);

  // A row whose move has just gone to somebody else is kept before it is drawn elsewhere.
  const leavers = [...changedPlaces(drawn.current, items)].filter(([one]) => !kept.has(one));
  let now = kept;
  if (leavers.length) {
    const until = Date.now() + KEPT_MS;
    now = new Map([...kept, ...leavers.map(([one, place]): [string, Kept] => [one, { ...place, until, height: rows.current.get(one)?.offsetHeight ?? 0 }])]);
    setKept(now);
  }
  const groups = matterGroups(items, now);
  const order = groups.map(({ turn, items: own }) => `${turn}:${own.map(({ matter }) => matter.id).join(",")}`).join("|");

  const look = useCallback(() => {
    places.current = new Map([...rows.current].map(([one, element]) => [one, element.offsetTop]));
  }, []);

  const release = useCallback(() => {
    look();
    setKept((all) => {
      const left = new Map([...all].filter(([one, { until }]) => until > Date.now() || over.current === one));
      return left.size === all.size ? all : left;
    });
  }, [look]);
  useEffect(() => {
    const next = Math.min(...[...kept].filter(([one, { until }]) => over.current !== one || until > Date.now()).map(([, { until }]) => until));
    if (next === Infinity) return;
    const timer = setTimeout(release, Math.max(0, next - Date.now()) + 10);
    return () => clearTimeout(timer);
  }, [kept, release]);

  const last = useRef(order);
  useLayoutEffect(() => {
    drawn.current = groups;
    if (last.current !== order) {
      last.current = order;
      const travels: Animation[] = [];
      // It is another element in its new group: the keyboard goes with it.
      if (held.current && document.activeElement === document.body) {
        rows.current.get(held.current)?.querySelector<HTMLElement>(".matter-open")?.focus({ preventScroll: true });
      }
      for (const [one, element] of rows.current) {
        const was = places.current.get(one);
        const by = was === undefined ? 0 : was - element.offsetTop;
        const run = was !== undefined
          ? by && moveMatter(element, [{ transform: `translateY(${by}px)` }, { transform: "none" }], "travel")
          : moveMatter(element, [{ opacity: 0 }, { opacity: 1 }]);
        if (run) travels.push(run);
      }
      if (travels.length) {
        setMoving(true);
        void Promise.allSettled(travels.map((run) => run.finished)).then(() => setMoving(false));
      }
    }
    look();
  });

  // It comes down from the name.
  useLayoutEffect(() => { moveMatter(list.current, [{ opacity: 0, transform: "translateY(-12px)" }, { opacity: 1, transform: "none" }], "surface"); }, []);

  const needs = groups.find(({ turn }) => turn === "you")?.items ?? [];
  const waits = needs.filter(({ matter, move }) => move.turn === "you" && !now.has(matter.id));
  // While an answered row still stands there the next one waits for it: nothing opens under the finger.
  const settling = needs.some(({ matter }) => now.has(matter.id));
  const first = settling ? null : waits[0]?.matter.id ?? null;
  const open = waits.some(({ matter }) => matter.id === chosen) ? chosen : first;
  const count = items.filter(({ move }) => move.turn === "over").length;
  return (
    <div
      ref={list} id={id} className="matters" role="region" aria-label={matters.title} tabIndex={-1} data-leaving={leaving || undefined} data-moving={moving || undefined}
      inert={leaving}
      onClickCapture={(event) => { if (moving) { event.preventDefault(); event.stopPropagation(); } }}
    >
      <div className="standing-column">
        <h2 className="matters-title">{matters.title}</h2>
        {groups.map(({ turn, items: own }) => (
          <section key={turn} aria-labelledby={`${id}-${turn}`}>
            <h3 id={`${id}-${turn}`}>{headOf(turn, matters.informal)}</h3>
            <ul>
              {own.map((item) => {
                const one = item.matter.id;
                const stays = now.get(one);
                return (
                  <li
                    key={one} data-matter={one} style={stays?.height ? { minBlockSize: stays.height } : undefined}
                    ref={(element) => { if (element) rows.current.set(one, element); else rows.current.delete(one); }}
                    onFocus={() => { held.current = one; }}
                    onBlur={(event) => { if (event.relatedTarget) held.current = null; }}
                    onPointerEnter={(event) => { if (event.pointerType === "mouse") over.current = one; }}
                    onPointerLeave={() => {
                      if (over.current !== one) return;
                      over.current = null;
                      if (stays && stays.until <= Date.now()) release();
                    }}
                  >
                    <MatterLine
                      item={item} matters={matters} where="list" open={one === open} quiet={one !== first}
                      onUnfold={() => setChosen(one)}
                    />
                  </li>
                );
              })}
            </ul>
            {turn === "over" && count > OVER_SHOWN && <StandingAct className="matters-older" onClick={onOlder}>{tr("standing.matters.older")}</StandingAct>}
          </section>
        ))}
      </div>
    </div>
  );
}
