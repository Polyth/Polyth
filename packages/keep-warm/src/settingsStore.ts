import { mkdirSync, readFileSync } from "node:fs";
import type { SpaceContext, SpaceStorage } from "@polyth/contracts";
import { atomicWriteSync } from "@polyth/plugins";
import {
  DEFAULT_KEEP_WARM_SETTINGS,
  KEEP_WARM_PACKAGE_ID,
  KEEP_WARM_SETTINGS_VERSION,
  keepWarmSettingsEqual,
  parseKeepWarmSettings,
  type KeepWarmSettings,
} from "./settings.ts";

interface SettingsDocument {
  version: typeof KEEP_WARM_SETTINGS_VERSION;
  revision: number;
  settings: KeepWarmSettings;
}

export interface KeepWarmSettingsState {
  revision: number;
  settings: KeepWarmSettings;
}

const SETTINGS_DIRECTORY = `packages/${KEEP_WARM_PACKAGE_ID}`;
const SETTINGS_FILE = `${SETTINGS_DIRECTORY}/settings.json`;

const parseDocument = (value: unknown): SettingsDocument => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("keep-warm settings are unreadable"), { code: "storage-unavailable" });
  }
  const input = value as Record<string, unknown>;
  if (input.version !== KEEP_WARM_SETTINGS_VERSION || !Number.isSafeInteger(input.revision) || Number(input.revision) < 1) {
    throw Object.assign(new Error("keep-warm settings use an unsupported format"), { code: "storage-unavailable" });
  }
  return { version: KEEP_WARM_SETTINGS_VERSION, revision: Number(input.revision), settings: parseKeepWarmSettings(input.settings) };
};

export interface KeepWarmSettingsStore {
  read(space: SpaceContext): KeepWarmSettingsState;
  save(space: SpaceContext, settings: unknown, expectedRevision: number): KeepWarmSettingsState;
}

export function createKeepWarmSettingsStore(storageFor: (space: SpaceContext) => SpaceStorage): KeepWarmSettingsStore {
  const read = (space: SpaceContext): KeepWarmSettingsState => {
    const path = storageFor(space).path(SETTINGS_FILE);
    try {
      const document = parseDocument(JSON.parse(readFileSync(path, "utf8")) as unknown);
      return { revision: document.revision, settings: { ...document.settings } };
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { revision: 0, settings: { ...DEFAULT_KEEP_WARM_SETTINGS } };
      throw cause;
    }
  };
  return {
    read,
    save(space, value, expectedRevision) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw Object.assign(new Error("expectedRevision must be a non-negative integer"), { code: "invalid-input" });
      }
      const settings = parseKeepWarmSettings(value);
      const current = read(space);
      if (current.revision !== expectedRevision) {
        throw Object.assign(new Error("keep-warm settings changed in another session"), { code: "conflict" });
      }
      if (keepWarmSettingsEqual(current.settings, settings)) return current;
      const storage = storageFor(space);
      mkdirSync(storage.path(SETTINGS_DIRECTORY), { recursive: true, mode: 0o700 });
      atomicWriteSync(storage.path(SETTINGS_FILE), JSON.stringify({
        version: KEEP_WARM_SETTINGS_VERSION,
        revision: current.revision + 1,
        settings,
      } satisfies SettingsDocument, null, 2), 0o600);
      return { revision: current.revision + 1, settings: { ...settings } };
    },
  };
}
