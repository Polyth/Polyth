// The folder dialogs: rename, description, delete, and the folder picker. Each
// reads the cached folders so it opens with current values and closes as soon
// as its folder is gone (deleted elsewhere).
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button, Dialog, Textarea, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { SessionFolderDto } from "@polyth/contracts";
import { deleteFolder, moveSessions, renameFolder, setFolderNote, useFolders } from "./client.ts";
import { closeFolderDialog, useFolderDialog, type FolderDialogRequest, type MoveReport } from "./dialogs.ts";
import { FolderPicker } from "./FolderPicker.tsx";

export function FolderDialogsLayer({ host }: { host: WebPackageHost }) {
  const request = useFolderDialog();
  if (!request) return null;
  return <FolderDialog key={dialogKey(request)} host={host} request={request} onClose={closeFolderDialog} />;
}

function dialogKey(request: FolderDialogRequest): string {
  return request.kind === "move"
    ? `move:${request.projectId}:${request.sessionIds.join(",")}`
    : `${request.kind}:${request.folderId}`;
}

function FolderDialog({ host, request, onClose }: {
  host: WebPackageHost;
  request: FolderDialogRequest;
  onClose: () => void;
}) {
  const folders = useFolders(request.projectId);
  const folder = request.kind === "move" ? undefined : folders.find((candidate) => candidate.id === request.folderId);
  // The folder went away (deleted in another window): nothing left to edit.
  useEffect(() => {
    if (request.kind !== "move" && !folder) onClose();
  }, [request.kind, folder, onClose]);

  if (request.kind === "move") {
    return <MoveDialog host={host} projectId={request.projectId} sessionIds={request.sessionIds}
      {...(request.after ? { after: request.after } : {})} {...(request.report ? { report: request.report } : {})}
      onClose={onClose} />;
  }
  if (!folder) return null;
  if (request.kind === "rename") return <RenameDialog host={host} projectId={request.projectId} folder={folder} onClose={onClose} />;
  if (request.kind === "note") return <NoteDialog host={host} projectId={request.projectId} folder={folder} onClose={onClose} />;
  return <DeleteDialog host={host} projectId={request.projectId} folder={folder} folders={folders} onClose={onClose} />;
}

function RenameDialog({ host, projectId, folder, onClose }: {
  host: WebPackageHost;
  projectId: string;
  folder: SessionFolderDto;
  onClose: () => void;
}) {
  const [name, setName] = useState(folder.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();

  const submit = async () => {
    if (!trimmed || busy || trimmed === folder.name) return;
    setBusy(true);
    setError(null);
    try {
      await renameFolder(projectId, folder.id, trimmed);
      onClose();
    } catch (cause) {
      setError(host.errors.friendly(tr("sessionfolders.error.rename"), cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={tr("sessionfolders.renameTitle")}
      onClose={onClose}
      className="session-folders-dialog"
      initialFocus="input.session-folders-dialog__name"
      footer={(
        <>
          <Button variant="quiet" onClick={onClose}>{tr("sessionfolders.cancel")}</Button>
          <Button variant="primary" busy={busy} disabled={!trimmed || busy} onClick={() => void submit()}>
            {tr("sessionfolders.save")}
          </Button>
        </>
      )}
    >
      <form className="session-folders-dialog__form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <label className="session-folders-dialog__field">
          <span className="session-folders-dialog__label">{tr("sessionfolders.folderNamePlaceholder")}</span>
          <TextInput
            className="session-folders-dialog__name"
            value={name}
            maxLength={120}
            autoFocus
            invalid={error !== null}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        {error && <p className="session-folders-dialog__error" role="alert">{error}</p>}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}

function NoteDialog({ host, projectId, folder, onClose }: {
  host: WebPackageHost;
  projectId: string;
  folder: SessionFolderDto;
  onClose: () => void;
}) {
  const [note, setNote] = useState(folder.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await setFolderNote(projectId, folder.id, note);
      onClose();
    } catch (cause) {
      setError(host.errors.friendly(tr("sessionfolders.error.note"), cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={tr("sessionfolders.noteTitle")}
      onClose={onClose}
      className="session-folders-dialog"
      footer={(
        <>
          <Button variant="quiet" onClick={onClose}>{tr("sessionfolders.cancel")}</Button>
          <Button variant="primary" busy={busy} disabled={busy} onClick={() => void submit()}>
            {tr("sessionfolders.save")}
          </Button>
        </>
      )}
    >
      <form className="session-folders-dialog__form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <label className="session-folders-dialog__field">
          <span className="session-folders-dialog__label">{tr("sessionfolders.noteTitle")}</span>
          <Textarea
            className="session-folders-dialog__note"
            value={note}
            minRows={3}
            autoFocus
            placeholder={tr("sessionfolders.notePlaceholder")}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        {error && <p className="session-folders-dialog__error" role="alert">{error}</p>}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}

function DeleteDialog({ host, projectId, folder, folders, onClose }: {
  host: WebPackageHost;
  projectId: string;
  folder: SessionFolderDto;
  folders: readonly SessionFolderDto[];
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parent = folder.parentId ? folders.find((candidate) => candidate.id === folder.parentId) : undefined;

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await deleteFolder(projectId, folder.id);
      onClose();
    } catch (cause) {
      setError(host.errors.friendly(tr("sessionfolders.error.delete"), cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={tr("sessionfolders.deleteTitle")}
      onClose={onClose}
      className="session-folders-dialog"
      footer={(
        <>
          <Button variant="quiet" onClick={onClose}>{tr("sessionfolders.cancel")}</Button>
          <Button variant="danger" busy={busy} disabled={busy} onClick={() => void submit()}>
            {tr("sessionfolders.delete")}
          </Button>
        </>
      )}
    >
      <div className="session-folders-dialog__form">
        <p className="session-folders-dialog__text">{tr("sessionfolders.deleteConfirm", { name: folder.name })}</p>
        <p className="session-folders-dialog__text session-folders-dialog__text--quiet">
          {parent
            ? tr("sessionfolders.deleteMoveToParent", { name: parent.name })
            : tr("sessionfolders.deleteLoose")}
        </p>
        {error && <p className="session-folders-dialog__error" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}

function MoveDialog({ host, projectId, sessionIds, after, report, onClose }: {
  host: WebPackageHost;
  projectId: string;
  sessionIds: readonly string[];
  after?: () => void;
  report?: MoveReport;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The folder every chosen chat sits in, so the picker can mark it.
  const current = useCurrentFolder(host, sessionIds);

  const choose = async (folderId: string | null) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const outcome = await moveSessions(host.sessions, sessionIds, folderId);
    // The chats show where they went: the folder opens in the lists.
    if (folderId !== null && outcome.succeeded.length > 0) host.sessions.revealContainer?.(projectId, folderId);
    if (outcome.failed.length === 0) {
      if (report) report.report(tr("sessionfolders.moveTo"), outcome.succeeded.length, []);
      after?.();
      onClose();
      return;
    }
    if (report) report.report(tr("sessionfolders.moveTo"), outcome.succeeded.length, outcome.failed);
    setError(tr("sessionfolders.error.move"));
    setBusy(false);
  };

  return (
    <Dialog title={tr("sessionfolders.moveTitle")} onClose={onClose} className="session-folders-dialog"
      footer={<Button variant="quiet" onClick={onClose}>{tr("sessionfolders.cancel")}</Button>}>
      <FolderPicker
        projectId={projectId}
        current={current}
        busy={busy}
        friendly={(cause) => host.errors.friendly(tr("sessionfolders.error.create"), cause)}
        onChoose={(folderId) => void choose(folderId)}
        onError={setError}
      />
      {error && <p className="session-folders-dialog__error" role="alert">{error}</p>}
    </Dialog>
  );
}

/** The one folder all the chats sit in; undefined while they differ. */
function useCurrentFolder(host: WebPackageHost, sessionIds: readonly string[]): string | null | undefined {
  return useSyncExternalStore(
    host.sessions.subscribe,
    () => {
      const ids = new Set(sessionIds.map((sessionId) => host.sessions.get(sessionId)?.folderId ?? null));
      if (ids.size !== 1) return undefined;
      return [...ids][0] ?? null;
    },
    () => undefined,
  );
}
