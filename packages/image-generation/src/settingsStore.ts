import { mkdirSync, readFileSync } from "node:fs";
import type { SpaceContext, SpaceStorage } from "@polyth/contracts";
import { atomicWriteSync } from "@polyth/plugins";
import { imageError } from "./errors.ts";
import {
  DEFAULT_IMAGE_SETTINGS,
  parseImageSettings,
  IMAGE_GENERATION_PACKAGE_ID,
  IMAGE_SETTINGS_VERSION,
  imageSettingsEqual,
  type ImageSettings,
} from "./settings.ts";

interface SettingsDocument {
  version: typeof IMAGE_SETTINGS_VERSION;
  revision: number;
  settings: ImageSettings;
}

export interface ImageSettingsState {
  revision: number;
  settings: ImageSettings;
}

const cloneSettings = (settings: ImageSettings): ImageSettings => ({ ...settings, ...(settings.model ? { model: { ...settings.model } } : {}) });
const SETTINGS_DIRECTORY = `packages/${IMAGE_GENERATION_PACKAGE_ID}`;
const SETTINGS_FILE = `${SETTINGS_DIRECTORY}/settings.json`;
const fileFor = (storage: SpaceStorage): string => storage.path(SETTINGS_FILE);

const parseDocument = (value: unknown): SettingsDocument => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw imageError("storage-unavailable", "image settings are unreadable");
  }
  const input = value as Record<string, unknown>;
  if (input.version !== IMAGE_SETTINGS_VERSION || !Number.isSafeInteger(input.revision) || Number(input.revision) < 1) {
    throw imageError("storage-unavailable", "image settings use an unsupported format");
  }
  return {
    version: IMAGE_SETTINGS_VERSION,
    revision: Number(input.revision),
    settings: parseImageSettings(input.settings),
  };
};

export interface ImageSettingsStore {
  read(space: SpaceContext): ImageSettingsState;
  save(space: SpaceContext, settings: ImageSettings, expectedRevision: number): ImageSettingsState;
}

export function createImageSettingsStore(storageFor: (space: SpaceContext) => SpaceStorage): ImageSettingsStore {
  const read = (space: SpaceContext): ImageSettingsState => {
    let path: string;
    try {
      path = fileFor(storageFor(space));
    } catch {
      throw imageError("storage-unavailable", "image settings could not be read");
    }
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
        return { revision: 0, settings: cloneSettings(DEFAULT_IMAGE_SETTINGS) };
      }
      throw imageError("storage-unavailable", "image settings could not be read");
    }
    try {
      const document = parseDocument(JSON.parse(raw) as unknown);
      return { revision: document.revision, settings: cloneSettings(document.settings) };
    } catch (cause) {
      if ((cause as { code?: string }).code === "invalid-input") {
        throw imageError("storage-unavailable", "image settings contain invalid values");
      }
      throw cause;
    }
  };

  return {
    read,
    save(space, settings, expectedRevision) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw imageError("invalid-input", "expectedRevision must be a non-negative integer");
      }
      const parsedSettings = parseImageSettings(settings);
      const current = read(space);
      if (current.revision !== expectedRevision) {
        throw imageError("conflict", "image settings changed in another session");
      }
      if (imageSettingsEqual(current.settings, parsedSettings)) return current;
      const storage = storageFor(space);
      let path: string;
      let directory: string;
      try {
        directory = storage.path(SETTINGS_DIRECTORY);
        path = fileFor(storage);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        atomicWriteSync(path, JSON.stringify({
          version: IMAGE_SETTINGS_VERSION,
          revision: current.revision + 1,
          settings: parsedSettings,
        } satisfies SettingsDocument), 0o600);
      } catch {
        throw imageError("storage-unavailable", "image settings could not be saved");
      }
      return { revision: current.revision + 1, settings: cloneSettings(parsedSettings) };
    },
  };
}
