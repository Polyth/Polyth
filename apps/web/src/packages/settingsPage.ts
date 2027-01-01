import { createElement, type ComponentType } from "react";
import type { SettingsNavigationTarget, SettingsPageContainer, SettingsPageGroup, SettingsPageRedirect } from "@polyth/web-sdk";
import { getLocale, trText } from "../i18n/index.ts";
import { listSlots, registerSlot } from "../slots.ts";
import type { SettingsSearchItem } from "../settings/registry.ts";

export type { SettingsPageGroup };

interface PackageSettingsPage {
  id: string;
  packageId?: string;
  label: string;
  group: SettingsPageGroup;
  icon?: string;
  order?: number;
  primary?: boolean;
  partOf?: SettingsPageContainer;
  nav?: boolean;
  redirect?: SettingsPageRedirect;
  component: ComponentType<{ settingsTarget?: SettingsNavigationTarget }>;
  settingsItems?: SettingsSearchItem[];
  words?: (locale: string) => object;
}

export function installSettingsPage(page: PackageSettingsPage): () => void {
  const ownerPackageId = page.packageId ?? "host";
  return registerSlot(
    "settings.pages",
    page.id,
    (props) => createElement(
      page.component,
      { settingsTarget: props.settingsTarget as SettingsNavigationTarget | undefined },
    ),
    page.order ?? 0,
    {
      label: page.label,
      group: page.group,
      ...(page.icon ? { icon: page.icon } : {}),
      ...(typeof page.order === "number" ? { order: page.order } : {}),
      ...(page.primary === true ? { primary: true } : {}),
      ...(page.partOf ? { partOf: page.partOf } : {}),
      ...(page.nav === false ? { nav: false } : {}),
      ...(page.redirect ? { redirect: page.redirect } : {}),
      packageId: ownerPackageId,
      pageId: page.id,
      ...(page.settingsItems ? { settingsItems: page.settingsItems } : {}),
      ...(page.words ? { words: page.words } : {}),
    },
    ownerPackageId,
  );
}

// The host's own pages' glyphs; a package's page wears the icon it declares.
const HOST_PAGE_ICONS: Readonly<Record<string, string>> = {
  general: "settings",
  appearance: "palette",
  chat: "chat",
  notifications: "bell",
  sessions: "layers",
  behavior: "brain",
  projects: "files",
  packages: "package",
  users: "user",
  spaces: "layout-grid",
  "command-line": "terminal",
  about: "info",
  desktop: "network",
};

/** The glyph of a settings page, named by its own id or by its package's. */
export function settingsPageIcon(id: string, declared?: string): string {
  const icon = HOST_PAGE_ICONS[id] ?? declared
    ?? listSlots("settings.pages").find(({ meta }) => meta?.pageId === id || meta?.packageId === id)?.meta?.icon;
  return typeof icon === "string" ? icon : "settings";
}

/** An English name on a settings page in the person's words: those of the
 *  page, when it keeps its own, or a catalog's. `Text size: Code` is two such
 *  names. */
export function settingsText(english: string, area: string): string {
  const words = listSlots("settings.pages").find(({ meta }) => meta?.packageId === area && meta.words)?.meta!.words as PackageSettingsPage["words"];
  const name = words && Object.entries(words("en")).find(([, text]) => text === english)?.[0];
  const own = name && (words(getLocale()) as Record<string, unknown>)[name];
  if (typeof own === "string") return own;
  const shared = trText(english, area);
  if (shared) return shared;
  const parts = english.split(": ");
  return parts.length > 1 ? parts.map((part) => settingsText(part, area)).join(": ") : english;
}

export function combineUnregister(...unregister: Array<() => void>): () => void {
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    for (let index = unregister.length - 1; index >= 0; index--) unregister[index]!();
  };
}
