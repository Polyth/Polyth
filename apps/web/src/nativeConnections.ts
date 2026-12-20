import { chooseMobileServer, isNativeMobile, returnToMobileConnectionHub } from "@polyth/mobile/runtime";
import { registerCommand } from "./commands.ts";
import { desktopBridge, onRemoteDesktopSurface } from "./desktopBridge.ts";
import { tr } from "./i18n/index.ts";
import { notePageLeave } from "./pageLife.ts";

/** Only the native app has a connection hub to go back to. */
export const canSwitchMobileServer = (): boolean => isNativeMobile();

/** The desktop app can move its window to another server. */
export const canSwitchDesktopServer = (): boolean => desktopBridge()?.servers !== undefined;

/**
 * This computer runs its own server, so another server is a joined Space in its
 * shell and "Switch server" becomes "Join a server…". The window moves to a
 * server only on an explicit "Open in window", or when this computer only connects.
 */
export const desktopJoinsServers = (): boolean => {
  const bridge = desktopBridge();
  return bridge?.joinsServers === true && !onRemoteDesktopSurface() && typeof bridge.servers?.join === "function";
};

/** Opens this computer's shell on Settings → Spaces with the join dialog,
 *  optionally prefilled with an https address or a pairing link. */
export function joinDesktopServer(input?: string): void {
  void desktopBridge()?.servers?.join?.(input);
}

/** The app's native server menu at `trigger`, drawn by the main process. */
export function switchDesktopServer(trigger?: Element | null): void {
  const rect = trigger?.getBoundingClientRect();
  void desktopBridge()?.servers?.menu(rect && rect.width > 0
    ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
    : undefined);
}

/** This page is a client of a server elsewhere, through a local Link proxy. */
export const isLinkClientPage = (): boolean => isNativeMobile() || desktopBridge()?.linkProxy === true;

/** The open server's page lost its local proxy: go back and reconnect it.
 *  `cause` goes into the next page's launch timeline (pageLife.ts). */
export async function returnToConnectionHub(path: string, cause: string): Promise<void> {
  notePageLeave(cause);
  const servers = onRemoteDesktopSurface() ? desktopBridge()?.servers : undefined;
  if (servers) await servers.resume(path);
  else await returnToMobileConnectionHub(path, { resume: true });
}

/**
 * The app's native server menu at `trigger` (paired servers + Add server);
 * without a trigger, or where the menu cannot show, the connection hub's
 * server list.
 */
export function switchMobileServer(trigger?: Element | null): void {
  const rect = trigger?.getBoundingClientRect();
  void chooseMobileServer(rect && rect.width > 0
    ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
    : undefined);
}

export function installNativeConnectionCommands(): void {
  if (canSwitchDesktopServer()) {
    registerCommand({
      id: "desktop.switch-polyth",
      label: desktopJoinsServers() ? tr("nativeconnections.joinServer") : tr("nativeconnections.switchServer"),
      group: tr("desktop.settings.pageLabel"),
      keywords: ["connections", "servers", "hosts", "polyth link", "switch server", "join server", "space", "client"],
      run: () => { if (desktopJoinsServers()) joinDesktopServer(); else void desktopBridge()?.servers?.list(); },
    });
    return;
  }
  if (!canSwitchMobileServer()) return;
  registerCommand({
    id: "mobile.switch-polyth",
    label: tr("nativeconnections.switchServer"),
    group: tr("nativeconnections.group"),
    keywords: ["connections", "servers", "hosts", "polyth link", "switch server"],
    run: () => switchMobileServer(),
  });
}
