import { useEffect, useRef, type ComponentType } from "react";
import type { ConversationViewProps } from "@polyth/web-sdk";
import { ChevronDownGlyph } from "./glyphs.tsx";
import type { CoachUi } from "./parts.tsx";
import { currentLocale, t } from "./strings.ts";

const SWIPE_CLOSE_PX = 72;

/** The "Earlier chats" list: the day chats and the rest, never the one coach thread. */
export function withoutThread<T extends { sessionId: string }>(conversations: readonly T[], ...threadIds: Array<string | null | undefined>): T[] {
  return conversations.filter((item) => !threadIds.includes(item.sessionId));
}

/** "27 November" in the UI language; the stored day key is a plain calendar date. */
export function sinceLabel(dayKey: string | undefined): string {
  const match = dayKey ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey) : null;
  if (!match) return "";
  try {
    return new Intl.DateTimeFormat(currentLocale(), { day: "numeric", month: "long", timeZone: "UTC" })
      .format(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  } catch { return ""; }
}

/**
 * The one conversation with the coach, over the Coach page. The host renders the
 * transcript and the lean composer (`host.conversation.View`); the package owns
 * the sheet (handle, header, close) and delivery, so every send carries the
 * hidden state block. A phone gets it full height with swipe-down and the
 * chevron to close; a wide container gets a side sheet (page.css).
 */
export function ConversationSheet({ View, ui, sessionId, since, send, onClose }: {
  View: ComponentType<ConversationViewProps>;
  ui: CoachUi;
  sessionId: string;
  /** Local day (`YYYY-MM-DD`) the thread began. */
  since?: string;
  send(input: { text: string; clientId: string }): Promise<void>;
  onClose(): void;
}) {
  const { IconButton } = ui;
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const drag = useRef<{ id: number; y: number } | null>(null);
  const label = sinceLabel(since);

  // Focus enters the sheet and goes back to where it came from.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    return () => { before?.focus?.({ preventScroll: true }); };
  }, []);

  return <div className="coach-convo" role="dialog" aria-label={t("coach.workspace.title")}
    onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
    <button type="button" className="coach-convo-scrim" tabIndex={-1} aria-hidden="true" onClick={onClose} />
    <section className="coach-convo-sheet">
      <div
        className="coach-convo-top"
        onPointerDown={(event) => { if ((event.target as HTMLElement).closest("button")) return; drag.current = { id: event.pointerId, y: event.clientY }; (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId); }}
        onPointerUp={(event) => {
          const start = drag.current;
          drag.current = null;
          if (start && start.id === event.pointerId && event.clientY - start.y > SWIPE_CLOSE_PX) onClose();
        }}
        onPointerCancel={() => { drag.current = null; }}
      >
        <span className="coach-convo-grab" aria-hidden="true" />
        <div className="coach-convo-head">
          <span className="coach-convo-mark" aria-hidden="true" />
          <b className="coach-convo-name">{t("coach.workspace.title")}</b>
          {label && <span className="coach-convo-meta">· {t("coach.thread.meta", { date: label })}</span>}
          <span className="coach-convo-sp" />
          {IconButton
            ? <IconButton ref={closeRef} icon={ChevronDownGlyph} size="lg" variant="ghost" label={t("coach.thread.close")} onClick={onClose} />
            : <button ref={closeRef} type="button" className="coach-convo-x" aria-label={t("coach.thread.close")} onClick={onClose}><ChevronDownGlyph size={22} /></button>}
        </div>
      </div>
      <View className="coach-convo-view" sessionId={sessionId} placeholder={t("coach.day.composerPlaceholder")} send={send} />
    </section>
  </div>;
}
