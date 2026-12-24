// The faces a launch's first screen is set in, asked for before its first
// layout. Left to that layout to find, they arrived after it, and the browser
// laid the whole chat out a second time while the launch veil waited.
import { tr } from "./i18n/index.ts";

/** `shown`: text the last launch showed. Its letters name the parts of a face
 *  this one needs (the Cyrillic of a face is a file of its own). */
export function askForFirstScreenFonts(shown: string | null): void {
  const fonts = typeof document === "undefined" ? undefined : (document as Document & { fonts?: FontFaceSet }).fonts;
  if (typeof fonts?.load !== "function") return;
  const letters = [...new Set(tr("launch.openingWorkspace") + (shown ?? ""))].join("");
  const root = getComputedStyle(document.documentElement);
  for (const stack of [root.getPropertyValue("--ui-font-family"), root.getPropertyValue("--mono")]) {
    if (stack.trim()) void fonts.load(`16px ${stack}`, letters).catch(() => undefined);
  }
}
