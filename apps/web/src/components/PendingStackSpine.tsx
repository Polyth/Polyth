// The folded pending stack: one line above the composer card that says what
// the hidden lines hold, each as its own mark and shortest value, the most
// important line in words. The whole line opens the stack, except a token
// with its own action (the suggested prompt): a press on it takes the
// prompt as a draft and the stack stays folded. The fold-all
// control is the card's own tab (`PendingStackTab`), centred on the card's
// top edge, in the same place folded and open; a line's own chevron folds
// that line alone. State and the fold itself live in
// @polyth/web-sdk/pending-stack; docs/dev/ui.md "Folding the pending stack".
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { usePendingStack, type PendingStackEntry } from "@polyth/web-sdk/pending-stack";
import { tr } from "../i18n/index.ts";
import { closeSessionStatusPopover } from "../sessionStatusPopover.ts";
import { ChevronDownIcon, IconButton } from "./ui/index.ts";
import "./PendingStackSpine.css";

/** The line that speaks in words: the lowest rank among those that can. */
function pendingStackLead(entries: readonly PendingStackEntry[]): PendingStackEntry | null {
  let lead: PendingStackEntry | null = null;
  for (const entry of entries) {
    const rank = entry.token.lead?.rank;
    if (rank === undefined) continue;
    if (!lead || rank < lead.token.lead!.rank) lead = entry;
  }
  return lead;
}

/** Keeps the composer's focus (and a phone's keyboard) on a press. */
function keepFocus(event: MouseEvent): void {
  event.preventDefault();
}

function hiddenLines(entries: readonly PendingStackEntry[]): string {
  return entries.map((entry) => entry.token.label).join(", ");
}

export default function PendingStackSpine() {
  const stack = usePendingStack();
  // A keyboard that opened the stack from the spine moves on to the card's
  // tab: the spine leaves (unmounted before the next frame when nothing
  // moves), the tab stays and folds it again. Holds the press's composer.
  const handoff = useRef<HTMLElement | null>(null);
  const active = stack?.state.active ?? false;
  // The spine stays mounted while it folds away; the store moves its box
  // with the lines, on their clock, so the stack changes in one sweep.
  const rowRef = useRef<HTMLDivElement>(null);
  const [present, setPresent] = useState(active);
  if (active && !present) setPresent(true);
  const wasActive = useRef(active);
  useLayoutEffect(() => {
    if (wasActive.current === active) return;
    wasActive.current = active;
    const row = rowRef.current;
    if (!stack || !row) return;
    stack.store.moveSpine(row, active, () => setPresent(false));
  }, [active, stack]);
  useEffect(() => {
    const composer = handoff.current;
    if (!composer || active) return;
    handoff.current = null;
    const frame = requestAnimationFrame(() => {
      composer.querySelector<HTMLElement>(":scope > .composer-card > .pending-stack-tab > button")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);
  if (!stack) return null;
  const { store, state } = stack;
  if (!state.active && !present) return null;
  const lead = pendingStackLead(state.entries);

  const open = (event: MouseEvent<HTMLButtonElement>) => {
    if (document.activeElement === event.currentTarget) handoff.current = event.currentTarget.closest<HTMLElement>(".composer");
    store.setFolded(false);
  };

  return (
    <div ref={rowRef} className="pending-stack-spine-row" aria-hidden={state.active ? undefined : true}>
      <button
        type="button"
        className="pending-stack-spine"
        aria-expanded={false}
        aria-label={tr("composer.stack.unfold", { items: hiddenLines(state.entries) })}
        title={tr("composer.stack.unfoldHint")}
        onMouseDown={keepFocus}
        onClick={open}
      >
        <span className="pending-stack-row" {...(state.entries.length >= 4 ? { "data-crowded": "" } : {})}>
        {state.entries.map((entry) => {
          const { token } = entry;
          const speaks = entry === lead;
          return (
            <span
              key={entry.key}
              className="pending-stack-token"
              data-token={token.id}
              {...(speaks ? { "data-lead": "" } : {})}
              {...(token.attention ? { "data-attention": "" } : {})}
              // A press here does the line's own action, not the spine's
              // opening; Enter on the focused spine still opens it.
              {...(token.use ? {
                "data-use": "",
                title: token.use.label,
                onClick: (event: MouseEvent) => {
                  event.stopPropagation();
                  token.use!.run();
                },
              } : {})}
            >
              <span className="pending-stack-mark" aria-hidden="true" {...(token.accent ? { "data-accent": "" } : {})}>
                {token.icon}
              </span>
              {speaks && <span className="pending-stack-lead" aria-hidden="true">{token.lead!.text}</span>}
              {token.value && <span className="pending-stack-value" aria-hidden="true">{token.value}</span>}
              {speaks && token.lead!.hint && <kbd className="pending-stack-key" aria-hidden="true">{token.lead!.hint}</kbd>}
            </span>
          );
        })}
        </span>
      </button>
    </div>
  );
}

/**
 * The fold-all tab on the composer card's top edge: a round button with one
 * chevron that points where the lines go, down to fold every line of the
 * stack into the spine, turned up (CSS, on `aria-expanded`) to open them
 * again. It shows only while the stack takes two rows or more, stands in one
 * place in both states and belongs to the card, the edge the stack folds
 * onto. Render it inside the card.
 */
export function PendingStackTab() {
  const stack = usePendingStack();
  if (!stack?.state.foldable) return null;
  const { store, state } = stack;
  const folded = state.active;
  const label = folded
    ? tr("composer.stack.unfold", { items: hiddenLines(state.entries) })
    : tr("composer.stack.fold");
  return (
    <div className="pending-stack-tab">
      <IconButton
        icon={ChevronDownIcon}
        label={label}
        title={folded ? tr("composer.stack.unfoldHint") : tr("composer.stack.fold")}
        size="sm"
        variant="ghost"
        aria-expanded={!folded}
        onMouseDown={keepFocus}
        // What the press folds lights up first: under a mouse or a keyboard
        // focus, never a tap (it would flash just before the fold).
        onPointerEnter={(event) => { if (!folded && event.pointerType === "mouse") store.setPreview(true); }}
        onPointerLeave={() => store.setPreview(false)}
        onFocus={(event) => { if (!folded && event.currentTarget.matches(":focus-visible")) store.setPreview(true); }}
        onBlur={() => store.setPreview(false)}
        onClick={() => {
          if (folded) {
            store.setFolded(false);
            return;
          }
          // The run details grow out of the status line: they close with it.
          closeSessionStatusPopover();
          store.setFolded(true);
        }}
      />
    </div>
  );
}
