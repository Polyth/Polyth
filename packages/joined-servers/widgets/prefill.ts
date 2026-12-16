/**
 * What the join dialog may be prefilled with from a settings target (the
 * desktop app's "Join a server…" menu items pass an address along). The host
 * only carries the string; this section validates it, because it is the one
 * that acts on it: an https address (credentials, path and query dropped to its
 * origin) or a Link pairing link. Anything else, `http:` included, is ignored.
 */
const MAX_LINK = 16 * 1024;
const MAX_ADDRESS = 2048;

export function joinPrefill(raw: unknown): string | null {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > MAX_LINK) return null;
  if (/^polyth:\/\/pair\/?\?/.test(value)) return /[\u0000-\u001f\u007f\s]/.test(value) ? null : value;
  if (value.length > MAX_ADDRESS || !/^https:\/\//i.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
  return url.origin;
}
