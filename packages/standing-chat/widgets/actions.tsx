// What can be done with one message: a menu beside it for a mouse and the
// keyboard, a bar in the composer's place for a finger, where it is under the
// thumb, covers no words and moves nothing.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { MarkdownDoc } from "../../../apps/web/src/markdown.tsx";
import { copyText } from "../../../apps/web/src/utils.ts";
import { quoteForReply, selectionTitle } from "../../../apps/web/src/selectionActions.ts";
import { startNewSession } from "../../../apps/web/src/store.ts";
import { useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import Sheet from "../../../apps/web/src/components/mobile/Sheet.tsx";
import { CheckIcon, CopyIcon, Icon, Menu, NewChatIcon, Popover, QuoteIcon, ReplyIcon, SelectTextIcon } from "../../../apps/web/src/components/ui/index.ts";
import { useActing, useStanding } from "./context.ts";
import type { StandingAction } from "./types.ts";

/** How long the bar says that the words were copied. */
const COPIED_MS = 900;

/** A chat of its own about these words: they stand in it as an unsent draft. */
export const newChatFrom = (projectId: string, text: string): void =>
  startNewSession(projectId, { title: selectionTitle(text), draft: quoteForReply(text) });

function useEntryActions(more: ((entry: StandingEntryDto) => readonly StandingAction[]) | undefined, onCopied: () => void): readonly StandingAction[] {
  const { acting, compose, projectId } = useStanding();
  const entry = useActing(acting)?.entry;
  if (!entry) return [];
  return [
    { id: "copy", label: tr("common.copy"), icon: CopyIcon, run: ({ text = "" }) => { void copyText(text).then((done) => { if (done) onCopied(); }); } },
    { id: "quote", label: tr("standing.quote"), icon: QuoteIcon, run: ({ text = "" }) => compose({ text: quoteForReply(text) }) },
    ...(more?.(entry) ?? []),
    ...(projectId ? [{ id: "new-chat", label: tr("standing.newChat"), icon: NewChatIcon, run: ({ text = "" }: StandingEntryDto) => newChatFrom(projectId, text) }] : []),
  ];
}

/** Everything about one message on a surface of its own: what can be done with
 *  it, named row by row as in every menu, then what its owner knows about it.
 *  A judgement stands here only where the line under the message does not. */
function StandingDetails({ more, details }: { more?(entry: StandingEntryDto): readonly StandingAction[]; details(entry: StandingEntryDto): ReactNode }) {
  const { acting, compose } = useStanding();
  const phone = useShellMode() !== "wide";
  const acted = useActing(acting);
  const [copied, setCopied] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const from = useRef<HTMLElement | null>(null);
  if (acted) from.current = acted.from;
  const close = (): void => { setCopied(false); setSelecting(false); acting.set(null); };
  if (!acted) return null;
  const { entry, lined } = acted;
  const text = entry.text ?? "";
  const own = more?.(entry) ?? [];
  // Its owner may know a better way to answer it than quoting: going on with that very conversation.
  const reply = own.find(({ id }) => id === "reply");
  const copy: StandingAction = {
    id: "copy", label: tr(copied ? "standing.copied" : "common.copy"), icon: copied ? CheckIcon : CopyIcon,
    run: () => { void copyText(text).then((done) => { if (done) setCopied(true); }); },
  };
  const actions: readonly StandingAction[] = selecting ? [copy] : [
    ...(reply ? [{ ...reply, run: (about: StandingEntryDto) => { reply.run(about); compose(); } }] : []),
    ...(text && !reply ? [{ id: "quote", label: tr("standing.matter.answer"), icon: ReplyIcon, run: () => compose({ text: quoteForReply(text) }) }] : []),
    ...(text ? [copy] : []),
    // A long press opens this, so part of the words is chosen here.
    ...(phone && text ? [{ id: "select", label: tr("standing.selectText"), icon: SelectTextIcon, run: () => setSelecting(true) }] : []),
    ...own.filter(({ id, pressed }) => pressed === undefined && id !== "reply"),
    ...(lined ? [] : own.filter(({ pressed }) => pressed !== undefined)),
  ];
  const size = phone ? "md" : "sm";
  const body = (
    <div className="standing-about" data-menu>
      <div className={phone ? "ui-menu-sheet-list" : undefined} role="group" aria-label={tr("standing.messageActions")}>
        {actions.map(({ id, label, icon, pressed, run }) => (
          <button
            key={id} type="button" className={phone ? "ui-menu-sheet-item" : "ui-menu-item"} aria-pressed={pressed}
            onClick={() => { run(entry); if (id !== "copy" && id !== "select") close(); }}
          ><Icon icon={icon} size={size} /><span>{label}</span>{pressed && <Icon icon={CheckIcon} size={size} />}</button>
        ))}
      </div>
      {selecting ? <div className="standing-selectable bubble" dir="auto"><MarkdownDoc text={text} keyBase={`select-${entry.id}`} /></div> : details(entry)}
      <span className="sr-only" role="status">{copied ? tr("standing.copied") : ""}</span>
    </div>
  );
  if (phone) return <Sheet title={tr("standing.aboutMessage")} className="standing-about-sheet" onClose={close}>{body}</Sheet>;
  return (
    <Popover open onClose={close} anchorRef={from} align="end" className="standing-about-pop standing-message-pop" ariaLabel={tr("standing.aboutMessage")} initialFocus=".ui-menu-item">
      {body}
    </Popover>
  );
}

export function StandingActions({ more, details }: { more?(entry: StandingEntryDto): readonly StandingAction[]; details?(entry: StandingEntryDto): ReactNode }) {
  return details ? <StandingDetails {...(more ? { more } : {})} details={details} /> : <StandingBar {...(more ? { more } : {})} />;
}

function StandingBar({ more }: { more?(entry: StandingEntryDto): readonly StandingAction[] }) {
  const { acting } = useStanding();
  const acted = useActing(acting);
  const [copied, setCopied] = useState(false);
  const from = useRef<HTMLElement | null>(null);
  if (acted) from.current = acted.from;
  const actions = useEntryActions(more, () => setCopied(true));
  const menu = acted?.from.tagName === "BUTTON";

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => { setCopied(false); acting.set(null); }, COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied, acting]);

  // A tap anywhere else puts the bar away.
  useEffect(() => {
    if (!acted || menu) return;
    const away = (event: PointerEvent): void => {
      const target = event.target as Element | null;
      if (!target?.closest(".standing-bar") && !acted.from.contains(target)) acting.set(null);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [acted, menu, acting]);

  return (
    <>
      <Menu
        label={tr("standing.messageActions")} open={!!acted && menu} onOpenChange={(open) => { if (!open) acting.set(null); }}
        anchorRef={from} returnFocusRef={from}
        entries={menu ? actions.map(({ id, label, icon, run }) => ({ id, label, icon, onSelect: () => run(acted!.entry) })) : []}
      >{() => null}</Menu>
      {acted && !menu && (
        <div className="standing-bar" role="toolbar" aria-label={tr("standing.messageActions")}>
          {actions.map(({ id, label, icon, run }) => (
            <button
              key={id} type="button"
              onClick={() => { run(acted.entry); if (id !== "copy") acting.set(null); }}
            >
              <Icon icon={id === "copy" && copied ? CheckIcon : icon} size="md" />
              <span>{id === "copy" && copied ? tr("standing.copied") : label}</span>
            </button>
          ))}
        </div>
      )}
      <span className="sr-only" role="status">{copied ? tr("standing.copied") : ""}</span>
    </>
  );
}
