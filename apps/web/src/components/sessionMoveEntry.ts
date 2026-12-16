// A chat menu's one **Move to** row. The host's own Project… comes first, then
// the packages' destinations (`sidebar.session.move`: folder, checkout,
// isolated workspace), all in one list opened in place of the menu, so moving
// costs the menu one row and each destination needs one word.
import { createElement } from "react";
import type { SessionStatus } from "@polyth/contracts";
import { tr } from "../i18n/index.ts";
import SlotHost, { useSlotHasContent } from "./slots/SlotHost.ts";
import type { MenuEntry } from "./ui/Menu.tsx";
import { FileMoveIcon, FolderOpenIcon } from "./ui/icons.ts";

export interface SessionMoveEntryOptions {
  sessionId: string;
  status: SessionStatus;
  /** Opens the host's move-to-project dialog; omitted when the chat can't go
   *  to another project. */
  toProject?: (() => void) | undefined;
  /** Closes the menu after a package row ran. */
  closeMenu: () => void;
  /** Phone menus draw an icon on every row. */
  icon?: boolean;
}

/** The Move to row, or nothing when the chat can go nowhere. Packages only
 *  render their rows once the list opens, so the row shows whenever one is
 *  registered. With the Project… row alone it keeps its plain one-row form. */
export function useSessionMoveEntry({ sessionId, status, toProject, closeMenu, icon = false }: SessionMoveEntryOptions): MenuEntry[] {
  const packaged = useSlotHasContent("sidebar.session.move");
  if (!packaged) {
    return toProject
      ? [{ id: "move", label: tr("sessionMove.menu"), ...(icon ? { icon: FolderOpenIcon } : {}), onSelect: toProject }]
      : [];
  }
  return [{
    id: "move",
    label: tr("sessionMove.group"),
    ...(icon ? { icon: FileMoveIcon } : {}),
    entries: toProject
      ? [{ id: "move-project", label: tr("sessionMove.toProject"), icon: FolderOpenIcon, onSelect: toProject }]
      : [],
    content: createElement(SlotHost, {
      slot: "sidebar.session.move",
      context: { sessionId, status, closeMenu },
    }),
    onSelect: () => {},
  }];
}
