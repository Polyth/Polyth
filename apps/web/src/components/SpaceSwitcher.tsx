// Space switcher: the one piece of tenancy that is visible in the shell.
//
// On desktop it is the mark inside the chat title's capsule — "[S] <chat> ⌄":
// the Space's monogram alone, its name in the tooltip and the menu. With no
// chat open the Space is the title, so the same capsule holds the mark, the
// name and a caret; in the Sidebar drawer it is the mark and name with a
// caret. Everything it shows is already authorized: the server only ever
// returns Spaces this identity belongs to, so there is no client-side
// filtering here to get wrong. The menu (spaceMenu.tsx) is the phone
// Navigator's too; managing Spaces is Settings → Spaces.
import { useEffect } from "react";
import { tr } from "../i18n/index.ts";
import { Icon } from "../icons.tsx";
import { activeJoinedSpace, activeSpace, loadSpaces, useSpaces } from "../spaces.ts";
import { Menu } from "./ui/index.ts";
import { useSlotVersion } from "./slots/SlotHost.ts";
import { SpaceGlyph, isJoinedSpace, spaceMenuEntries, spaceName } from "./spaceMenu.tsx";

/** "title": the mark inside the chat title's capsule (DesktopSessionStatus
 *  `mark`), the name in its tooltip.
 *  "lone": no chat is open, so the Space is the title: mark, name, caret, on
 *  the title's own capsule.
 *  "drawer": the drawer's tool row: mark, name, caret. */
type Placement = "title" | "lone" | "drawer";

const CLASS: Record<Placement, string> = {
  title: "space-crumb space-crumb--mark",
  lone: "space-crumb space-crumb--lone desktop-session-status-trigger header-control",
  drawer: "space-crumb space-crumb--drawer header-control",
};

export default function SpaceSwitcher({ placement = "title" }: { placement?: Placement }) {
  const state = useSpaces();
  // A package adds Settings → Spaces sections after boot: re-read when it does.
  useSlotVersion();

  useEffect(() => { void loadSpaces(); }, []);

  // A single Space is the default installation. Showing a switcher with one
  // entry would be noise, so it only appears once there is a choice to make:
  // another Space here, or one joined on another Polyth server.
  if (state.status !== "ready" || state.spaces.length + state.joined.length < 2) return null;

  const current = activeSpace(state) ?? activeJoinedSpace(state);
  const name = current ? spaceName(current) : tr("spaces.title");
  const label = tr("spaces.switcherLabel", { name });
  const markOnly = placement === "title";
  // The mark alone names nothing: its tooltip says which Space this is, and
  // that it is on another server when it is.
  const hint = [name, current && isJoinedSpace(current) ? tr("spaces.anotherServer") : null].filter(Boolean).join(" · ");

  return (
    <Menu
      label={label}
      title={tr("spaces.title")}
      entries={spaceMenuEntries(state)}
      align="start"
      className="space-menu"
    >
      {(trigger) => (
        <button
          {...trigger}
          type="button"
          className={CLASS[placement]}
          disabled={state.switching}
          {...(markOnly ? { "aria-label": label, title: hint } : {})}
        >
          {current && <SpaceGlyph space={current} bare />}
          {!markOnly && <span className="space-crumb-name" dir="auto">{name}</span>}
          {!markOnly && <Icon.chevronDown />}
        </button>
      )}
    </Menu>
  );
}
