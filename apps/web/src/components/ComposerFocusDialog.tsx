// Expanded focus editor: the same draft in a large dialog. Close commits
// the text back to the inline editor; IME safety comes from AdaptiveTextInput.
import { useRef } from "react";
import AdaptiveTextInput, { type TextInputHandle } from "./input/AdaptiveTextInput.tsx";
import { tr } from "../i18n/index.ts";
import { Dialog } from "./ui/index.ts";

export default function ComposerFocusDialog({
  initialText,
  onCommit,
  onClose,
  onSend,
  mentionSpans,
}: {
  initialText: string;
  onCommit: (text: string) => void;
  onClose: () => void;
  onSend: (text: string) => void;
  /** The draft's linked mentions, drawn here as the inline editor draws them. */
  mentionSpans?: (text: string) => ReadonlyArray<{ start: number; end: number }>;
}) {
  const inputRef = useRef<TextInputHandle>(null);

  const close = () => {
    onCommit(inputRef.current?.getText() ?? initialText);
    onClose();
  };

  return (
    <Dialog
      title={tr("composerfocusdialog.focusedEditor")}
      size="lg"
      onClose={close}
      className="composer-focus-dialog"
      initialFocus="textarea"
      footer={(
        <div className="composer-focus-help muted">
          <span><kbd>{tr("composerfocusdialog.esc")}</kbd> {tr("composerfocusdialog.backToComposer")}</span>
          <span><kbd>{tr("composerfocusdialog.mod")}</kbd> {tr("composerfocusdialog.send")}</span>
        </div>
      )}
    >
      <AdaptiveTextInput
        ref={inputRef}
        initialText={initialText}
        rows={16}
        className="composer-focus-editor"
        quoteMirror
        {...(mentionSpans ? { mentionSpans } : {})}
        ariaLabel={tr("composerfocusdialog.messageDraft")}
        onTextChange={onCommit}
        onKeyIntercept={(e, composing) => {
          if (composing) return false;
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            const t = inputRef.current?.getText() ?? "";
            if (t.trim()) {
              onSend(t);
              onClose();
            }
            return true;
          }
          return false;
        }}
      />
    </Dialog>
  );
}
