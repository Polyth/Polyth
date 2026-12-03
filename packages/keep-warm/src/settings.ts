// Per-Space keep-warm settings: a small revisioned document. Browser-safe parser.
import { AUTO_KEEP_WARM_DEFAULT_MINUTES, AUTO_KEEP_WARM_OPTIONS, isAutoKeepWarmMinutes } from "./autoPolicy.ts";

export const KEEP_WARM_PACKAGE_ID = "keep-warm";
export const KEEP_WARM_SETTINGS_VERSION = 1;

export interface KeepWarmSettings {
  /** Minutes past a turn to keep its cache warm automatically; 0 = off. */
  autoMinutes: number;
}

export const DEFAULT_KEEP_WARM_SETTINGS: KeepWarmSettings = { autoMinutes: AUTO_KEEP_WARM_DEFAULT_MINUTES };

export function parseKeepWarmSettings(value: unknown): KeepWarmSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("keep-warm settings must be an object"), { code: "invalid-input" });
  }
  const { autoMinutes } = value as Record<string, unknown>;
  if (!isAutoKeepWarmMinutes(autoMinutes)) {
    throw Object.assign(new Error(`autoMinutes must be one of ${AUTO_KEEP_WARM_OPTIONS.join(", ")}`), { code: "invalid-input" });
  }
  return { autoMinutes };
}

export const keepWarmSettingsEqual = (a: KeepWarmSettings, b: KeepWarmSettings): boolean => a.autoMinutes === b.autoMinutes;
