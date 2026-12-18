import { useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { CoachUi } from "./parts.tsx";
import { CoachMark } from "./CoachCard.tsx";
import { SendGlyph } from "./glyphs.tsx";
import { t } from "./strings.ts";

export const COMPOSER_LIMIT = 4000;

export type WhisperSlot =
  | { kind: "undo"; title: string; onUndo(): void }
  | { kind: "celebrate"; text: string; onUndo?: () => void; undoTitle?: string }
  | { kind: "notice"; text: string }
  | { kind: "replying"; onOpen(): void }
  | { kind: "whisper"; text: string; time: string; onOpen(): void };

/** One line above the composer: the last undo, a notice, the coach replying, or what the coach said. */
export function Whisper({ slot, ui }: { slot: WhisperSlot | null; ui: CoachUi }) {
  const { Spinner } = ui;
  if (!slot) return null;
  if (slot.kind === "whisper") {
    return <button type="button" className="coach-whisper" aria-label={t("coach.day.openToday")} onClick={slot.onOpen}>
      <span className="coach-whisper-text"><span className="coach-whisper-cap">{t("coach.day.coachAt", { time: slot.time })}</span> {slot.text}</span>
    </button>;
  }
  if (slot.kind === "replying") {
    // Still the whisper: one tap opens today's conversation; the working mark stays.
    return <button type="button" className="coach-whisper" data-flex aria-label={t("coach.day.openToday")} aria-busy="true" onClick={slot.onOpen}>
      {Spinner ? <Spinner size="sm" /> : <span className="coach-whisper-mark" aria-hidden="true" />}
      <span className="coach-whisper-text">{t("coach.day.replying")}</span>
    </button>;
  }
  if (slot.kind === "celebrate") {
    return <div className="coach-whisper coach-whisper--celebrate" role="status" data-flex>
      <CoachMark size={14} />
      <span className="coach-whisper-text">{slot.text}</span>
      {slot.onUndo && <button type="button" className="coach-whisper-undo" aria-label={`${t("coach.day.undo")}: ${slot.undoTitle ?? ""}`} onClick={slot.onUndo}>{t("coach.day.undo")}</button>}
    </div>;
  }
  return <div className="coach-whisper" role="status" data-flex>
    <span className="coach-whisper-text">
      {slot.kind === "undo" && <><span className="coach-whisper-cap">{t("coach.day.doneLabel")}</span> {slot.title}</>}
      {slot.kind === "notice" && slot.text}
    </span>
    {slot.kind === "undo" && <button type="button" className="coach-whisper-undo" onClick={slot.onUndo}>{t("coach.day.undo")}</button>}
  </div>;
}

/**
 * The composer: the host Textarea in the standard field frame and a send
 * button. Enter sends, Shift+Enter breaks the line, composing text never sends.
 * One id per composed message, kept while the same draft is retried.
 */
export function Composer({ ui, draft, setDraft, inputRef, onSend }: {
  ui: CoachUi;
  draft: string;
  setDraft(text: string): void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Resolves `true` when the message was sent (the draft is then cleared). */
  onSend(text: string, clientId: string): Promise<boolean>;
}) {
  const { Textarea, IconButton } = ui;
  const [sending, setSending] = useState(false);
  const attempt = useRef<{ text: string; id: string } | null>(null);
  const empty = draft.trim().length === 0;

  const submit = () => {
    const text = draft.trim();
    if (!text || sending) return;
    if (!attempt.current || attempt.current.text !== text) attempt.current = { text, id: crypto.randomUUID() };
    const { id } = attempt.current;
    setSending(true);
    void onSend(text, id).then((ok) => {
      if (ok) { attempt.current = null; setDraft(""); }
    }).finally(() => setSending(false));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  };
  return <form className="coach-composer ui-field-frame" aria-label={t("coach.day.composerLabel")} onSubmit={(event) => { event.preventDefault(); submit(); }}>
    <Textarea
      ref={inputRef}
      className="coach-composer-input"
      autoGrow
      minRows={1}
      maxRows={6}
      maxLength={COMPOSER_LIMIT}
      value={draft}
      aria-label={t("coach.day.composerLabel")}
      placeholder={t("coach.day.composerPlaceholder")}
      onChange={(event: { target: { value: string } }) => setDraft(event.target.value)}
      onKeyDown={onKeyDown}
    />
    <IconButton
      icon={SendGlyph}
      type="submit"
      size="md"
      className="coach-composer-send"
      label={t("coach.day.send")}
      title={t("coach.day.send")}
      busy={sending}
      disabled={empty || sending}
    />
  </form>;
}
