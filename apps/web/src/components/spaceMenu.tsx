// The Space menu, shared by the chat title's Space crumb (SpaceSwitcher.tsx),
// the phone Navigator's title (MobileNavigator.tsx) and the Sidebar drawer,
// and the Space glyph they all draw.
//
// A Space reads as a project one level up: its glyph is an outlined monogram
// in the project glyph's ink, and on a roomy row (Settings → Spaces) a Space
// on another server (one joined through Polyth Link) carries the same globe
// as an SSH project. The menu is one flat list — no server headings — whose
// rows keep one height: a Space on another server says so at the row's end
// (its server, when the name does not already say it, and a quiet globe).
// Then one row of actions: "New space…" with a gear for Manage spaces.
// Joining another server lives on Settings → Spaces.
import { useMemo, type CSSProperties, type ReactNode } from "react";
import { isSpaceColor, isSpaceIcon, type JoinedSpaceDto, type SpaceSummaryDto } from "@polyth/contracts";
import { Icon as AppIcon } from "../icons.tsx";
import { tr } from "../i18n/index.ts";
import { confirmAlert, promptAlert } from "../alerts.ts";
import { openSettingsPage } from "../store.ts";
import { createSpace, getSpacesState, switchSpace, type SpacesState } from "../spaces.ts";
import { PlusIcon, SettingsIcon, type MenuAction, type MenuEntry } from "./ui/index.ts";
import { ProjectIconBody } from "./ProjectGlyph.tsx";
import { isSafePersistedProjectIcon } from "../projectIconPicker.ts";

/** Settings → Spaces (SpacesPage.tsx). */
export const SPACES_SETTINGS_PAGE = "spaces";

/** Sections other packages add to Settings → Spaces. A contribution whose
 *  `meta.joinsServers` is true handles the page's `join` target. */
export const SPACES_SECTIONS_SLOT = "settings.spaces.sections";

export type AnySpace = SpaceSummaryDto | JoinedSpaceDto;

/** Whether a Space lives on another server (joined through Polyth Link). */
export const isJoinedSpace = (space: AnySpace): space is JoinedSpaceDto => "connectionId" in space;

/** What the person calls a Space here. A Space on another server answers with
 *  its `displayName`: their own label, else that server's label when it
 *  shares a single Space with them, else the other server's name for it. */
export const spaceName = (space: AnySpace): string =>
  (isJoinedSpace(space) ? space.displayName?.trim() : "") || space.name;

/** The server a joined Space is on, when its shown name does not already say
 *  so (a server that shares one Space is called by the server's own label). */
export const spaceServerNote = (space: AnySpace): string | null => {
  if (!isJoinedSpace(space)) return null;
  const server = space.serverLabel.trim();
  return server && server.toLocaleLowerCase() !== spaceName(space).trim().toLocaleLowerCase() ? server : null;
};

/** Every Space the person can open, this server's first, in the server's order. */
export const allSpaces = (state: Pick<SpacesState, "spaces" | "joined">): AnySpace[] =>
  [...state.spaces, ...state.joined];

/** The icon a Space's glyph may draw, or "" for its monogram. A Space on
 *  another server sends its own, so the glyph checks every one: the shared
 *  shape rule, and that an SVG holds no script and loads nothing. */
export const spaceIcon = (space: AnySpace): string =>
  isSpaceIcon(space.icon) && isSafePersistedProjectIcon(space.icon) ? space.icon : "";

/** A Space's glyph. With an icon of its own (Settings → Spaces) it is that
 *  icon, in the Space's colour when it has one; otherwise an outlined
 *  monogram of the name the person sees, filled with that colour. On another
 *  server it carries the SSH project's globe; `bare` leaves the globe out:
 *  at the chat title's and a menu row's size it would sit on the mark. */
export function SpaceGlyph({ space, className, bare = false }: {
  space: AnySpace;
  className?: string | undefined;
  bare?: boolean;
}): ReactNode {
  const initial = Array.from(spaceName(space).trim())[0]?.toLocaleUpperCase() ?? "?";
  const icon = useMemo(() => spaceIcon(space), [space.icon]);
  const color = isSpaceColor(space.color) ? space.color : undefined;
  const mark = (
    <span
      className="space-mark"
      data-filled={color ? "" : undefined}
      style={color ? { "--space-mark-fill": color } as CSSProperties : undefined}
      aria-hidden="true"
    >
      {/* SVG text is not snapped to the pixel grid as HTML text is, so the
          letter keeps the ring's centre at any offset (styles.css). */}
      <svg className="space-mark-letter"><text x="50%" y="50%" textAnchor="middle">{initial}</text></svg>
    </span>
  );
  return (
    <span className={`project-glyph space-glyph${className ? ` ${className}` : ""}`}>
      {icon ? (
        <span className="space-icon" style={color ? { color } : undefined}>
          <ProjectIconBody icon={icon} loadingFallback={mark} />
        </span>
      ) : mark}
      {!bare && isJoinedSpace(space) && (
        <span className="project-remote-marker" role="img" aria-label={tr("spaces.anotherServer")} title={tr("spaces.anotherServer")}>
          <AppIcon.globe />
        </span>
      )}
    </span>
  );
}

/** The glyph in a menu row's icon column, sized like the row's glyphs. */
const glyphIcon = (space: AnySpace) =>
  (props?: { className?: string }) => <SpaceGlyph space={space} className={props?.className} bare />;

/** What a joined Space's row says at its end: its server when the name does
 *  not, "Offline" while it cannot be reached, and the globe that reads "on
 *  another server". */
export const spaceRemoteNote = (space: JoinedSpaceDto): string =>
  [spaceServerNote(space), space.online ? null : tr("spaces.offline")].filter(Boolean).join(" · ");

const remoteTrailing = (space: JoinedSpaceDto) => () => {
  const note = spaceRemoteNote(space);
  return (
    <span className="space-menu-remote">
      {note && <span className="ui-meta" dir="auto">{note}</span>}
      <span role="img" aria-label={tr("spaces.anotherServer")} title={tr("spaces.anotherServer")}><AppIcon.globe /></span>
    </span>
  );
};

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
 * The menu's entries: every Space in one flat list of one-line rows (a Space
 * on another server ends with its note and globe), then a separator and one
 * row of actions — "New space…" with a gear for Manage spaces (the gear alone
 * becomes "Manage spaces…" when the person may not create one). `extra`
 * actions (the phone's "Switch server") close the list.
 */
export function spaceMenuEntries(state: SpacesState, extra: readonly MenuEntry[] = []): MenuEntry[] {
  const row = (space: AnySpace): MenuEntry => ({
    id: `space:${space.id}`,
    label: spaceName(space),
    kind: "radio",
    checked: space.id === state.activeSpaceId,
    icon: glyphIcon(space),
    ...(isJoinedSpace(space) ? { trailing: remoteTrailing(space) } : {}),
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
