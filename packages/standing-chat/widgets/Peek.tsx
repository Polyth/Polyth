// The whole chat behind one message, in a window over the conversation: every
// step, command and answer, drawn by the host's own transcript. It grows out of
// the sign that was pressed and goes back into it, so it is plain what it
// belongs to and that the conversation is still there under it.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { refreshBackgroundSession } from "../../../apps/web/src/init.ts";
import { useStore } from "../../../apps/web/src/store.ts";
import { motionDurationMs } from "../../../apps/web/src/motionPresence.ts";
import { useModalSurface } from "../../../apps/web/src/components/a11y/Dialog.tsx";
import ConversationView from "../../../apps/web/src/components/ConversationView.tsx";
import { CloseIcon, ExpandIcon, ExternalLinkIcon, Icon, IconButton } from "../../../apps/web/src/components/ui/index.ts";
import { useBackStep } from "./backStep.ts";
import { useStanding } from "./context.ts";
import { StandingIcon, StandingWait } from "./pieces.tsx";

export interface StandingPeeked {
  entry: StandingEntryDto;
  sessionId: string;
  /** What it grows out of. */
  from: HTMLElement;
  /** The words it was opened from, when they were selected. */
  passage?: string;
}

/** Growing takes half as long again as a page: it has the farthest to go. `peek.css` says the same. */
const GROWS = 1.5;
const TAIL_MS = 34;
/** The sign's own size, as the window begins and ends. */
const SEED = 40;

/** The sign that opens the chat behind a message; nothing where there is none. */
export function StandingWhole({ entry }: { entry: StandingEntryDto }) {
  const open = useStanding().whole(entry);
  return open && (
    <StandingIcon className="standing-whole" icon={ExpandIcon} label={tr("standing.whole")} aria-haspopup="dialog" onClick={(event) => open(event.currentTarget)} />
  );
}

/** The same sign under the message, for a window that was opened from words selected in it. */
function signOf(root: Element, { entry, from }: StandingPeeked): Element | null {
  if (from.isConnected) return from;
  const row = [...root.querySelectorAll<HTMLElement>("[data-row]")].find(({ dataset }) => dataset.row === entry.id);
  return row?.querySelector(".standing-whole") ?? null;
}

export function StandingPeek({ peeked, when, onOpen, onClose }: {
  peeked: StandingPeeked;
  /** When it was said, under the chat's name. */
  when: string;
  /** The same chat as an ordinary one. */
  onOpen(sessionId: string): void;
  onClose(): void;
}) {
  const { who } = useStanding();
  const { entry, sessionId, passage } = peeked;
  const title = useStore((state) => state.sessions.find(({ id }) => id === sessionId)?.title) || who.name;
  const cover = useRef<HTMLDivElement>(null);
  const win = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<"grows" | "open" | "leaves">(() => (motionDurationMs("--motion-stack") ? "grows" : "open"));
  const seed = useRef<{ x: number; y: number } | null>(null);

  /** Where the window begins or ends, as distances from its own edges. */
  const measure = useCallback(() => {
    const room = win.current!.parentElement!.getBoundingClientRect();
    const sign = signOf(cover.current!.parentElement!, peeked)?.getBoundingClientRect();
    if (sign?.width) seed.current = { x: sign.left + sign.width / 2, y: sign.top + sign.height / 2 };
    const at = seed.current ?? { x: room.left + room.width / 2, y: room.top + room.height / 2 };
    const set = (name: string, value: number): void => win.current!.style.setProperty(`--peek-${name}`, `${value}px`);
    set("top", at.y - SEED / 2 - room.top);
    set("right", room.right - at.x - SEED / 2);
    set("bottom", room.bottom - at.y - SEED / 2);
    set("left", at.x - SEED / 2 - room.left);
    set("width", room.width);
    set("height", room.height);
  }, [peeked]);
  useLayoutEffect(measure, [measure]);

  // What it shows is on its way while it grows; it is drawn once it stands still.
  useEffect(() => { void refreshBackgroundSession(sessionId).catch(() => undefined); }, [sessionId]);
  const done = useRef(onClose);
  done.current = onClose;
  useEffect(() => {
    if (phase === "open") return;
    const timer = setTimeout(
      () => { if (phase === "grows") setPhase("open"); else done.current(); },
      motionDurationMs("--motion-stack") * (phase === "grows" ? GROWS : 1) + TAIL_MS,
    );
    return () => clearTimeout(timer);
  }, [phase]);

  const leave = useCallback(() => {
    if (!motionDurationMs("--motion-stack")) { done.current(); return; }
    measure();
    setPhase("leaves");
  }, [measure]);
  useModalSurface({ open: phase !== "leaves", onClose: leave, containerRef: win, isolationRootRef: cover, initialFocus: ".standing-peek-window" });
  const goOn = useBackStep(phase !== "leaves", leave);

  return (
    <div ref={cover} className="standing-peek" data-phase={phase}>
      <div className="standing-peek-veil" onClick={leave} />
      <div className="standing-peek-room">
        <div ref={win} className="standing-peek-window" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
          <div className="standing-peek-in">
            <header className="standing-peek-head">
              <div>
                <h2 dir="auto">{title}</h2>
                <p>{when}</p>
              </div>
              <IconButton size="lg" icon={ExternalLinkIcon} label={tr("standing.wholeOpen")} onClick={() => goOn(() => onOpen(sessionId))} />
              <IconButton size="lg" icon={CloseIcon} label={tr("common.close")} onClick={leave} />
            </header>
            {phase === "grows" ? <div className="standing-peek-wait"><StandingWait lines={3} /></div> : (
              <ConversationView
                sessionId={sessionId} placeholder={tr("standing.wholeHint")}
                moment={{ at: entry.at, by: entry.kind === "you" ? "user" : "assistant", ...(passage ? { passage } : {}) }}
              />
            )}
          </div>
          <span className="standing-peek-seed" aria-hidden="true"><Icon icon={ExpandIcon} size="md" /></span>
        </div>
      </div>
    </div>
  );
}
