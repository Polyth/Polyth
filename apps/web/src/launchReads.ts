// What this launch's first screen reads from the server, asked for while the
// app's code still loads (@polyth/contracts/early-reads). The app asks for all
// of it anyway, a third of a second to a second later and all at once; then
// the reopened chat waited behind the rest for one of the page's six
// connections.
//
// The addresses must be exactly those the app asks for: launchReads.test.ts
// runs the app's own reads against this list.
import { startEarlyReads, type EarlyRead } from "@polyth/contracts/early-reads";
import { landedNativePushOpen } from "./nativePushOpen.ts";
import { parseAppUrl } from "./router.ts";

/** The project and chat the last launch left open on this device. */
export interface RememberedPlace {
  projectId: string | null;
  sessionId: string | null;
}

function rememberedPlace(): RememberedPlace {
  try {
    return {
      projectId: localStorage.getItem("polyth.activeProjectId") || null,
      sessionId: localStorage.getItem("polyth.activeSessionId") || null,
    };
  } catch {
    return { projectId: null, sessionId: null };
  }
}

/** In the order they are needed: the chat, then what the launch veil waits
 *  for, then the lists the packages start from. */
export function launchReadsFor(
  where: Pick<Location, "protocol" | "hostname" | "pathname" | "search">,
  remembered: RememberedPlace,
): EarlyRead[] {
  const linked = parseAppUrl(where.pathname, where.search);
  const projectId = linked.projectId ?? remembered.projectId;
  // A tapped notification opens its own chat, which only its inbox row names.
  const sessionId = landedNativePushOpen(where.search) ? null
    : linked.sessionId ?? (projectId === remembered.projectId ? remembered.sessionId : null);
  // The Link proxy mirrors the host's packages there (packages/webEntries.ts).
  const onLinkLoopback = where.protocol === "http:" && where.hostname === "127.0.0.1";
  return [
    { path: "/api/spaces", shared: true },
    ...(sessionId ? [
      { path: `/api/sessions/${sessionId}/events?afterSeq=0&limit=400&prefetch=1` },
      { path: `/api/sessions/${sessionId}` },
    ] : []),
    { path: "/api/settings/client" },
    { path: "/api/projects?iconRefs=1" },
    ...(projectId ? [{ path: `/api/git/status?projectId=${encodeURIComponent(projectId)}`, shared: true }] : []),
    { path: "/api/packages" },
    ...(onLinkLoopback ? [{ path: "/api/package-assets/manifest" }] : []),
  ];
}

/** Only where the server is known to serve this page's reads: in the phone app
 *  (its local proxy answers a paired device only) or once the authentication
 *  status says ready. An answer is only ever used by the app's own read. */
export function startLaunchReads(): void {
  startEarlyReads(launchReadsFor(location, rememberedPlace()));
}
