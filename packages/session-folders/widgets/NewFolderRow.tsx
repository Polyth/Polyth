// The project row's New folder button and the inline row that names the folder
// right there in the list — no dialog, no spinner: Enter files it, Escape or an
// empty blur closes the row again.
import { useEffect, useRef, useState } from "react";
import { Icon, IconButton, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { AddProjectIcon as FolderPlusIcon, FolderIcon } from "../../../apps/web/src/components/ui/icons.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import type { ProjectCreateSlotContext } from "@polyth/web-sdk";
import { createFolder } from "./client.ts";
import { startFolderCreation, stopFolderCreation, useFolderCreation } from "./creating.ts";

export function NewFolderButton({ projectId, placement, closeMenu, openList }: Pick<ProjectCreateSlotContext, "projectId" | "placement" | "closeMenu" | "openList">) {
  // The phone draws it as the first entry of the project's ⋯ menu, text only
  // like the host's own entries there.
  if (placement === "menu") {
    return (
      <button
        type="button"
        role="menuitem"
        data-menu-entry="session-folders.new"
        className="ui-menu-item session-folders-create-entry"
        onClick={() => {
          closeMenu?.();
          startFolderCreation({ projectId });
          openList();
        }}
      >
        <span className="ui-menu-item-copy"><span className="ui-menu-item-label">{tr("sessionfolders.newFolder")}</span></span>
      </button>
    );
  }
  return (
    <IconButton
      icon={FolderPlusIcon}
      label={tr("sessionfolders.newFolder")}
      title={tr("sessionfolders.newFolder")}
      size="sm"
      className="session-folders-create"
      onClick={() => {
        startFolderCreation({ projectId });
        openList();
      }}
    />
  );
}

export function NewFolderRow({ projectId, friendly }: { projectId: string; friendly: (cause: unknown) => string }) {
  const creation = useFolderCreation();
  if (!creation || creation.projectId !== projectId) return null;
  // Remount per request, so the input always starts empty and focused.
  const key = creation.parentId ?? "";
  return (
    <NewFolderForm
      key={key}
      projectId={projectId}
      {...(creation.parentId ? { parentId: creation.parentId } : {})}
      {...(creation.parentName ? { parentName: creation.parentName } : {})}
      friendly={friendly}
    />
  );
}

function NewFolderForm({ projectId, parentId, parentName, friendly }: {
  projectId: string;
  parentId?: string;
  parentName?: string;
  friendly: (cause: unknown) => string;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  // The button may live in a drawer or on the phone; focus only once it exists.
  useEffect(() => {
    const field = input.current;
    if (!field) return;
    field.focus();
  }, []);

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await createFolder(projectId, trimmed, parentId);
      stopFolderCreation();
    } catch (cause) {
      setError(friendly(cause));
      setBusy(false);
      input.current?.focus();
    }
  };

  return (
    <form
      className="session-folders-new"
      aria-label={parentName ? tr("sessionfolders.newSubfolder") : tr("sessionfolders.newFolder")}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
    >
      <div className="session-folders-new__row">
        <Icon icon={FolderIcon} size="sm" className="session-folders-new__glyph" />
        <TextInput
          ref={input}
          className="session-folders-new__input"
          value={name}
          placeholder={tr("sessionfolders.folderNamePlaceholder")}
          aria-label={tr("sessionfolders.folderNamePlaceholder")}
          invalid={error !== null}
          maxLength={120}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              stopFolderCreation();
            }
          }}
          onBlur={(event) => {
            const next = event.relatedTarget;
            // A click on the row's own controls is not leaving it.
            if (next instanceof Node && event.currentTarget.form?.contains(next)) return;
            if (!name.trim()) stopFolderCreation();
          }}
        />
      </div>
      {parentName && <p className="session-folders-new__hint">{tr("sessionfolders.inParent", { name: parentName })}</p>}
      {error && <p className="session-folders-new__error" role="alert">{error}</p>}
    </form>
  );
}
