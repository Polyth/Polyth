// The Space menu, shared by the chat title's Space crumb (SpaceSwitcher.tsx),
// the phone Navigator's title (MobileNavigator.tsx) and the Sidebar drawer,
// and the Space glyph they all draw.
//
// A Space reads as a project one level up: its glyph is an outlined monogram
// in the project glyph's ink, and a Space on another server (one joined
// through Polyth Link) carries the same globe as an SSH project. The menu is
// one flat list — no server headings — then one row of actions: "New space…"
// with a gear for Manage spaces. Joining another server lives on Settings →
// Spaces.
import type { CSSProperties, ReactNode } from "react";
import type { JoinedSpaceDto, SpaceSummaryDto } from "@polyth/contracts";
import { Icon as AppIcon } from "../icons.tsx";
import { tr } from "../i18n/index.ts";
import { confirmAlert, promptAlert } from "../alerts.ts";
import { openSettingsPage } from "../store.ts";
import { createSpace, getSpacesState, switchSpace, type SpacesState } from "../spaces.ts";
import { PlusIcon, SettingsIcon, type MenuAction, type MenuEntry } from "./ui/index.ts";

/** Settings → Spaces (SpacesPage.tsx). */
export const SPACES_SETTINGS_PAGE = "spaces";

/** Sections other packages add to Settings → Spaces. A contribution whose
 *  `meta.joinsServers` is true handles the page's `join` target. */
export const SPACES_SECTIONS_SLOT = "settings.spaces.sections";

export type AnySpace = SpaceSummaryDto | JoinedSpaceDto;

/** Whether a Space lives on another server (joined through Polyth Link). */
export const isJoinedSpace = (space: AnySpace): space is JoinedSpaceDto => "connectionId" in space;

/** Every Space the person can open, this server's first, in the server's order. */
export const allSpaces = (state: Pick<SpacesState, "spaces" | "joined">): AnySpace[] =>
  [...state.spaces, ...state.joined];

/** A Space's glyph: an outlined monogram (filled with the Space's own colour
 *  when the person chose one), with the SSH project's globe when the Space is
 *  on another server. */
export function SpaceGlyph({ space, className }: {
  space: AnySpace;
  className?: string | undefined;
}): ReactNode {
  const initial = Array.from(space.name.trim())[0]?.toLocaleUpperCase() ?? "?";
  return (
    <span className={`project-glyph space-glyph${className ? ` ${className}` : ""}`}>
      <span
        className="space-mark"
        data-filled={space.color ? "" : undefined}
        style={space.color ? { "--space-mark-fill": space.color } as CSSProperties : undefined}
        aria-hidden="true"
      >
        {initial}
      </span>
      {isJoinedSpace(space) && (
        <span className="project-remote-marker" role="img" aria-label={tr("spaces.anotherServer")} title={tr("spaces.anotherServer")}>
          <AppIcon.globe />
        </span>
      )}
    </span>
  );
}

/** The glyph in a menu row's icon column, sized like the row's glyphs. */
const glyphIcon = (space: AnySpace) =>
  (props?: { className?: string }) => <SpaceGlyph space={space} className={props?.className} />;

/**
 * Ask for a name and create a Space. `open` switches into it, as the menu's
 * "New space…" does; the Spaces page stays where it is.
 */
export async function createSpaceFromPrompt({ open }: { open: boolean }): Promise<void> {
  const name = (await promptAlert(tr("spaces.newPrompt"), {
    title: tr("spaces.newTitle"),
    confirmLabel: tr("spaces.create"),
    placeholder: tr("spaces.namePlaceholder"),
  }))?.trim();
  if (!name) return;
  const before = new Set(getSpacesState().spaces.map((space) => space.id));
  try {
    await createSpace(name);
  } catch (cause) {
    await confirmAlert((cause as Error).message, {
      title: tr("spaces.createFailed"),
      confirmLabel: tr("common.close"),
      destructive: false,
    });
    return;
  }
  const created = getSpacesState().spaces.find((space) => !before.has(space.id));
  if (open && created) await switchSpace(created.id);
}

/**
 * The menu's entries: every Space in one flat list, then a separator and one
 * row of actions — "New space…" with a gear for Manage spaces (the gear alone
 * becomes "Manage spaces…" when the person may not create one). `extra`
 * actions (the phone's "Switch server") close the list.
 */
export function spaceMenuEntries(state: SpacesState, extra: readonly MenuEntry[] = []): MenuEntry[] {
  const row = (space: AnySpace): MenuEntry => ({
    id: `space:${space.id}`,
    label: space.name,
    kind: "radio",
    checked: space.id === state.activeSpaceId,
    icon: glyphIcon(space),
    ...(isJoinedSpace(space) && !space.online ? { detail: tr("spaces.offline") } : {}),
    disabled: state.switching,
    onSelect: () => { void switchSpace(space.id); },
  });
  const manage = () => openSettingsPage(SPACES_SETTINGS_PAGE);
  const actions: MenuAction = state.canCreate
    ? {
      id: "spaces:new",
      label: tr("spaces.newSpace"),
      icon: PlusIcon,
      onSelect: () => { void createSpaceFromPrompt({ open: true }); },
      secondary: { id: "spaces:manage", label: tr("spaces.manage"), icon: SettingsIcon, onSelect: manage },
    }
    : { id: "spaces:manage", label: tr("spaces.manage"), icon: SettingsIcon, onSelect: manage };
  return [...allSpaces(state).map(row), "separator", actions, ...extra];
}
