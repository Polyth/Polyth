// The settings pages the server itself keeps.
import type { SettingsArea } from "@polyth/plugins";
import * as preferences from "./corePreferences.ts";
import * as server from "./coreServer.ts";

export const coreSettingsAreas: Readonly<Record<string, SettingsArea>> = { ...preferences, ...server };
