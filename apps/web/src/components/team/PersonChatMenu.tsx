// The menu of a person's row that has a direct chat: that row is where the
// chat is listed, so it carries what the chat can still be asked to do. A
// direct chat is never renamed, shared or archived (`sessionVerbs`).
import { useRef } from "react";
import type { SessionProjection } from "@polyth/contracts";
import { tr } from "../../i18n/index.ts";
import { errorFeedback, successFeedback, tapFeedback } from "../../haptics.ts";
import { deleteSession } from "../../init.ts";
import { confirmSessionDelete, sessionVerbs } from "../../sessionActions.ts";
import { setSessionMuted } from "../../sessionPeople.ts";
import { canManageSession } from "../../sessionSharing.ts";
import { friendlyError } from "../../settings.ts";
import { setUiError } from "../../store.ts";
import type { AlertOrigin } from "../../alerts.ts";
import { Icon as RowIcon } from "../../icons.tsx";
import { announce } from "../a11y/live.tsx";
import { BellIcon, DeleteIcon, Icon, Menu, MoreIcon, type MenuEntry } from "../ui/index.ts";

/** Mute, then Delete for a reader who may delete the chat. */
export function personChatMenuEntries(
  chat: SessionProjection,
  actions: { toggleMute: () => void; remove: (origin?: AlertOrigin) => void },
): MenuEntry[] {
  return [
    {
      id: "mute",
      label: chat.muted ? tr("sidebar.sessionlist.unmuteConversation") : tr("sidebar.sessionlist.muteConversation"),
      icon: BellIcon,
      onSelect: () => actions.toggleMute(),
    },
    ...(sessionVerbs(chat, canManageSession(chat)).delete ? [{
      id: "delete",
      label: tr("team.deleteChat"),
      icon: DeleteIcon,
      danger: true,
      onSelect: (context) => actions.remove(context?.origin),
    } satisfies MenuEntry] : []),
  ];
}

export default function PersonChatMenu({ chat, name, layout, open, onOpenChange }: {
  chat: SessionProjection;
  name: string;
  layout: "desktop" | "phone";
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const label = tr("sidebar.sessionlist.actionsForValue", { value: name });
  const fail = (error: unknown) => {
    errorFeedback();
    setUiError(friendlyError(tr("common.error"), error));
  };
  const toggleMute = () => {
    void setSessionMuted(chat.id, !chat.muted).catch(fail);
  };
  const remove = async (origin?: AlertOrigin) => {
    if (!await confirmSessionDelete(chat, { warnRunning: true, origin })) return;
    try {
      await deleteSession(chat.id);
      successFeedback();
      announce(tr("sidebar.sessionlist.deletedValue", { label: name }));
    } catch (error) {
      fail(error);
    }
  };
  return (
    <Menu
      label={label}
      title={name}
      align="end"
      {...(layout === "phone" ? { phonePresentation: "popover" as const } : {})}
      open={open}
      onOpenChange={onOpenChange}
      returnFocusRef={triggerRef}
      entries={personChatMenuEntries(chat, { toggleMute, remove: (origin) => void remove(origin) })}
    >
      {(trigger) => (
        <button
          {...trigger}
          ref={(node) => {
            triggerRef.current = node;
            const ref = trigger.ref;
            if (typeof ref === "function") ref(node);
            else if (ref && typeof ref === "object") ref.current = node;
          }}
          type="button"
          className={layout === "phone" ? "mobile-nav-more" : "session-menu-trigger"}
          title={label}
          aria-label={label}
          onClick={() => {
            tapFeedback();
            trigger.onClick();
          }}
        >
          {layout === "phone" ? <Icon icon={MoreIcon} /> : <RowIcon.more />}
        </button>
      )}
    </Menu>
  );
}
