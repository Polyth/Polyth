// A chat's shareable link: `<origin>/p/<project>/s/<chat>`, the very address
// the router writes for it (`formatAppUrl`) and reads back (`parseAppUrl`).
// One helper builds it for every "Copy link" entry so none can drift from the
// parser that opens it.
import { shareableAddress } from "./components/settings/usersModel.ts";
import { formatAppUrl, parseAppUrl } from "./router.ts";

/** The link for a chat, or null when this page has no web address to build on
 *  (a native shell's own scheme). A local address is still a link that opens
 *  back on this same device. */
export function sessionLinkUrl(pageOrigin: string, projectId: string, sessionId: string): string | null {
  let origin = shareableAddress(pageOrigin);
  if (!origin) {
    try {
      const url = new URL(pageOrigin);
      if (url.protocol === "http:" || url.protocol === "https:") origin = url.origin;
    } catch { /* no address */ }
  }
  return origin && projectId && sessionId ? `${origin}${formatAppUrl(projectId, sessionId)}` : null;
}

/** What a chat menu's one copy row copies: the chat's link where the page has
 *  a web address, else its bare id. Both name the same chat wherever they are
 *  pasted (the composer and agents read the id inside a link), so a menu never
 *  offers the two side by side. */
export function sessionCopyTarget(pageOrigin: string | null, projectId: string, sessionId: string): { text: string; link: boolean } {
  const link = pageOrigin == null ? null : sessionLinkUrl(pageOrigin, projectId, sessionId);
  return link ? { text: link, link: true } : { text: sessionId, link: false };
}

/** The project and chat a link opens, or null when it names no chat. */
export function parseSessionLink(link: string): { projectId: string; sessionId: string } | null {
  let url: URL;
  try { url = new URL(link); } catch { return null; }
  const { projectId, sessionId } = parseAppUrl(url.pathname, url.search);
  return projectId && sessionId ? { projectId, sessionId } : null;
}

const ADDRESS = /^[a-z][a-z0-9+.-]*:\/\//i;
const CHAT_IN_PATH = /(?:^|\/)p\/[^/]+\/s\/([^/]+)\/?$/;

/** The chat id in an address that can name a chat: a web address of this app
 *  (on any host and under any base path, or its bare `/p/…/s/…` path), or one
 *  of the scheme links the same chat opens with (`polyth://open/p/…/s/…`,
 *  `polyth://open?session=…`). Whether there is such a chat is the caller's
 *  question. */
export function chatOfAddress(address: string): string | undefined {
  const path = address.startsWith("/p/");
  if (!path && !ADDRESS.test(address)) return undefined;
  let url: URL;
  try {
    url = new URL(path ? `polyth://open${address}` : address);
  } catch {
    return undefined;
  }
  const named = url.searchParams.get("session");
  if (named) return named;
  const match = CHAT_IN_PATH.exec(url.pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
}
