import { isSpaceIcon } from "@polyth/contracts";
import { loadAllowlistedIconifySvg, parseAllowlistedIconifyName, type IconifyFetch } from "./routes/iconify.ts";
import { ensureProjectIconSvgXmlns, normalizeIncomingProjectIcon, sanitizeProjectIconSvg, validProjectIcon } from "./projects.ts";

const invalid = (message: string) => Object.assign(new Error(message), { code: "invalid-input" });

function inlineAllowlistedIcon(name: string, svg: string): string {
  let clean = ensureProjectIconSvgXmlns(sanitizeProjectIconSvg(svg));
  if (!/^<svg[\s>]/i.test(clean)) throw invalid("Couldn’t prepare the selected project icon.");
  const openingEnd = clean.indexOf(">");
  clean = `${clean.slice(0, openingEnd + 1)}<metadata id="polyth-iconify">${name}</metadata>${clean.slice(openingEnd + 1)}`;
  return `data:image/svg+xml;base64,${Buffer.from(clean).toString("base64")}`;
}

/** Make an allowlisted Iconify name (`iconify:<set>:<name>` or a bare name)
 *  a sanitized inline SVG data URL. Any other icon is returned unchanged. */
export async function resolveIncomingIconify(icon: string, fetchImpl: IconifyFetch): Promise<string> {
  const name = parseAllowlistedIconifyName(icon.startsWith("iconify:") ? icon : (icon.includes("/") ? "" : icon));
  if (!name) return icon;
  return inlineAllowlistedIcon(name, await loadAllowlistedIconifySvg(name, fetchImpl));
}

/**
 * Prepare the icon of an incoming Space request: resolve an Iconify name,
 * decode, refuse or sanitize an SVG, then require the project-icon rule and
 * the Space cap. An empty string is kept: it clears the icon.
 */
export async function prepareSpaceIconInput(icon: unknown, fetchImpl: IconifyFetch): Promise<string> {
  if (typeof icon !== "string") throw invalid("icon must be a string");
  if (icon === "") return icon;
  const prepared = normalizeIncomingProjectIcon(await resolveIncomingIconify(icon.trim(), fetchImpl));
  if (!validProjectIcon(prepared) || !isSpaceIcon(prepared)) {
    throw invalid("icon must be a short glyph or an SVG, ICO or PNG image under 64 KiB");
  }
  return prepared;
}
