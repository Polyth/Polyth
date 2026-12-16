import { Component, createElement, type ComponentType, type JSX, type ReactNode } from "react";
import type { WidgetDef } from "./widgets/catalog.ts";
import { capabilityIcon, capabilityOwner } from "./capabilities.ts";
import { packageIconGlyph } from "./components/settings/packageIconKeys.ts";
import { projectPackageIcon } from "./packages/projectRelevance.ts";
import type { LucideIcon } from "./components/ui/icons.ts";
import {
  AddIcon,
  AssistIcon,
  BellIcon,
  BranchIcon,
  ChatIcon,
  ClockIcon,
  CpuIcon,
  DatabaseIcon,
  EditIcon,
  FileDiffIcon,
  FileIcon,
  FolderIcon,
  HistoryIcon,
  PackageIcon,
  PluginIcon,
  QrCodeIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  ShieldIcon,
  TerminalIcon,
  WorkflowIcon,
} from "./components/ui/icons.ts";

export type RailIcon = () => JSX.Element;

const glyph = (Glyph: LucideIcon): RailIcon => () => createElement(Glyph, {
  size: 15,
  strokeWidth: 1.8,
  "aria-hidden": true,
});

const WidgetFallbackGlyph = glyph(PackageIcon);

/** Canonical monochrome icons of the host's own capabilities, surfaces and
 * widgets, and of the framework packages. A removable package is never named
 * here: its mark is the semantic `icon` of its `polyth.descriptor`
 * (`packageDescriptorMark`), so removing the package leaves nothing behind.
 * Related sub-surfaces share their package identity. */
export const RAIL_ICONS: Readonly<Record<string, RailIcon>> = {
  session: glyph(ChatIcon),
  files: glyph(FolderIcon),
  git: glyph(BranchIcon),
  terminal: glyph(TerminalIcon),
  context: glyph(DatabaseIcon),
  "models-agents": glyph(CpuIcon),
  "workspace-edit": glyph(EditIcon),
  events: glyph(HistoryIcon),
  // Extension diagnostics opens the package library; the shield belongs to permissions.
  diagnostics: glyph(PluginIcon),
  permissions: glyph(ShieldIcon),
  "notification-centre": glyph(BellIcon),
  "workspace-search": glyph(SearchIcon),
  // Polyth Link (pair a phone / remote access) registers as `tunnel`.
  tunnel: glyph(QrCodeIcon),
  // Server connection status widget (widgets/systemWidgets.tsx).
  system: glyph(ServerIcon),
  // Built-in shell actions (widgets/builtinMiniWidgets.tsx), resolved by widget id.
  "shell.search": glyph(SearchIcon),
  "shell.history": glyph(ClockIcon),
  "shell.settings": glyph(SettingsIcon),
  "shell.add-project": glyph(AddIcon),
  // Status-bar segments (widgets/statusbarWidgets.tsx), resolved by widget id.
  "statusbar.project": glyph(FolderIcon),
  "statusbar.branch": glyph(BranchIcon),
  "statusbar.editor": glyph(FileIcon),
  "statusbar.changes": glyph(FileDiffIcon),
  "statusbar.model": glyph(CpuIcon),
  "statusbar.agent": glyph(AssistIcon),
  "statusbar.workflow": glyph(WorkflowIcon),
  "statusbar.view": glyph(ChatIcon),
};

/** A package mark that throws must not take the rail down with it. */
class PackageMarkBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render(): ReactNode {
    return this.state.failed ? createElement(WidgetFallbackGlyph) : this.props.children;
  }
}

/** Marks supplied at runtime by managed plugins (`export const icon`), keyed by
 *  package id. They render with the same size/stroke as the host vocabulary. */
const packageIcons = new Map<string, RailIcon>();

export function registerPackageIcon(packageId: string, Mark: ComponentType<Record<string, unknown>>): () => void {
  const icon: RailIcon = () => createElement(PackageMarkBoundary, null, createElement(Mark, {
    size: 15,
    strokeWidth: 1.8,
    "aria-hidden": true,
  }));
  packageIcons.set(packageId, icon);
  return () => {
    if (packageIcons.get(packageId) === icon) packageIcons.delete(packageId);
  };
}

/** One stable RailIcon per capability mark, so a re-render never remounts it. */
const capabilityMarks = new WeakMap<ComponentType<Record<string, unknown>>, RailIcon>();

function capabilityMark(id: string): RailIcon | undefined {
  const Mark = capabilityIcon(id) as ComponentType<Record<string, unknown>> | undefined;
  if (!Mark) return undefined;
  let icon = capabilityMarks.get(Mark);
  if (!icon) {
    icon = () => createElement(PackageMarkBoundary, null, createElement(Mark, {
      size: 15,
      strokeWidth: 1.8,
      "aria-hidden": true,
    }));
    capabilityMarks.set(Mark, icon);
  }
  return icon;
}

/** One stable RailIcon per glyph a package descriptor names. */
const descriptorMarks = new Map<LucideIcon, RailIcon>();

/** The mark a package declares for itself (`polyth.descriptor.icon`). */
function packageDescriptorMark(packageId: string | undefined): RailIcon | undefined {
  const Glyph = packageId ? packageIconGlyph(projectPackageIcon(packageId)) : undefined;
  if (!Glyph) return undefined;
  let icon = descriptorMarks.get(Glyph);
  if (!icon) {
    icon = glyph(Glyph);
    descriptorMarks.set(Glyph, icon);
  }
  return icon;
}

const iconOf = (id: string): RailIcon | undefined =>
  capabilityMark(id) ?? RAIL_ICONS[id] ?? packageIcons.get(id) ?? packageDescriptorMark(id);

/** Every exact id first, then each id's package (`slot:` bridge prefix and
 *  `.sub` suffix stripped), so every page of a package shares its mark. */
export function railIconMatch(ids: readonly (string | undefined)[]): RailIcon | undefined {
  const bare = ids.filter((id): id is string => !!id)
    .map((id) => id.startsWith("slot:") ? id.slice("slot:".length) : id);
  for (const id of bare) {
    const icon = iconOf(id);
    if (icon) return icon;
  }
  for (const id of bare) {
    const icon = iconOf(id.split(".")[0] ?? "");
    if (icon) return icon;
  }
  // A capability without a mark of its own wears its package's.
  for (const id of bare) {
    const icon = packageDescriptorMark(capabilityOwner(id));
    if (icon) return icon;
  }
  return undefined;
}

/** Extensions without an icon get a neutral monochrome package glyph. */
export function railIconFor(id: string): RailIcon {
  return railIconMatch([id]) ?? WidgetFallbackGlyph;
}

/** Widget pickers use the same domain mark as panels and launchers. */
export function widgetIconFor(widget: Pick<WidgetDef, "id" | "pluginId" | "capabilities" | "ownerPackageId">): RailIcon {
  // A capability launcher (`capability:browser`) wears that capability's mark.
  const capability = widget.id.startsWith("capability:") ? widget.id.slice("capability:".length) : undefined;
  return railIconMatch([...(widget.capabilities ?? []), capability, widget.id, widget.pluginId])
    ?? packageDescriptorMark(widget.ownerPackageId)
    ?? WidgetFallbackGlyph;
}
