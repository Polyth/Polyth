// Space switcher: the one piece of tenancy that is visible in the shell.
//
// On desktop it is the chat title's first crumb — "[S] studio / <chat>" —
// and, with no chat open, the crumb alone; in the Sidebar drawer it is the
// same glyph and name with a caret. Everything it shows is already
// authorized: the server only ever returns Spaces this identity belongs to,
// so there is no client-side filtering here to get wrong. The menu
// (spaceMenu.tsx) is the phone Navigator's too; managing Spaces is
// Settings → Spaces.
import { useEffect } from "react";
import { tr } from "../i18n/index.ts";
import { Icon } from "../icons.tsx";
import { activeJoinedSpace, activeSpace, loadSpaces, useSpaces } from "../spaces.ts";
import { Menu } from "./ui/index.ts";
import { useSlotVersion } from "./slots/SlotHost.ts";
import { SpaceGlyph, spaceMenuEntries } from "./spaceMenu.tsx";

export default function SpaceSwitcher({ placement = "title", slash = false }: {
  /** "title": the chat title's quiet crumb, its caret only while open.
   *  "drawer": the drawer's tool row, its caret always shown. */
  placement?: "title" | "drawer";
  /** Followed by the chat's title: draw the crumb's "/". */
  slash?: boolean;
}) {
  const state = useSpaces();
  // A package adds Settings → Spaces sections after boot: re-read when it does.
  useSlotVersion();

  useEffect(() => { void loadSpaces(); }, []);

  // A single Space is the default installation. Showing a switcher with one
  // entry would be noise, so it only appears once there is a choice to make:
  // another Space here, or one joined on another Polyth server.
  if (state.status !== "ready" || state.spaces.length + state.joined.length < 2) return null;

  const current = activeSpace(state) ?? activeJoinedSpace(state);

  return (
    <>
      <Menu
        label={tr("spaces.switcherLabel", { name: current?.name ?? "" })}
        title={tr("spaces.title")}
        entries={spaceMenuEntries(state)}
        align="start"
        className="space-menu"
      >
        {(trigger) => (
          <button
            {...trigger}
            type="button"
            className={`space-crumb header-control${placement === "drawer" ? " space-crumb--drawer" : ""}`}
            disabled={state.switching}
          >
            {current && <SpaceGlyph space={current} />}
            <span className="space-crumb-name" dir="auto">{current?.name ?? tr("spaces.title")}</span>
            {(placement === "drawer" || trigger["aria-expanded"]) && <Icon.chevronDown />}
          </button>
        )}
      </Menu>
      {slash && <span className="space-crumb-slash" aria-hidden="true">/</span>}
    </>
  );
}
