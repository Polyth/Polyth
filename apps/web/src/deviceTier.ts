// How much visual work this device can afford, decided once per device.
//
// The backdrop blur behind glass is the most expensive thing Polyth paints:
// each glass surface re-blurs what lies under it on every frame it or the
// content under it moves (a scrolling list under a glass header, a drawer
// sliding over the wallpaper). Old Android phones (Android 9 and older, under
// 4 GB of memory, or four cores or fewer) cannot keep up, so there the
// interface takes "Light effects" on its own: the same tinted surfaces over
// the wallpaper, a little denser, without the blur (deviceTier.css). Measured
// on the phone Navigator at 6x CPU: scrolling went from 30 to 60 frames a
// second. The person can override it per device (Settings → Appearance); the
// choice stays on this device, never synced, since it describes hardware.
//
// While light, <html> carries data-device-tier="lite".

import { useSyncExternalStore } from "react";

export type DeviceEffects = "auto" | "full" | "lite";
export type DeviceTier = "full" | "lite";

const STORAGE_KEY = "polyth.deviceEffects";

export interface DeviceSignals {
  userAgent: string;
  /** navigator.deviceMemory: GiB rounded down to a power of two (Chromium). */
  deviceMemory?: number;
  hardwareConcurrency?: number;
}

/** True for a phone or tablet that cannot afford glass. Only Android is
 *  judged: iPhones blur on the GPU without trouble, and desktops have their
 *  own low-resource switch (desktop.tsx). */
export function isWeakDevice(signals: DeviceSignals): boolean {
  const android = /\bAndroid (\d+)/i.exec(signals.userAgent);
  if (!android) return false;
  // Chrome's reduced user agent freezes this at 10; the app's WebView and
  // older browsers report the real version.
  const major = Number(android[1]);
  if (major > 0 && major < 10) return true;
  // 2 means under 4 GiB (6 GiB already reports 4).
  if (signals.deviceMemory !== undefined && signals.deviceMemory > 0 && signals.deviceMemory < 4) return true;
  if (signals.hardwareConcurrency !== undefined && signals.hardwareConcurrency > 0 && signals.hardwareConcurrency <= 4) return true;
  return false;
}

function currentSignals(): DeviceSignals {
  if (typeof navigator === "undefined") return { userAgent: "" };
  const nav = navigator as Navigator & { deviceMemory?: number };
  return {
    userAgent: nav.userAgent ?? "",
    ...(typeof nav.deviceMemory === "number" ? { deviceMemory: nav.deviceMemory } : {}),
    ...(typeof nav.hardwareConcurrency === "number" ? { hardwareConcurrency: nav.hardwareConcurrency } : {}),
  };
}

function readPreference(): DeviceEffects {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw === "full" || raw === "lite" ? raw : "auto";
  } catch {
    return "auto";
  }
}

let preference: DeviceEffects = readPreference();
let detectedWeak: boolean | null = null;
const listeners = new Set<() => void>();

/** What "auto" resolves to on this device. */
export function deviceLooksWeak(): boolean {
  detectedWeak ??= isWeakDevice(currentSignals());
  return detectedWeak;
}

export function resolveDeviceTier(choice: DeviceEffects, weak: boolean): DeviceTier {
  if (choice === "auto") return weak ? "lite" : "full";
  return choice;
}

export function getDeviceEffects(): DeviceEffects {
  return preference;
}

export function getDeviceTier(): DeviceTier {
  return resolveDeviceTier(preference, deviceLooksWeak());
}

/** Writes data-device-tier on <html>, only when it changes: an attribute on
 *  the root restyles the whole app. */
export function applyDeviceTier(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const tier = getDeviceTier();
  if (root.dataset.deviceTier !== tier) root.dataset.deviceTier = tier;
}

export function setDeviceEffects(next: DeviceEffects): void {
  if (next === preference) return;
  preference = next;
  try {
    if (next === "auto") globalThis.localStorage?.removeItem(STORAGE_KEY);
    else globalThis.localStorage?.setItem(STORAGE_KEY, next);
  } catch {
    // Best effort: the choice still holds for this launch.
  }
  applyDeviceTier();
  for (const listener of listeners) listener();
}

export function subscribeDeviceEffects(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useDeviceEffects(): DeviceEffects {
  return useSyncExternalStore(subscribeDeviceEffects, getDeviceEffects, () => "auto" as const);
}
