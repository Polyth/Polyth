import type { DesktopAppIcon } from "./types.ts";

/** The build resource the app icon is drawn from.
 *
 *  `original` keeps the two re-framed icons (Windows gets the 256px one its
 *  .ico tops out at); `flat` and `mono` are 512px for every platform. The mono
 *  mark follows the OS theme: white on a dark one, ink on a light one. All
 *  files are listed in package.json (`files` and `extraResources`). */
export function appIconFileName(variant: DesktopAppIcon, platform: NodeJS.Platform, dark: boolean): string {
  if (variant === "flat") return "icon-flat.png";
  if (variant === "mono") return dark ? "icon-mono-white.png" : "icon-mono-ink.png";
  return platform === "win32" ? "icon-win.png" : "icon.png";
}
