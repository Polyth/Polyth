// The folder tree a person picks a destination from: indented rows in the
// same order the session lists draw them, “No folder”, and a new folder at the
// bottom without leaving the picker.
import { useState, type CSSProperties } from "react";
import { Button, Icon, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { CheckIcon, FolderIcon } from "../../../apps/web/src/components/ui/icons.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { folderTreeOrder } from "./containers.ts";
import { createFolder, useFolderError, useFolders } from "./client.ts";

export function FolderPicker({ projectId, current, busy, friendly, onChoose, onError }: {
  projectId: string;
  /** The folder every chosen chat sits in; null or undefined marks none. */
  current: string | null | undefined;
  busy: boolean;
  friendly: (cause: unknown) => string;
  onChoose: (folderId: string | null) => void;
  onError: (message: string) => void;
}) {
  const folders = folderTreeOrder(useFolders(projectId));
  const loadError = useFolderError(projectId);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const depths = new Map<string, number>();
  for (const folder of folders) {
    depths.set(folder.id, folder.parentId ? (depths.get(folder.parentId) ?? 0) + 1 : 0);
  }

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      const folder = await createFolder(projectId, trimmed);
      setCreating(false);
      setName("");
      onChoose(folder.id);
    } catch (cause) {
      onError(friendly(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="session-folders-picker">
      <button
        type="button"
        aria-pressed={current === null}
        className="session-folders-picker__row"
        disabled={busy}
        onClick={() => onChoose(null)}
      >
        <Icon icon={FolderIcon} size="sm" className="session-folders-picker__glyph" />
        <span className="session-folders-picker__label">{tr("sessionfolders.noFolder")}</span>
        {current === null && <Icon icon={CheckIcon} size="sm" className="session-folders-picker__check" />}
      </button>
      {folders.map((folder) => {
        const checked = current === folder.id;
        return (
          <button
            key={folder.id}
            type="button"
            aria-pressed={checked}
            className="session-folders-picker__row"
            style={depthStyle(depths.get(folder.id) ?? 0)}
            disabled={busy}
            onClick={() => onChoose(folder.id)}
          >
            <Icon icon={FolderIcon} size="sm" className="session-folders-picker__glyph" />
            <span className="session-folders-picker__label">{folder.name}</span>
            {checked && <Icon icon={CheckIcon} size="sm" className="session-folders-picker__check" />}
          </button>
        );
      })}
      {Boolean(loadError) && folders.length === 0 && (
        <p className="session-folders-dialog__error" role="alert">{tr("sessionfolders.error.load")}</p>
      )}
      {creating ? (
        <form
          className="session-folders-picker__new"
          onSubmit={(event) => { event.preventDefault(); void create(); }}
        >
          <Icon icon={FolderIcon} size="sm" className="session-folders-picker__glyph" />
          <TextInput
            className="session-folders-picker__input"
            value={name}
            autoFocus
            uiSize="sm"
            placeholder={tr("sessionfolders.folderNamePlaceholder")}
            aria-label={tr("sessionfolders.folderNamePlaceholder")}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              setCreating(false);
            }}
          />
          <Button type="submit" size="sm" variant="quiet" busy={saving} disabled={!name.trim() || saving}>
            {tr("sessionfolders.create")}
          </Button>
        </form>
      ) : (
        <button
          type="button"
          className="session-folders-picker__row session-folders-picker__row--new"
          disabled={busy}
          onClick={() => setCreating(true)}
        >
          <Icon icon={FolderIcon} size="sm" className="session-folders-picker__glyph" />
          <span className="session-folders-picker__label">{tr("sessionfolders.newFolderInline")}</span>
        </button>
      )}
    </div>
  );
}

/** One indent step per nesting level, from the list's own spacer token. */
function depthStyle(depth: number) {
  return { "--session-folders-depth": String(depth) } as CSSProperties;
}
