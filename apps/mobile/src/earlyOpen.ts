import { shouldAutoReconnect } from "./connectionUi.ts";
import { prestartedLaunch } from "./nativePolythLink.ts";
import type { ProxyLaunch } from "./polythLink.ts";
import { isPolythLinkLoopbackOrigin, type MobileLaunch } from "./runtime.ts";

/** How long the bundled page waits to be replaced by the server's page before
 *  it gives the launch to the connection screen after all. WKWebView drops a
 *  navigation it cannot make without any event. */
export const EARLY_OPEN_STALL_MS = 3_000;

/** A launch the connection screen would answer by re-opening the last server
 *  without showing anything: nothing was tapped, scanned, picked or reported,
 *  and no server known by its address competes for "last". The rule for what
 *  re-opens by itself is the screen's own (`shouldAutoReconnect`). */
export function opensLastServerUnasked(launch: MobileLaunch): boolean {
  if (launch.kind !== "connect") return false;
  if (launch.error || launch.switchTo || launch.addServer || launch.resume) return false;
  if (launch.preferred || launch.recent.length > 0) return false;
  return shouldAutoReconnect({
    selectServer: launch.selectServer,
    pendingPair: launch.pendingPair,
    hasPendingPush: Boolean(launch.pendingPushOpen),
    deepLinkPath: launch.deepLinkPath,
  });
}

export interface EarlyOpenDeps {
  /** The native app's session for the last server, if it holds one. Asked for
   *  while the launch is still being read, so it is a promise already running. */
  prestarted: Promise<ProxyLaunch | undefined>;
  navigate(url: string): void;
  wait(ms: number): Promise<void>;
}

/** Sends a plain launch straight to the last server's page, without loading
 *  and rendering the connection screen first.
 *
 *  The native app opens that server's session when its process starts, so by
 *  the time this page's script runs the session's origin is being served, and
 *  the page loads from it while the link finishes its handshake.
 *
 *  Resolves `false` when the launch is the connection screen's after all: it
 *  is not a plain one, there is no such session, or the navigation did not
 *  happen. When the navigation does happen this document is gone before the
 *  promise settles. */
export async function openLastServerEarly(launch: MobileLaunch, deps: EarlyOpenDeps): Promise<boolean> {
  if (!opensLastServerUnasked(launch)) return false;
  const prestarted = await deps.prestarted;
  if (!prestarted) return false;
  let target: URL;
  try {
    target = new URL(prestarted.bootstrapUrl);
  } catch {
    return false;
  }
  // Only ever the app's own local proxy, at the origin it reported.
  if (target.origin !== prestarted.origin || !isPolythLinkLoopbackOrigin(target.origin)) return false;
  deps.navigate(target.toString());
  await deps.wait(EARLY_OPEN_STALL_MS);
  return false;
}

/** Asks the native app for its launch session. Call it before the launch is
 *  read: the answer costs one bridge round trip and never starts a dial. Only
 *  the bundled page asks; a server's own page is already where this leads. */
export function askForPrestartedLaunch(pageOrigin: string): Promise<ProxyLaunch | undefined> {
  if (isPolythLinkLoopbackOrigin(pageOrigin)) return Promise.resolve(undefined);
  return prestartedLaunch();
}
