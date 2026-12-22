// What can be done with one message: a menu beside it for a mouse and the
// keyboard, a bar in the composer's place for a finger, where it is under the
// thumb, covers no words and moves nothing.
import { useEffect, useRef, useState } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { copyText } from "../../../apps/web/src/utils.ts";
import { quoteForReply, selectionTitle } from "../../../apps/web/src/selectionActions.ts";
import { startNewSession } from "../../../apps/web/src/store.ts";
import { CheckIcon, CopyIcon, Icon, Menu, NewChatIcon, QuoteIcon } from "../../../apps/web/src/components/ui/index.ts";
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

export function StandingActions({ more }: { more?(entry: StandingEntryDto): readonly StandingAction[] }) {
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
