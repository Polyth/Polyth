// What a pressed notification does before its target opens: nothing may stay in
// front of it, and a package that shows its automation's sessions on a page of
// its own (an agent) opens that page instead of the bare session.
import type { NotificationRecord } from "@polyth/contracts";
import type { NoticeOpenerDefinition } from "@polyth/web-sdk";
import { hideMobileWorkspaceHome } from "./mobileWorkspaceNavigation.ts";
import { getShellMode } from "./responsiveShell.ts";
import { listingClaimsPending, subscribeSessionListing } from "./sessionListing.ts";
import { getState, setRailPlugin, setSidebarOpen } from "./store.ts";

/** A launch by a tap waits this long for the packages to say what they open. */
const PACKAGES_WAIT_MS = 5_000;

/** Puts away the layers that would cover the target: the navigator drawer and,
 *  on a phone, the Workspace menu and a package window. Opening a chat or a
 *  page leaves the drawer alone, so without this the target opened behind it
 *  and the tap seemed to open the navigator. */
export function clearTheWay(): void {
  if (getState().sidebarOpen) setSidebarOpen(false);
  if (getShellMode() !== "phone") return;
  hideMobileWorkspaceHome();
  if (getState().railPlugin !== null) setRailPlugin(null);
}

const openers = new Map<string, NoticeOpenerDefinition["open"][]>();

/** `source` is the package a session's `origin` names. */
export function registerNoticeOpener(source: string, open: NoticeOpenerDefinition["open"]): () => void {
  openers.set(source, [...(openers.get(source) ?? []), open]);
  return () => {
    const left = (openers.get(source) ?? []).filter((one) => one !== open);
    if (left.length) openers.set(source, left);
    else openers.delete(source);
  };
}

/** Resolves once every package of this launch has registered, or after the wait. */
function packagesRegistered(waitMs: number): Promise<void> {
  if (!listingClaimsPending()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => { off(); clearTimeout(timer); resolve(); };
    const off = subscribeSessionListing(() => { if (!listingClaimsPending()) done(); });
    const timer = setTimeout(done, waitMs);
  });
}

/** True when the package whose automation the notice is about has shown it. */
export async function openedByPackage(
  { origin, sessionId, projectId }: Pick<NotificationRecord, "origin" | "sessionId" | "projectId">,
  waitMs = PACKAGES_WAIT_MS,
): Promise<boolean> {
  if (!origin || !sessionId) return false;
  if (!openers.has(origin.source)) await packagesRegistered(waitMs);
  const open = openers.get(origin.source)?.at(-1);
  if (!open) return false;
  try {
    return await open({ sessionId, projectId });
  } catch {
    return false; // the session itself opens
  }
}
