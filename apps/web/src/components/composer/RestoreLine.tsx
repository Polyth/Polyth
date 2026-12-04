import type { MouseEventHandler } from "react";
import { tr } from "../../i18n/index.ts";
import { restoreDraftKeyLabel } from "../../composer/clearedDraft.ts";
import { CloseIcon, Icon as UiIcon, IconButton, UndoIcon } from "../ui/index.ts";

/** A draft cleared without a send: one quiet line of the pending stack for
 *  10 s, on the suggestion line's grid and look. */
export default function RestoreLine({ onRestore, onDismiss }: {
  onRestore: MouseEventHandler<HTMLButtonElement>;
  onDismiss: () => void;
}) {
  return (
    <div className="composer-suggestion composer-restore" role="group" aria-label={tr("composer.restoreDraft.label")}>
      <button
        type="button"
        className="composer-suggestion-use"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onRestore}
      >
        <UiIcon icon={UndoIcon} size="sm" className="composer-suggestion-icon" />
        <span className="composer-suggestion-text">{tr("composer.restoreDraft.text")}</span>
        <kbd className="composer-suggestion-key" aria-hidden="true">{restoreDraftKeyLabel()}</kbd>
      </button>
      <IconButton
        className="composer-suggestion-dismiss"
        icon={CloseIcon}
        label={tr("composer.restoreDraft.dismiss")}
        size="sm"
        variant="ghost"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onDismiss}
      />
    </div>
  );
}
