// A field for one task or one answer: a line that grows with its words, where
// Enter sends them.
import { type KeyboardEvent, type RefObject } from "react";

export function TaskWords({ text, label, limit, busy = false, send = false, className, fieldRef, onText, onSend }: {
  text: string;
  /** Its name, and what it asks for while it is empty. */
  label: string;
  limit: number;
  busy?: boolean;
  /** What Enter does goes out to the agent at once. */
  send?: boolean;
  className?: string;
  fieldRef?: RefObject<HTMLTextAreaElement | null>;
  onText(text: string): void;
  onSend(): void;
}) {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    onSend();
  };
  return (
    <textarea
      ref={fieldRef} className={className}
      // The rows are for a browser that cannot size a field by its content.
      rows={Math.min(6, Math.ceil(text.length / 34) || 1)}
      // Empty, it keeps the page's direction: "auto" would read it as left to right.
      dir={text ? "auto" : undefined} enterKeyHint={send ? "send" : "done"} autoComplete="off" maxLength={limit}
      value={text} placeholder={label} aria-label={label} readOnly={busy} onKeyDown={onKeyDown} onChange={(event) => onText(event.target.value)}
    />
  );
}
