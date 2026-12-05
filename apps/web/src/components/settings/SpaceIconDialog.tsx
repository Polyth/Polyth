// Settings → Spaces: choose a Space's icon.
//
// The picker is the project's (ProjectIconPickerField): icon libraries, a
// glyph or emoji, an uploaded SVG / PNG / ICO. A Space's icon travels inline
// with every Space list, so its image is far smaller than a project's
// (`isSpaceIcon`): one that is too large is refused here, before the server
// refuses it. The server allows only the Space's admins.
import { useState, type CSSProperties } from "react";
import { isSpaceColor, isSpaceIcon, type SpaceSummaryDto } from "@polyth/contracts";
import { tr } from "../../i18n/index.ts";
import { loadProjectIconSvg } from "../../projectIconLoader.ts";
import { persistProjectIcon, storedProjectIconSelection } from "../../projectIconPicker.ts";
import { setSpaceIcon } from "../../spaces.ts";
import ProjectIconPickerField from "../ProjectIconPickerField.tsx";
import { Button, Dialog } from "../ui/index.ts";
import { ErrorState } from "./parts.tsx";

export default function SpaceIconDialog({ space, onClose }: { space: SpaceSummaryDto; onClose: () => void }) {
  const stored = storedProjectIconSelection(space.icon);
  const [icon, setIcon] = useState(stored);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  const save = async () => {
    setSaving(true);
    setFailure(null);
    try {
      // The ink is the glyph's own (currentColor), so the colour baked into a
      // library icon does not matter.
      const next = await persistProjectIcon(icon.trim(), space.color ?? "#000000", loadProjectIconSvg);
      if (next && !isSpaceIcon(next)) {
        setFailure(tr("spaces.iconTooLarge"));
        return;
      }
      await setSpaceIcon(space.id, next);
      onClose();
    } catch (cause) {
      setFailure(cause);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={tr("spaces.iconTitle", { name: space.name })}
      onClose={onClose}
      size="lg"
      className="space-icon-dialog"
      // Opened from the row's menu, whose item is gone on close: focus goes
      // back to that row's menu button.
      resolveRestoreFocus={(opener) => opener
        ?? Array.from(document.querySelectorAll<HTMLElement>("[data-space-more]"))
          .find((button) => button.dataset.spaceMore === space.id)
        ?? null}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>{tr("common.cancel")}</Button>
          <Button variant="primary" busy={saving} disabled={icon.trim() === stored} onClick={() => void save()}>
            {tr("common.save")}
          </Button>
        </>
      )}
    >
      {/* The picker's grid, tiles and selected ink are styled inside the
          appearance body (ProjectAppearanceDialog.css), as in a project's
          dialog; the selected tile takes the Space's colour when it has one. */}
      <div
        className="project-appearance-body"
        style={isSpaceColor(space.color) ? { "--project-color": space.color } as CSSProperties : undefined}
      >
        <p className="ui-meta space-icon-dialog-hint">{tr("spaces.iconHint")}</p>
        <ProjectIconPickerField
          icon={icon}
          onChange={(value) => { setIcon(value); setFailure(null); }}
          title={space.name}
          initial={Array.from(space.name.trim())[0]?.toLocaleUpperCase() ?? "?"}
          showHeading={false}
        />
        {failure !== null && <ErrorState compact title={tr("spaces.iconFailed")} error={failure} />}
      </div>
    </Dialog>
  );
}
