// Cards over an agent's page, one at a time: what waits for the person, or one
// task. They rise from the bottom edge and go back down it: by their sign, a
// finger that pulls them, a press beside them, Escape or the device's own Back.
// A swipe leads from one to the next, whose edge shows that there is one.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { useBackStep } from "@polyth/standing-chat/widgets";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { useModalSurface } from "../../../apps/web/src/components/a11y/Dialog.tsx";
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, IconButton, type LucideIcon } from "../../../apps/web/src/components/ui/index.ts";
import { motionIsReduced, scheduleSurfaceExit } from "../../../apps/web/src/motionPresence.ts";
import { attachSheetDrag } from "../../../apps/web/src/sheetDrag.ts";

/** The row stands still once it has not moved for this long. */
const STILL_MS = 90;

export interface CardControls {
  leave(): void;
  /** Go on to another place of the app: Back from there leads to the page. */
  goOn(then: () => void): void;
}

export interface CardShown {
  key: string;
  /** What it is about, for whoever hears the page. */
  title: string;
  body: ReactNode;
}

/** How far the row has to go for `card` to stand where a card is read. */
function wayTo(row: HTMLElement, card: Element): number {
  const { direction, scrollPaddingInlineStart } = getComputedStyle(row);
  const inset = parseFloat(scrollPaddingInlineStart) || 0;
  const [room, box] = [row.getBoundingClientRect(), card.getBoundingClientRect()];
  return direction === "rtl" ? box.right - room.right + inset : box.left - room.left - inset;
}

export function AgentCards({ label, cards, at, onAt, sign, onLeave, onClose }: {
  label: string;
  cards(controls: CardControls): readonly CardShown[];
  /** The card in sight. */
  at: number;
  onAt(at: number): void;
  /** What putting them away does, when it is more than that. */
  sign?: { icon: LucideIcon; label: string };
  /** They begin to go; Escape gives up what was changed in them. */
  onLeave?(how: "aside" | "escape"): void;
  /** They are gone. */
  onClose(): void;
}) {
  const cover = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const [leaving, setLeaving] = useState(false);
  const gone = useRef(false);
  const latest = useRef({ onLeave, onClose });
  latest.current = { onLeave, onClose };
  const go = useCallback((how: "aside" | "escape") => {
    if (gone.current) return;
    gone.current = true;
    latest.current.onLeave?.(how);
    setLeaving(true);
  }, []);
  const leave = useCallback(() => go("aside"), [go]);
  useEffect(() => (leaving ? scheduleSurfaceExit(() => latest.current.onClose(), "--motion-stack") : undefined), [leaving]);
  useModalSurface({
    open: !leaving, onClose: () => go("escape"), containerRef: row, isolationRootRef: cover, initialFocus: ".agent-card:not([inert])",
    // What was answered may have taken its sign on the page with it.
    resolveRestoreFocus: (opener) => opener ?? document.querySelector<HTMLElement>(".agent-tasks-when"),
  });
  const goOn = useBackStep(!leaving, leave);
  useEffect(() => attachSheetDrag({ sheet: () => row.current, origin: () => "bottom", enabled: () => !gone.current, onDismiss: leave }), [leave]);

  // ---- which one is in sight -------------------------------------------------
  const shown = cards({ leave, goOn });
  /** Where the row stands: a finger may have brought it there. */
  const stands = useRef<number | null>(null);
  useLayoutEffect(() => {
    const card = row.current?.children[at];
    if (!row.current || !card || stands.current === at) return;
    row.current.scrollBy({ left: wayTo(row.current, card), behavior: stands.current === null || motionIsReduced() ? "auto" : "smooth" });
    stands.current = at;
  }, [at]);
  const was = useRef(at);
  useEffect(() => {
    if (was.current === at) return;
    was.current = at;
    const card = row.current?.children[at] as HTMLElement | undefined;
    // The one before took the keyboard's place with it.
    if (!card?.contains(document.activeElement)) card?.focus({ preventScroll: true });
  }, [at]);
  const still = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(still.current), []);
  const settle = (): void => {
    if (!row.current || gone.current) return;
    const ways = [...row.current.children].map((card) => Math.abs(wayTo(row.current!, card)));
    const near = ways.indexOf(Math.min(...ways));
    if (near < 0 || near === stands.current) return;
    stands.current = near;
    onAt(near);
  };

  const pressBeside = (event: MouseEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return;
    const { clientX: x, clientY: y } = event;
    const card = [...event.currentTarget.children].findIndex((one) => {
      const box = one.getBoundingClientRect();
      return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
    });
    if (card < 0) leave(); else onAt(card);
  };
  const turn = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || (event.target as Element).matches("input, textarea")) return;
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const next = at + (getComputedStyle(event.currentTarget).direction === "rtl" ? -step : step);
    if (!step || !shown[next]) return;
    event.preventDefault();
    onAt(next);
  };

  return (
    <div ref={cover} className="agent-cards" data-leaving={leaving || undefined}>
      <div className="agent-cards-veil" onClick={leave} />
      <div
        ref={row} className="agent-cards-row" role="dialog" aria-modal="true" aria-label={label} data-many={shown.length > 1 || undefined}
        onClick={pressBeside} onKeyDown={turn}
        onScroll={() => { clearTimeout(still.current); still.current = setTimeout(settle, STILL_MS); }}
      >
        {shown.map(({ key, title, body }, index) => (
          <article
            key={key} className="agent-card" tabIndex={-1} inert={index !== at}
            aria-label={shown.length > 1 ? `${tr("standing.among", { number: index + 1, total: shown.length })}. ${title}` : title}
          >
            {body}
            <div className="agent-card-signs">
              {shown.length > 1 && (
                <>
                  <IconButton className="agent-card-turn" icon={ChevronLeftIcon} size="lg" label={tr("agents.tasks.previous")} disabled={index === 0} onClick={() => onAt(index - 1)} />
                  <IconButton className="agent-card-turn" icon={ChevronRightIcon} size="lg" label={tr("agents.tasks.following")} disabled={index === shown.length - 1} onClick={() => onAt(index + 1)} />
                </>
              )}
              <IconButton icon={sign?.icon ?? CloseIcon} size="lg" label={sign?.label ?? tr("common.close")} onClick={leave} />
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}
