// What the two of them say. The person's words are the chat's own bubble; the
// counterpart's are plain text on the page, shown at an even pace while they
// are written.
import { useRef, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { plainLine } from "@polyth/session/search-text";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { MarkdownDoc } from "../../../apps/web/src/markdown.tsx";
import { motionIsReduced } from "../../../apps/web/src/motionPresence.ts";
import AttachmentPills from "../../../apps/web/src/components/AttachmentPills.tsx";
import { UserPrompt } from "../../../apps/web/src/components/Timeline.tsx";
import { CloseIcon, Icon, MoreIcon, RedoIcon } from "../../../apps/web/src/components/ui/index.ts";
import { useStanding } from "./context.ts";
import { useOffline } from "./offline.ts";
import { StandingAct, StandingIcon, StandingMishap, StandingUnder } from "./pieces.tsx";
import { StandingWhole } from "./Peek.tsx";
import { plainTap, useEntryPress } from "./press.ts";
import { useSteadyText } from "./steady.ts";
import type { StandingEntryProps } from "./types.ts";

function useActions(entry: StandingEntryDto) {
  const { acting, detailed, labels } = useStanding();
  const press = useEntryPress(entry);
  const shown = useSyncExternalStore(acting.subscribe, () => acting.get()?.entry.id === entry.id);
  // The menu is the button's; the bar a tap brings up is not.
  const menu = shown && acting.get()!.from.tagName === "BUTTON";
  if (detailed) return {
    picked: shown || undefined, on: press.on, more: null,
    /** What a tap brings up under the words; its dots open everything about them. */
    line: press.told && <>
      <time dateTime={new Date(entry.at).toISOString()}>{labels.time(entry.at)}</time>
      <StandingWhole entry={entry} />
      <StandingIcon icon={MoreIcon} label={tr("standing.aboutMessage")} aria-haspopup="dialog" aria-expanded={shown} onClick={(event) => press.open(event.currentTarget)} />
    </>,
  };
  return {
    picked: shown || undefined,
    line: null,
    on: { onClick: (event: MouseEvent<HTMLElement>) => { if (plainTap(event)) acting.set(shown ? null : { entry, from: event.currentTarget }); } },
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
  const { stream, hold, detailed } = useStanding();
  const how = useSyncExternalStore(stream.subscribe, () => stream.getState().outgoing.find((words) => words.id === id)?.state);
  const offline = useOffline();
  if (detailed && (how === "failed" || (how === "sending" && offline))) {
    const failed = how === "failed";
    return (
      <StandingUnder side="you" live>
        <span>{tr(failed ? "standing.unsent" : "standing.awaitsNetwork")}</span>
        {failed && <StandingIcon icon={RedoIcon} label={tr("standing.resend")} onClick={(event) => { hold(event.currentTarget); void stream.retry(id); }} />}
        <StandingIcon icon={CloseIcon} label={tr("common.cancel")} onClick={() => stream.drop(id)} />
      </StandingUnder>
    );
  }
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

export function StandingYou({ entry, under }: Pick<StandingEntryProps, "entry"> & {
  /** The owner's own line under them: words that wait their turn. */
  under?: ReactNode;
}) {
  const { projectId, who, labels } = useStanding();
  const { picked, on, line, more } = useActions(entry);
  return (
    <>
      <div className="msg user standing-you" data-picked={picked} {...on} role="article" aria-label={`${who.you}, ${labels.time(entry.at)}`}>
        {!!entry.attachments?.length && <AttachmentPills attachments={entry.attachments} />}
        {entry.text && (
          <div className="standing-bubble">
            {more}
            <div className="bubble" dir="auto"><UserPrompt text={entry.text} id={entry.id} {...contextOf(projectId, entry)} /></div>
          </div>
        )}
      </div>
      {under ?? (entry.clientId && <Underway id={entry.clientId} />)}
      {line && <StandingUnder side="you">{line}</StandingUnder>}
    </>
  );
}

export function StandingSaid({ entry, writing = false, lead }: Pick<StandingEntryProps, "entry"> & {
  writing?: boolean;
  /** Its first sentence, set larger: the day opens with it. */
  lead?: string;
}) {
  const { projectId, who, labels } = useStanding();
  const { picked, on, line, more } = useActions(entry);
  const still = useRef(motionIsReduced());
  const { text, done } = useSteadyText(entry.text ?? "", writing, still.current);
  const words = (
    <div className="msg assistant standing-said" data-picked={picked} {...on} role="article" aria-label={`${who.name}, ${labels.time(entry.at)}`}>
      {lead && <p className="standing-lead" dir="auto">{lead}</p>}
      {text && (
        <div className="bubble" dir="auto">
          <MarkdownDoc text={text} keyBase={entry.id} streaming={!done} conversation {...contextOf(projectId, entry)} />
        </div>
      )}
      {!writing && more}
    </div>
  );
  return line ? <>{words}<StandingUnder>{line}</StandingUnder></> : words;
}
