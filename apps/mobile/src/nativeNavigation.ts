import { Capacitor, registerPlugin } from "@capacitor/core";

interface PolythNavigationPlugin {
  consumePendingUrl(): Promise<{ url?: string }>;
  allowServer(options: { origin: string }): Promise<{ origin: string }>;
  forgetServer(options: { origin: string }): Promise<void>;
}

const NativeNavigation = registerPlugin<PolythNavigationPlugin>("PolythNavigation");

export function nativeNavigationAvailable(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("PolythNavigation");
}

export async function consumeNativePendingUrl(): Promise<string | undefined> {
  if (!nativeNavigationAvailable()) return undefined;
  const { url } = await NativeNavigation.consumePendingUrl();
  return typeof url === "string" && url ? url : undefined;
}

/**
 * Lets the app's WebView load a server the person connected to by address.
 * The native side keeps the list and honours it only from the bundled
 * connection screen; without the plugin the WebView would hand the server to
 * the system browser, so connecting must stop with a message instead.
 */
export async function allowNativeServer(origin: string): Promise<void> {
  if (!nativeNavigationAvailable()) {
    throw new Error("This version of the app can't open a server by address. Update Polyth and try again.");
  }
  await NativeNavigation.allowServer({ origin });
}

export async function forgetNativeServer(origin: string): Promise<void> {
  if (!nativeNavigationAvailable()) return;
  await NativeNavigation.forgetServer({ origin }).catch(() => undefined);
}
