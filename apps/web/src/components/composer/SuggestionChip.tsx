import type { MouseEventHandler } from "react";
import { tr } from "../../i18n/index.ts";
import { AssistIcon, CloseIcon, Icon as UiIcon, IconButton } from "../ui/index.ts";

/** The suggested next prompt (harness or Session Assist): the whole chip takes
 *  it as an editable draft, × dismisses it. A line of the pending stack above
 *  the card (styles.css, "The pending stack above the composer"). */
export default function SuggestionChip({ stackRef, suggestion, onAccept, onDismiss }: {
  stackRef: (element: HTMLElement | null) => void;
  suggestion: string;
  onAccept: MouseEventHandler<HTMLButtonElement>;
  onDismiss: () => void;
}) {
  return (
    <div ref={stackRef} className="composer-suggestion" role="group" aria-label={tr("composer.promptSuggestionLabel")}>
      <button
        type="button"
        className="composer-suggestion-use"
        title={tr("composer.promptSuggestionHint")}
        aria-label={`${tr("composer.promptSuggestionAccept")}: ${suggestion}`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onAccept}
      >
        <UiIcon icon={AssistIcon} size="sm" className="composer-suggestion-icon" />
        <span className="composer-suggestion-text">{suggestion}</span>
        <kbd className="composer-suggestion-key" aria-hidden="true">Tab</kbd>
      </button>
      <IconButton
        className="composer-suggestion-dismiss"
        icon={CloseIcon}
        label={tr("composer.promptSuggestionDismiss")}
        size="sm"
        variant="ghost"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onDismiss}
      />
    </div>
  );
}
