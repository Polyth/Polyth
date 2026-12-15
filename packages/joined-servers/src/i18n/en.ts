/**
 * Canonical English messages owned by the joined-servers package. Every other
 * locale in this directory is checked against these keys.
 */
export const en = {
  "joinedServers.title": "Other Polyth servers",
  "joinedServers.hint": "Join a team’s Polyth to open its Spaces here.",
  "joinedServers.linkLabel": "Pairing link or server address",
  "joinedServers.linkHint": "Ask the owner of that server for an invitation link: it works for up to 7 days, once. A pairing link from their Polyth Link page works for 2 minutes, while they keep that window open to approve you. Or enter the https:// address of a Polyth server: you then approve the sign-in on that server.",
  "joinedServers.linkPlaceholder": "https://polyth.app/join#… / https://example.com",
  "joinedServers.approveLead": "Open {server}, check that this code is shown, and approve the sign-in there.",
  "joinedServers.userCode": "Code to approve",
  "joinedServers.openServer": "Open {server}",
  "joinedServers.join": "Join",
  "joinedServers.joinFailed": "Couldn’t join that server",
  "joinedServers.leaveFailed": "Couldn’t leave {server}",
  "joinedServers.dialogTitle": "Join {server}",
  "joinedServers.dialogTitleUnnamed": "Join a server",
  "joinedServers.connecting": "Contacting the server…",
  "joinedServers.fingerprint": "Server fingerprint: {fingerprint}",
  "joinedServers.checkWords": "Check that the other server shows these same words. If they match, choose Words match, then wait for its owner to approve.",
  "joinedServers.wordsMatch": "Words match",
  "joinedServers.waiting": "Waiting for the owner of {server} to approve…",
  "joinedServers.waitingForYou": "Waiting for you to approve it on {server}…",
  "joinedServers.success": "You joined {server}. Its Spaces are now in the Space switcher.",
  "joinedServers.noSpaces": "No Spaces yet",
  "joinedServers.rename": "Rename",
  "joinedServers.renameLabel": "Server name",
  "joinedServers.spaceRename": "Rename for me…",
  "joinedServers.spaceRenameLabel": "Name for you",
  "joinedServers.spaceRenameHint": "Leave empty to use the default name. Only you see this name.",
  "joinedServers.save": "Save",
  "joinedServers.leave": "Leave",
  "joinedServers.leaveTitle": "Leave {server}?",
  "joinedServers.leaveConfirm": "You will no longer open the Spaces of {server} here. To join again you need a new pairing link.",
  "joinedServers.backTitle": "You’re back in your own Space",
  "joinedServers.backBody": "You left {server}, so Polyth switched to your own Space.",
  "joinedServers.ok": "OK",
  "joinedServers.cancel": "Cancel",
  "joinedServers.online": "Online",
  "joinedServers.offline": "Offline",
} as const;

export type JoinedServersMessageKey = keyof typeof en;
export type JoinedServersMessages = Record<JoinedServersMessageKey, string>;
