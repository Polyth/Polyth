// Settings lists its pages in two tabs: Main (the product's own settings) and
// Packages (one page per package). This module decides which tab a page
// belongs to and keeps the pages a person pinned from Packages into Main.
import type { SettingsPageContainer } from "@polyth/web-sdk";
import { accountStorageGet, accountStorageSet } from "../accountStorage.ts";

export type SettingsNavTab = "main" | "packages";

/** The id of the host's package library page: it leads the Packages tab. */
export const PACKAGE_LIBRARY_PAGE = "packages";

/** The host rows that gather several pages; each opens into a sub-row per
 *  page. The host owns their label and place. */
export const SETTINGS_CONTAINERS: readonly SettingsPageContainer[] = ["tools", "access"];

/** The host row a contributed page asks to list under (`partOf`). An
 *  installed (managed) package cannot join one. */
export function settingsPageContainer(
  meta: { packageId?: unknown; pluginId?: unknown; partOf?: unknown } | undefined,
): SettingsPageContainer | undefined {
  if (typeof meta?.pluginId === "string") return undefined;
  return SETTINGS_CONTAINERS.find((id) => id === meta?.partOf);
}

/**
 * Where a contributed page lists. A package's page goes under Packages unless
 * the package marks it `primary` or lists it under a host row (`partOf`) on
 * `host.settings.registerPage`; an installed (managed) package cannot claim
 * Main, whatever it declares. A page without a package owner is the host's own.
 */
export function settingsPageTab(
  meta: { packageId?: unknown; pluginId?: unknown; primary?: unknown; partOf?: unknown } | undefined,
): SettingsNavTab {
  if (typeof meta?.pluginId === "string") return "packages";
  const owner = meta?.packageId;
  if (typeof owner !== "string" || owner === "host") return "main";
  return meta?.primary === true || settingsPageContainer(meta) ? "main" : "packages";
}

/**
 * Settle which containers exist. A container shows while at least two of its
 * pages are listed. A page left alone (its neighbours' packages are off, or a
 * guardrail hides them) drops the container and lists as an ordinary page in
 * its own group.
 */
export function resolveSettingsContainers<T extends {
  container?: SettingsPageContainer;
  nav?: boolean;
  redirect?: unknown;
}>(pages: readonly T[]): T[] {
  const joins = (page: T) => !!page.container && page.nav !== false && !page.redirect;
  const members = new Map<SettingsPageContainer, number>();
  for (const page of pages) {
    if (joins(page)) members.set(page.container!, (members.get(page.container!) ?? 0) + 1);
  }
  return pages.map((page) => {
    if (!page.container) return page;
    if (joins(page) && (members.get(page.container) ?? 0) >= 2) return page;
    const { container: _alone, ...plain } = page;
    return plain as T;
  });
}

/** Whether a page shows in a tab's list: a pinned package page shows in both. */
export function settingsPageListedIn(
  page: { id: string; tab: SettingsNavTab },
  tab: SettingsNavTab,
  pinned: readonly string[],
): boolean {
  return tab === "packages" ? page.tab === "packages" : page.tab === "main" || pinned.includes(page.id);
}

/**
 * The tab the nav shows for the open page: the one the person chose while it
 * still lists that page, otherwise the first tab that does. A page opened from
 * search or a deep link therefore brings its own tab forward.
 */
export function settingsNavTabFor(
  page: { id: string; tab: SettingsNavTab },
  chosen: SettingsNavTab | null,
  pinned: readonly string[],
): SettingsNavTab {
  if (chosen && settingsPageListedIn(page, chosen, pinned)) return chosen;
  return settingsPageListedIn(page, "main", pinned) ? "main" : "packages";
}

// Pins are kept per account in this browser, like the last open page: they
// arrange this device's menu and are not synced.
const PINNED_KEY = "polyth.settings.pinnedPages";

export function readPinnedSettingsPages(): string[] {
  try {
    const value = JSON.parse(accountStorageGet(PINNED_KEY) ?? "[]") as unknown;
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))];
  } catch {
    return [];
  }
}

export function writePinnedSettingsPages(ids: readonly string[]): void {
  accountStorageSet(PINNED_KEY, JSON.stringify([...new Set(ids)]));
}

/** Pin order is the order pages were pinned in; unpinning removes the page. */
export function togglePinnedSettingsPage(pinned: readonly string[], pageId: string): string[] {
  return pinned.includes(pageId) ? pinned.filter((id) => id !== pageId) : [...pinned, pageId];
}
