import { tr } from "../../i18n/index.ts";
import { Icon } from "../../icons.tsx";
import { Menu, type MenuEntry } from "../ui/index.ts";

/** A quiet chip, not a second picker: the choice itself stays in the model's
 *  catalog, this only exposes the pending effort beside the model. */
export default function EffortControl({ entries, label }: { entries: MenuEntry[]; label: string }) {
  return (
    <Menu
      label={tr("composer.thinking")}
      title={tr("composer.thinking")}
      entries={entries}
      align="end"
    >
      {({ ref, onClick, ...triggerProps }) => (
        <button
          ref={ref}
          type="button"
          className="config-chip composer-effort-trigger"
          title={tr("composer.thinkingEffortValue", { value: label })}
          aria-label={tr("composer.thinkingEffortValue", { value: label })}
          {...triggerProps}
          onClick={onClick}
        >
          <span className="config-chip-text">{label}</span>
          <span className="config-chip-caret" aria-hidden="true"><Icon.chevronDown /></span>
        </button>
      )}
    </Menu>
  );
}
