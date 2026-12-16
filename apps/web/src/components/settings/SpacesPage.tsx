// Settings → Spaces: the Spaces this person can open, in one place.
//
// This server's Spaces are listed, created, renamed, given an icon and
// deleted here. "In the navigator" says, per Space, which of its projects the
// navigator lists (spaceZones.ts): there is no Space switcher, every Space's
// projects show at once and opening one opens its Space.
// Below them, other packages add sections through `settings.spaces.sections`:
// Polyth Link shows the other servers joined, and joining one, so the user
// menu's "Join another server…" lands on this page.
//
// Renaming and deleting ask first (a name prompt; a destructive confirmation
// that says what goes), and every refusal says why instead of hiding a
// disabled button. The server still decides: it refuses deleting the default
// Space or the one in use, and anything a role does not allow.
import { useEffect, useState } from "react";
import type { SpaceSummaryDto } from "@polyth/contracts";
import type { SettingsNavigationTarget } from "@polyth/web-sdk";
import { tr } from "../../i18n/index.ts";
import { Icon as AppIcon } from "../../icons.tsx";
import { confirmAlert, promptAlert } from "../../alerts.ts";
import { deleteSpace, loadSpaces, renameSpace, useSpaces } from "../../spaces.ts";
import { useStore } from "../../store.ts";
import {
  setSpacePref,
  spacePref,
  startSpaceZones,
  useSpaceZonesState,
  type SpaceShowMode,
} from "../../spaceZones.ts";
import {
  Badge,
  Button,
  DeleteIcon,
  EditIcon,
  IconButton,
  Menu,
  MoreIcon,
  PlusIcon,
  Spinner,
  type MenuEntry,
} from "../ui/index.ts";
import SlotHost from "../slots/SlotHost.ts";
import { CheckGroup, ErrorState, Section, Seg } from "./parts.tsx";
import { roleText } from "./usersModel.ts";
import { rootProjects } from "@polyth/contracts";
import {
  SPACES_SECTIONS_SLOT,
  SpaceGlyph,
  allSpaces,
  createSpaceFromPrompt,
  spaceName,
  spaceRemoteNote,
  isJoinedSpace,
  type AnySpace,
} from "../spaceMenu.tsx";
import SpaceIconDialog from "./SpaceIconDialog.tsx";

const mayRename = (space: SpaceSummaryDto): boolean => space.role === "owner" || space.role === "admin";

export default function SpacesPage({ settingsTarget }: { settingsTarget?: SettingsNavigationTarget }) {
  const state = useSpaces();
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ title: string; text: string } | null>(null);
  // The Space whose icon is being chosen (SpaceIconDialog), by id.
  const [iconFor, setIconFor] = useState<string | null>(null);

  useEffect(() => { void loadSpaces(); }, []);

  const run = async (spaceId: string, title: string, action: () => Promise<void>) => {
    setBusy(spaceId);
    setFailure(null);
    try {
      await action();
    } catch (cause) {
      setFailure({ title, text: (cause as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const rename = async (space: SpaceSummaryDto) => {
    const next = (await promptAlert(tr("spaces.renamePrompt", { name: space.name }), {
      title: tr("spaces.renameTitle"),
      confirmLabel: tr("common.save"),
      placeholder: tr("spaces.namePlaceholder"),
      initialValue: space.name,
    }))?.trim();
    if (!next || next === space.name) return;
    await run(space.id, tr("spaces.renameFailed"), () => renameSpace(space.id, next));
  };

  const remove = async (space: SpaceSummaryDto, origin?: DOMRect) => {
    const confirmed = await confirmAlert(tr("spaces.deleteConfirm"), {
      title: tr("spaces.deleteTitle", { name: space.name }),
      confirmLabel: tr("common.delete"),
      destructive: true,
      ...(origin ? { origin } : {}),
    });
    if (confirmed) await run(space.id, tr("spaces.deleteFailed"), () => deleteSpace(space.id));
  };

  /** Why this Space cannot be deleted now, or null when it can. */
  const deleteBlocked = (space: SpaceSummaryDto): string | null => {
    if (space.role !== "owner") return tr("spaces.deleteOwnerOnly");
    if (space.isDefault) return tr("spaces.deleteDefault");
    if (space.id === state.activeSpaceId) return tr("spaces.deleteCurrent");
    return null;
  };

  const rowMenu = (space: SpaceSummaryDto): MenuEntry[] => {
    if (!mayRename(space)) return [];
    const blocked = deleteBlocked(space);
    return [
      { id: "rename", label: tr("spaces.rename"), icon: EditIcon, onSelect: () => { void rename(space); } },
      { id: "icon", label: tr("spaces.icon"), icon: AppIcon.image, onSelect: () => setIconFor(space.id) },
      {
        id: "delete",
        label: tr("spaces.delete"),
        icon: DeleteIcon,
        danger: true,
        disabled: blocked !== null,
        ...(blocked ? { detail: blocked } : {}),
        onSelect: (context) => { void remove(space, context?.origin); },
      },
    ];
  };

  const ready = state.status === "ready";
  const iconSpace = iconFor ? state.spaces.find((space) => space.id === iconFor) : undefined;

  return (
    <div className="spaces-page">
      <Section
        // Named like the menu heads it: the owner's name for this server and
        // "This server" beside it, so it never reads as another server.
        title={state.serverName ? (
          <span className="spaces-page-server">
            {state.serverName}
            <Badge>{tr("spaces.thisServer")}</Badge>
          </span>
        ) : tr("spaces.thisServer")}
        hint={tr("spaces.pageHint")}
        itemId="spaces.local"
        action={ready && state.canCreate ? (
          <Button size="sm" iconStart={PlusIcon} onClick={() => void createSpaceFromPrompt()}>
            {tr("spaces.newTitle")}
          </Button>
        ) : undefined}
      >
        {state.status === "error" && state.spaces.length === 0 ? (
          <ErrorState compact error={state.error ?? ""} onRetry={() => void loadSpaces()} />
        ) : !ready ? (
          <Spinner />
        ) : (
          <ul className="users-list spaces-list">
            {state.spaces.map((space) => {
              const current = space.id === state.activeSpaceId;
              const entries = rowMenu(space);
              const meta = [
                roleText(space.role).label,
                space.memberCount > 1 ? tr("spaces.members", { count: space.memberCount }) : null,
              ].filter(Boolean).join(" · ");
              return (
                <li key={space.id}>
                  <div className="user-row space-row" aria-busy={busy === space.id || undefined}>
                    <SpaceGlyph space={space} className="is-row" />
                    <span className="user-row-copy">
                      <span className="user-row-name">
                        <strong dir="auto">{space.name}</strong>
                        {current && <Badge tone="accent">{tr("spaces.current")}</Badge>}
                      </span>
                      <span className="user-row-meta ui-meta">{meta}</span>
                    </span>
                    {entries.length > 0 && (
                      <Menu label={tr("spaces.more", { name: space.name })} align="end" entries={entries}>
                        {(trigger) => (
                          <IconButton
                            {...trigger}
                            // Where SpaceIconDialog hands focus back: the menu
                            // item that opened it is gone by then.
                            data-space-more={space.id}
                            icon={MoreIcon}
                            size="sm"
                            label={tr("spaces.more", { name: space.name })}
                            disabled={busy !== null}
                          />
                        )}
                      </Menu>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {failure && <ErrorState compact title={failure.title} error={failure.text} />}
      </Section>
      {ready && allSpaces(state).length > 1 && <NavigatorShowSection />}
      <SlotHost slot={SPACES_SECTIONS_SLOT} placed={false} context={settingsTarget ? { settingsTarget } : {}} />
      {iconSpace && <SpaceIconDialog space={iconSpace} onClose={() => setIconFor(null)} />}
    </div>
  );
}

/** Which of each Space's projects the navigator lists: all, the chosen ones,
 *  or none. A preference of this device, kept per Space (spaceZones.ts), and
 *  the same whether the Space is open or not, so opening it never changes the
 *  list; only "Hide" waits until another Space is open. */
function NavigatorShowSection() {
  const state = useSpaces();
  const zones = useSpaceZonesState();
  const openProjects = useStore((s) => s.projectRegistry.projects);
  useEffect(() => { startSpaceZones(); }, []);
  const modes: Array<[SpaceShowMode, string]> = [
    ["all", tr("spaces.show.all")],
    ["chosen", tr("spaces.show.chosen")],
    ["hidden", tr("spaces.show.hidden")],
  ];
  const row = (space: AnySpace) => {
    const current = space.id === state.activeSpaceId;
    const pref = spacePref(zones.prefs, space.id);
    const mode: SpaceShowMode = pref.mode ?? "all";
    const projects = rootProjects(current ? openProjects : zones.lists[space.id]?.projects ?? []);
    const note = isJoinedSpace(space) ? spaceRemoteNote(space) : "";
    return (
      <li key={space.id}>
        <div className="user-row space-row space-show-row">
          <SpaceGlyph space={space} className="is-row" />
          <span className="user-row-copy">
            <span className="user-row-name"><strong dir="auto">{spaceName(space)}</strong></span>
            <span className="user-row-meta ui-meta" dir="auto">
              {current ? tr("spaces.show.current") : note || null}
            </span>
          </span>
          <Seg
            value={mode}
            options={modes}
            label={tr("spaces.show.label", { name: spaceName(space) })}
            onChange={(next) => setSpacePref(space.id, { mode: next })}
          />
        </div>
        {mode === "chosen" && (
          <div className="space-show-projects">
            {projects.length === 0 ? (
              <span className="ui-meta">{tr(zones.lists[space.id]?.status === "error" ? "spaces.zone.loadFailed" : "spaces.zone.noProjects")}</span>
            ) : (
              <CheckGroup
                label={tr("spaces.show.pick", { name: spaceName(space) })}
                columns={2}
                value={(pref.chosen ?? []).filter((id) => projects.some((project) => project.id === id))}
                options={projects.map((project) => ({ id: project.id, label: project.name || project.path }))}
                onChange={(chosen) => setSpacePref(space.id, { chosen })}
              />
            )}
          </div>
        )}
      </li>
    );
  };
  return (
    <Section title={tr("spaces.show.title")} hint={tr("spaces.show.hint")} itemId="spaces.navigator">
      <ul className="users-list spaces-list">{allSpaces(state).map(row)}</ul>
    </Section>
  );
}
