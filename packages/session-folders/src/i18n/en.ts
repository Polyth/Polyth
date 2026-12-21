/**
 * Canonical English messages owned by the session-folders package. Every other
 * locale in this directory is checked against these keys.
 */
export const en = {
  "sessionfolders.newFolder": "New folder",
  "sessionfolders.folderNamePlaceholder": "Folder name",
  "sessionfolders.inParent": "in «{name}»",
  "sessionfolders.newChatIn": "New chat in «{name}»",
  "sessionfolders.menu": "Folder actions",
  "sessionfolders.rename": "Rename",
  "sessionfolders.newSubfolder": "New subfolder",
  "sessionfolders.description": "Description…",
  "sessionfolders.delete": "Delete",
  "sessionfolders.copyLink": "Copy link",
  "sessionfolders.linkCopied": "Folder link copied",
  "sessionfolders.moveTo": "Move to folder…",
  "sessionfolders.moveShort": "Folder…",
  "sessionfolders.noFolder": "No folder",
  "sessionfolders.newFolderInline": "New folder…",
  "sessionfolders.renameTitle": "Rename folder",
  "sessionfolders.noteTitle": "Folder description",
  "sessionfolders.notePlaceholder": "What belongs in this folder",
  "sessionfolders.deleteTitle": "Delete folder?",
  "sessionfolders.deleteMoveToParent": "Chats in it move to «{name}»",
  "sessionfolders.deleteLoose": "Chats in it stay in the project without a folder",
  "sessionfolders.deleteConfirm": "Delete «{name}»",
  "sessionfolders.moveTitle": "Move to folder",
  "sessionfolders.current": "Current folder",
  "sessionfolders.cancel": "Cancel",
  "sessionfolders.save": "Save",
  "sessionfolders.create": "Create folder",
  "sessionfolders.error.create": "Couldn’t create the folder",
  "sessionfolders.error.rename": "Couldn’t rename the folder",
  "sessionfolders.error.note": "Couldn’t save the description",
  "sessionfolders.error.delete": "Couldn’t delete the folder",
  "sessionfolders.error.move": "Couldn’t move the chats",
  "sessionfolders.error.load": "Couldn’t load the folders",
} as const;

export type SessionFoldersMessageKey = keyof typeof en;
export type SessionFoldersMessages = Record<SessionFoldersMessageKey, string>;
