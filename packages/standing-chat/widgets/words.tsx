// What the two of them say. The person's words are the chat's own bubble; the
// counterpart's are plain text on the page, shown at an even pace while they
// are written.
import { useRef, useSyncExternalStore, type MouseEvent } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { plainLine } from "@polyth/session/search-text";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { MarkdownDoc } from "../../../apps/web/src/markdown.tsx";
import { motionIsReduced } from "../../../apps/web/src/motionPresence.ts";
import AttachmentPills from "../../../apps/web/src/components/AttachmentPills.tsx";
import { UserPrompt } from "../../../apps/web/src/components/Timeline.tsx";
import { Icon, MoreIcon } from "../../../apps/web/src/components/ui/index.ts";
import { useStanding } from "./context.ts";
import { useOffline } from "./offline.ts";
import { StandingAct, StandingMishap } from "./pieces.tsx";
import { useSteadyText } from "./steady.ts";
import type { StandingEntryProps } from "./types.ts";

/** A finger marks the words it taps; a link, a control or a selection in them is its own thing. */
const plainTap = (event: MouseEvent): boolean =>
  typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches
  && !(event.target as Element).closest("a, button, input, textarea, summary, [role='button'], pre")
  && (document.getSelection()?.isCollapsed ?? true);

function useActions(entry: StandingEntryDto) {
  const { acting } = useStanding();
  const shown = useSyncExternalStore(acting.subscribe, () => acting.get()?.entry.id === entry.id);
  // The menu is the button's; the bar a tap brings up is not.
  const menu = shown && acting.get()!.from.tagName === "BUTTON";
  return {
    picked: shown || undefined,
    onClick: (event: MouseEvent<HTMLElement>) => { if (plainTap(event)) acting.set(shown ? null : { entry, from: event.currentTarget }); },
    /** For a mouse and the keyboard: one quiet button beside the words. */
    more: (
      <button
        type="button" className="standing-more-of" aria-haspopup="menu" aria-expanded={menu}
        aria-label={tr("standing.entryActions", { words: plainLine(entry.text ?? "", 40) })}
        onClick={(event) => { event.stopPropagation(); acting.set(shown ? null : { entry, from: event.currentTarget }); }}
      ><Icon icon={MoreIcon} size="md" /></button>
    ),
  };
}

/** Links and files in the words are the chat's they were said in. */
const contextOf = (projectId: string | undefined, entry: StandingEntryDto) =>
  (projectId ? { resourceContext: { projectId, sessionId: entry.said?.sessionId ?? null } } : {});

/** Words that have not reached the counterpart yet, and what can be done about it. */
function Underway({ id }: { id: string }) {
  const { stream, hold } = useStanding();
  const how = useSyncExternalStore(stream.subscribe, () => stream.getState().outgoing.find((words) => words.id === id)?.state);
  const offline = useOffline();
  if (how === "failed") {
    return (
      <StandingMishap side="you" actions={(
        <>
          <StandingAct onClick={(event) => { hold(event.currentTarget); void stream.retry(id); }}>{tr("standing.resend")}</StandingAct>
          <StandingAct onClick={() => stream.drop(id)}>{tr("common.remove")}</StandingAct>
        </>
      )}>{tr("standing.notSent")}</StandingMishap>
    );
  }
  if (how === "sending" && offline) {
    return <StandingMishap side="you" actions={<StandingAct onClick={() => stream.drop(id)}>{tr("common.cancel")}</StandingAct>}>{tr("standing.sendsLater")}</StandingMishap>;
  }
  return how === "queued" ? <StandingMishap side="you">{tr("standing.queued")}</StandingMishap> : null;
}

export function StandingYou({ entry }: Pick<StandingEntryProps, "entry">) {
  const { projectId, who, labels } = useStanding();
  const { picked, onClick, more } = useActions(entry);
  return (
    <>
      <div className="msg user standing-you" data-picked={picked} onClick={onClick} role="article" aria-label={`${who.you}, ${labels.time(entry.at)}`}>
        {!!entry.attachments?.length && <AttachmentPills attachments={entry.attachments} />}
        {entry.text && (
          <div className="standing-bubble">
            {more}
            <div className="bubble" dir="auto"><UserPrompt text={entry.text} id={entry.id} {...contextOf(projectId, entry)} /></div>
          </div>
        )}
      </div>
      {entry.clientId && <Underway id={entry.clientId} />}
    </>
  );
}

export function StandingSaid({ entry, writing = false, lead }: Pick<StandingEntryProps, "entry"> & {
  writing?: boolean;
  /** Its first sentence, set larger: the day opens with it. */
  lead?: string;
}) {
  const { projectId, who, labels } = useStanding();
  const { picked, onClick, more } = useActions(entry);
  const still = useRef(motionIsReduced());
  const { text, done } = useSteadyText(entry.text ?? "", writing, still.current);
  return (
    <div className="msg assistant standing-said" data-picked={picked} onClick={onClick} role="article" aria-label={`${who.name}, ${labels.time(entry.at)}`}>
      {lead && <p className="standing-lead" dir="auto">{lead}</p>}
      {text && (
        <div className="bubble" dir="auto">
          <MarkdownDoc text={text} keyBase={entry.id} streaming={!done} conversation {...contextOf(projectId, entry)} />
        </div>
      )}
      {!writing && more}
    </div>
  );
}
