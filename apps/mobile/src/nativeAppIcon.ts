import { Capacitor, registerPlugin } from "@capacitor/core";

/** The artworks the app icon can wear. `original` is the shipped gradient mark,
 *  `flat` the flat colour one, `mono` a single colour the OS themes (iOS dark
 *  appearance, Android 13+ themed icons). */
export type NativeAppIcon = "original" | "flat" | "mono";

const ICONS: readonly NativeAppIcon[] = ["original", "flat", "mono"];

interface NativeAppIconPlugin {
  /** `supported` is false where the OS cannot change the icon at runtime. */
  getIcon(): Promise<{ supported: boolean; icon: string }>;
  setIcon(options: { icon: NativeAppIcon }): Promise<{ icon: string }>;
}

const NativeAppIcon = registerPlugin<NativeAppIconPlugin>("PolythAppIcon");

const known = (value: unknown): NativeAppIcon | null =>
  typeof value === "string" && (ICONS as readonly string[]).includes(value) ? value as NativeAppIcon : null;

export function nativeAppIconAvailable(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("PolythAppIcon");
}

/** The icon the home screen shows now, or null when this build cannot switch. */
export async function nativeAppIcon(): Promise<NativeAppIcon | null> {
  if (!nativeAppIconAvailable()) return null;
  const status = await NativeAppIcon.getIcon();
  return status.supported === true ? known(status.icon) : null;
}

/** Switch the home-screen icon. Resolves to the icon native now shows (null
 *  when it cannot switch). iOS may confirm the change with a system alert. */
export async function setNativeAppIcon(icon: NativeAppIcon): Promise<NativeAppIcon | null> {
  if (!nativeAppIconAvailable() || !known(icon)) return null;
  return known((await NativeAppIcon.setIcon({ icon })).icon);
}
